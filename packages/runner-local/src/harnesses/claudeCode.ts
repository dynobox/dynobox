import type {PermissionMode} from '@dynobox/sdk';

import {prepareMcpHarness} from '../mcpMocks/resolveExecutable.js';
import {
  createToolEvent,
  firstJsonLineString,
  isRecord,
  jsonLines,
  type JsonObject,
  parseJsonObjectLine,
  textFromContent,
} from './parsing.js';
import {runStreamingHarness} from './runStreamingHarness.js';
import type {
  Harness,
  HarnessInput,
  HarnessResult,
  HarnessRunOutput,
  PreparedMcpHarness,
  ToolEvent,
} from './types.js';
import {createVersionProbe} from './version.js';

export type ClaudeCodeHarnessOptions = {
  executable?: string;
  extraArgs?: readonly string[];
};

export type ClaudeCodeParsedOutput = {
  finalMessage: string | undefined;
  toolEvents: ToolEvent[];
};

export type ClaudeCodeParsedLine = {
  toolEvents: ToolEvent[];
  resultMessage?: string;
  assistantMessage?: string;
};

export class ClaudeCodeHarness implements Harness {
  readonly id = 'claude-code' as const;

  readonly executable: string;
  private readonly extraArgs: readonly string[];
  private readonly probeVersion: () => Promise<string | null>;

  constructor(options: ClaudeCodeHarnessOptions = {}) {
    this.executable = options.executable ?? 'claude';
    this.extraArgs = options.extraArgs ?? [];
    this.probeVersion = createVersionProbe(this.executable);
  }

  version(): Promise<string | null> {
    return this.probeVersion();
  }

  async prepareMcp(
    input: Pick<HarnessInput, 'workDir' | 'env'>,
  ): Promise<PreparedMcpHarness> {
    const {runClaudeCodeWithMcp} = await import('./claudeCodeMcp.js');
    return prepareMcpHarness(
      this.executable,
      this.extraArgs,
      input,
      runClaudeCodeWithMcp,
    );
  }

  async run(input: HarnessInput): Promise<HarnessRunOutput> {
    return runStreamingHarness({
      executable: this.executable,
      args: buildClaudeCodeArgs(
        input.prompt,
        this.extraArgs,
        input.model,
        input.permissionMode,
        input.session?.resumeId,
      ),
      input,
      // `claude -p` waits 3s for data on an open stdin pipe before starting.
      stdin: 'ignore',
      parseLine: createClaudeCodeLineParser(),
    });
  }

  extractResult(raw: HarnessRunOutput): HarnessResult {
    const parsed = parseClaudeCodeStreamJson(raw.stdout);
    const sessionId = firstJsonLineString(
      raw.stdout,
      (event) => event.session_id,
    );
    return {
      exitCode: raw.exitCode,
      durationMs: raw.durationMs,
      transcript: raw.stdout,
      finalMessage: parsed.finalMessage,
      toolEvents: parsed.toolEvents,
      ...(sessionId === undefined ? {} : {sessionId}),
    };
  }
}

export function buildClaudeCodeArgs(
  prompt: string,
  extraArgs: readonly string[] = [],
  model?: string,
  permissionMode?: PermissionMode,
  resumeId?: string,
): string[] {
  return [
    '-p',
    '--verbose',
    '--output-format',
    'stream-json',
    '--include-hook-events',
    ...(resumeId === undefined ? [] : ['--resume', resumeId]),
    ...(model === undefined ? [] : ['--model', model]),
    ...claudeCodePermissionArgs(permissionMode),
    ...extraArgs,
    // A prompt or reply such as "- Use UUIDs" is not an option.
    '--',
    prompt,
  ];
}

function claudeCodePermissionArgs(
  permissionMode: PermissionMode | undefined,
): string[] {
  if (permissionMode !== 'dangerous') return [];
  return ['--permission-mode', 'bypassPermissions'];
}

export function parseClaudeCodeStreamJson(
  stdout: string,
): ClaudeCodeParsedOutput {
  let resultMessage: string | undefined;
  let lastAssistantMessage: string | undefined;
  const toolEvents: ToolEvent[] = [];
  const parseLine = createClaudeCodeLineParser();

  for (const {line, lineNumber} of jsonLines(stdout)) {
    const parsed = parseLine(line, lineNumber);
    toolEvents.push(...parsed.toolEvents);

    if (parsed.resultMessage !== undefined) {
      resultMessage = parsed.resultMessage;
    }

    if (parsed.assistantMessage !== undefined) {
      lastAssistantMessage = parsed.assistantMessage;
    }
  }

  return {
    finalMessage: resultMessage ?? lastAssistantMessage,
    toolEvents,
  };
}

/** Parse one stream JSON line with no memory of earlier lines. */
export function parseClaudeCodeStreamJsonLine(
  line: string,
  lineNumber = 1,
): ClaudeCodeParsedLine {
  return createClaudeCodeLineParser()(line, lineNumber);
}

export type ClaudeCodeLineParser = (
  line: string,
  lineNumber?: number,
) => ClaudeCodeParsedLine;

/**
 * Parse the stream JSON lines of one run, in order. Claude Code reports a tool
 * call as a `tool_use` part, and its outcome as a later `tool_result` part
 * with the same id. When the result arrives, the parser sets the status of
 * the event that it returned for the `tool_use`: `failure` when the result
 * has `is_error: true`, else `success`.
 */
export function createClaudeCodeLineParser(): ClaudeCodeLineParser {
  const pending = new Map<string, ToolEvent>();

  return (line, lineNumber = 1) => {
    const event = parseJsonObjectLine(
      line,
      lineNumber,
      'Claude Code stream JSON line',
    );
    const hookEvent = parseToolEvent(event);
    const toolUses = parseAssistantToolUses(event);
    for (const {id, toolEvent} of toolUses) {
      if (id !== undefined) pending.set(id, toolEvent);
    }
    applyToolResults(event, pending);
    const toolEvents = [
      ...(hookEvent === undefined ? [] : [hookEvent]),
      ...toolUses.map(({toolEvent}) => toolEvent),
    ];
    const resultMessage = parseResultMessage(event);
    const assistantMessage = parseAssistantMessage(event);

    return {
      toolEvents,
      ...(resultMessage === undefined ? {} : {resultMessage}),
      ...(assistantMessage === undefined ? {} : {assistantMessage}),
    };
  };
}

function applyToolResults(
  event: JsonObject,
  pending: Map<string, ToolEvent>,
): void {
  if (event.type !== 'user' && event.type !== 'assistant') return;
  const content = messageContent(event);
  if (!Array.isArray(content)) return;

  for (const part of content) {
    if (
      !isRecord(part) ||
      typeof part.type !== 'string' ||
      typeof part.tool_use_id !== 'string'
    ) {
      continue;
    }
    const isResultPart =
      event.type === 'user'
        ? part.type === 'tool_result'
        : part.type.endsWith('_tool_result');
    if (!isResultPart) continue;

    const toolEvent = pending.get(part.tool_use_id);
    if (toolEvent === undefined) continue;
    pending.delete(part.tool_use_id);

    const contentRecord = isRecord(part.content) ? part.content : undefined;
    const isError =
      part.is_error === true ||
      (typeof contentRecord?.type === 'string' &&
        contentRecord.type.endsWith('_error'));
    if (!isError) {
      toolEvent.status = 'success';
      continue;
    }
    toolEvent.status = 'failure';
    const message =
      textFromContent(part.content)?.trim() ??
      (typeof contentRecord?.error_code === 'string'
        ? contentRecord.error_code
        : undefined);
    if (message !== undefined && message.length > 0) {
      toolEvent.message = message;
    }
  }
}

function parseToolEvent(event: JsonObject): ToolEvent | undefined {
  if (
    typeof event.hook_event_name !== 'string' ||
    typeof event.tool_name !== 'string' ||
    !('tool_input' in event)
  ) {
    return undefined;
  }

  const rawName = event.tool_name;
  return createToolEvent(
    rawName,
    event.tool_input,
    hookStatus(event.hook_event_name),
    failureMessage(event),
  );
}

const TOOL_USE_PART_TYPES = new Set([
  'tool_use',
  'server_tool_use',
  'mcp_tool_use',
]);

function parseAssistantToolUses(
  event: JsonObject,
): {id: string | undefined; toolEvent: ToolEvent}[] {
  if (event.type !== 'assistant') return [];

  const content = messageContent(event);
  if (!Array.isArray(content)) return [];

  return content.flatMap((part) => {
    if (
      !isRecord(part) ||
      typeof part.type !== 'string' ||
      !TOOL_USE_PART_TYPES.has(part.type) ||
      typeof part.name !== 'string' ||
      !('input' in part)
    ) {
      return [];
    }

    return [
      {
        id:
          typeof part.id === 'string' && part.id.length > 0
            ? part.id
            : undefined,
        toolEvent: createToolEvent(
          part.name,
          part.input,
          undefined,
          undefined,
          part.type === 'mcp_tool_use' ? 'mcp' : undefined,
        ),
      },
    ];
  });
}

function hookStatus(hookEventName: string): ToolEvent['status'] | undefined {
  if (hookEventName === 'PostToolUse') return 'success';
  if (hookEventName === 'PostToolUseFailure') return 'failure';
  return undefined;
}

function failureMessage(event: JsonObject): string | undefined {
  for (const key of ['message', 'error', 'reason', 'detail']) {
    const value = event[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function parseResultMessage(event: JsonObject): string | undefined {
  if (event.type !== 'result') return undefined;
  return typeof event.result === 'string' ? event.result : undefined;
}

function parseAssistantMessage(event: JsonObject): string | undefined {
  if (event.type !== 'assistant') return undefined;

  const messageText = textFromMessage(event.message);
  if (messageText !== undefined) return messageText;

  return textFromContent(event.content);
}

function messageContent(event: JsonObject): unknown {
  if (isRecord(event.message)) return event.message.content;
  return event.content;
}

function textFromMessage(message: unknown): string | undefined {
  if (!isRecord(message)) return undefined;
  return textFromContent(message.content);
}
