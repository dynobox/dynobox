import {realpathSync} from 'node:fs';
import {readdir, readFile, rm, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

import type {PermissionMode} from '@dynobox/sdk';

import {prepareMcpHarness} from '../mcpMocks/resolveExecutable.js';
import {
  createToolEvent,
  firstJsonLineString,
  isRecord,
  jsonLines,
  type JsonObject,
  parseJsonObjectLine,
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

export type AntigravityHarnessOptions = {
  executable?: string;
  extraArgs?: readonly string[];
};

export type AntigravityParsedOutput = {
  finalMessage: string | undefined;
  toolEvents: ToolEvent[];
  errorMessage: string | undefined;
  terminalFailure: boolean;
  /** The permission check denied at least one MCP tool call. */
  deniedMcp: boolean;
};

export type AntigravityParsedLine = {
  toolEvents: ToolEvent[];
  finalMessage?: string;
  errorMessage?: string;
  terminalFailure?: boolean;
  deniedMcp?: boolean;
};

export class AntigravityHarness implements Harness {
  readonly id = 'antigravity' as const;

  readonly executable: string;
  private readonly extraArgs: readonly string[];
  private readonly probeVersion: () => Promise<string | null>;

  constructor(options: AntigravityHarnessOptions = {}) {
    this.executable = options.executable ?? 'agy';
    this.extraArgs = options.extraArgs ?? [];
    this.probeVersion = createVersionProbe(this.executable);
  }

  version(): Promise<string | null> {
    return this.probeVersion();
  }

  async prepareMcp(
    input: Pick<HarnessInput, 'workDir' | 'env'>,
  ): Promise<PreparedMcpHarness> {
    const {runAntigravityWithMcp} = await import('./antigravityMcp.js');
    return prepareMcpHarness(
      this.executable,
      this.extraArgs,
      input,
      runAntigravityWithMcp,
    );
  }

  async run(input: HarnessInput): Promise<HarnessRunOutput> {
    const workDir = realpathSync(input.workDir);
    const home = input.env.HOME ?? process.env.HOME;
    await removeDynoboxProjectRecords(home);
    try {
      const output = await runStreamingHarness({
        executable: this.executable,
        args: buildAntigravityArgs(
          workDir,
          input.prompt,
          this.extraArgs,
          input.model,
          input.permissionMode,
          input.timeoutMs,
          input.session?.resumeId === undefined
            ? undefined
            : {conversation: input.session.resumeId},
        ),
        input,
        cwd: workDir,
        stdin: 'ignore',
        parseLine: parseAntigravityJsonLine,
      });
      // If AGY's own --print-timeout fires slightly before Node's timer, mark
      // the run timed out so runJob and telemetry classify it consistently.
      if (
        output.timedOut !== true &&
        isAntigravityTimeoutOutput(output.stdout)
      ) {
        return {...output, timedOut: true};
      }
      return output;
    } finally {
      // `--new-project` leaves a record for this work directory behind.
      await removeDynoboxProjectRecords(home, workDir);
    }
  }

  extractResult(raw: HarnessRunOutput): HarnessResult {
    const parsed = parseAntigravityJson(raw.stdout);
    const owned = raw.metadata?.antigravitySessionId;
    const sessionId =
      typeof owned === 'string'
        ? owned
        : firstJsonLineString(raw.stdout, (event) => event.conversation_id);
    return {
      exitCode: raw.exitCode === 0 && parsed.terminalFailure ? 1 : raw.exitCode,
      durationMs: raw.durationMs,
      transcript: raw.stdout,
      finalMessage: parsed.finalMessage,
      toolEvents: parsed.toolEvents,
      ...(parsed.errorMessage === undefined
        ? {}
        : {errorMessage: parsed.errorMessage}),
      ...(sessionId === undefined ? {} : {sessionId}),
    };
  }
}

/** AGY print mode defaults to 5m; other harnesses have no inner cap. */
const DEFAULT_ANTIGRAVITY_PRINT_TIMEOUT = '30m';

// Records this old cannot belong to a run that is still active.
const STALE_PROJECT_MS = 24 * 60 * 60 * 1000;

// Names dynobox creates: `dynobox-job-*` work dirs (named after the folder)
// and `dynobox-<uuid>` MCP projects. Other `dynobox-*` names are the user's.
const DYNOBOX_PROJECT_NAME =
  /^dynobox-(?:job-|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$)/;

/**
 * Best effort: Antigravity keeps a project record for every run in the real
 * HOME. Remove dynobox records that are over a day old (from interrupted
 * runs), plus the record for `workDir` when given.
 */
export async function removeDynoboxProjectRecords(
  home: string | undefined,
  workDir?: string,
): Promise<void> {
  if (!home) return;
  const directory = join(home, '.gemini', 'config', 'projects');
  const folder =
    workDir === undefined ? undefined : pathToFileURL(workDir).href;
  const names = await readdir(directory).catch(() => [] as string[]);
  await Promise.all(
    names.map(async (name) => {
      const path = join(directory, name);
      try {
        const record: unknown = JSON.parse(await readFile(path, 'utf8'));
        if (
          !isRecord(record) ||
          typeof record.name !== 'string' ||
          !DYNOBOX_PROJECT_NAME.test(record.name)
        )
          return;
        const resources = isRecord(record.projectResources)
          ? record.projectResources.resources
          : undefined;
        const ownsWorkDir =
          folder !== undefined &&
          Array.isArray(resources) &&
          resources.some(
            (resource) => isRecord(resource) && resource.folderUri === folder,
          );
        const stale =
          Date.now() - (await stat(path)).mtimeMs > STALE_PROJECT_MS;
        if (ownsWorkDir || stale) await rm(path, {force: true});
      } catch {
        // Skip records that are unreadable or already gone.
      }
    }),
  );
}

export function buildAntigravityArgs(
  workDir: string,
  prompt: string,
  extraArgs: readonly string[] = [],
  model?: string,
  permissionMode?: PermissionMode,
  timeoutMs?: number,
  target?: {project: string} | {conversation: string},
): string[] {
  return [
    ...(target === undefined
      ? ['--new-project', '--add-dir', workDir]
      : 'project' in target
        ? ['--project', target.project]
        : // A conversation keeps its workspace after its project record is gone.
          ['--conversation', target.conversation]),
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--print-timeout',
    timeoutMs === undefined
      ? DEFAULT_ANTIGRAVITY_PRINT_TIMEOUT
      : `${timeoutMs}ms`,
    ...(permissionMode === 'dangerous'
      ? ['--dangerously-skip-permissions']
      : []),
    ...(model === undefined ? [] : ['--model', model]),
    ...extraArgs,
  ];
}

export function parseAntigravityJson(stdout: string): AntigravityParsedOutput {
  let finalMessage: string | undefined;
  let errorMessage: string | undefined;
  let terminalFailure = false;
  let deniedMcp = false;
  const toolEvents: ToolEvent[] = [];
  const parseAcp = createAntigravityAcpParser();

  for (const {line, lineNumber} of jsonLines(stdout)) {
    const event = parseJsonObjectLine(
      line,
      lineNumber,
      'Antigravity JSON event',
    );
    const parsed =
      event.jsonrpc === '2.0'
        ? parseAcp(event)
        : parseAntigravityJsonLine(line, lineNumber);
    toolEvents.push(...parsed.toolEvents);
    if (parsed.finalMessage !== undefined) finalMessage = parsed.finalMessage;
    if (parsed.errorMessage !== undefined) errorMessage = parsed.errorMessage;
    if (parsed.terminalFailure === true) terminalFailure = true;
    if (parsed.deniedMcp === true) deniedMcp = true;
  }

  return {
    finalMessage: finalMessage || undefined,
    toolEvents,
    errorMessage,
    terminalFailure,
    deniedMcp,
  };
}

/** ACP updates can omit fields supplied by an earlier update for the same call. */
export function createAntigravityAcpParser(): (
  event: JsonObject,
) => AntigravityParsedLine {
  const calls = new Map<string, JsonObject>();
  const completed = new Set<string>();
  let text = '';
  return (event) => {
    if (isRecord(event.error))
      return {
        toolEvents: [],
        terminalFailure: true,
        errorMessage:
          stringFromUnknown(event.error) ?? 'Antigravity ACP failed.',
      };
    if (isRecord(event.result) && typeof event.result.stopReason === 'string')
      return {
        toolEvents: [],
        ...(event.result.stopReason === 'end_turn' && calls.size === 0
          ? {}
          : {
              terminalFailure: true,
              errorMessage: calls.size
                ? 'Antigravity finished with incomplete tool calls.'
                : `Antigravity stopped: ${event.result.stopReason}.`,
            }),
      };
    const update = isRecord(event.params) && event.params.update;
    if (!isRecord(update)) return {toolEvents: []};
    if (
      update.sessionUpdate === 'agent_message_chunk' &&
      isRecord(update.content) &&
      update.content.type === 'text' &&
      typeof update.content.text === 'string'
    ) {
      text += update.content.text;
      return {toolEvents: [], finalMessage: text};
    }
    if (
      !['tool_call', 'tool_call_update'].includes(
        String(update.sessionUpdate),
      ) ||
      typeof update.toolCallId !== 'string'
    )
      return {toolEvents: []};
    const id = update.toolCallId;
    if (completed.has(id)) return {toolEvents: []};
    const reset = calls.has(id) ? {} : {finalMessage: ''};
    if (!calls.has(id)) text = '';
    const call = {...calls.get(id), ...update};
    calls.set(id, call);
    if (call.status !== 'completed' && call.status !== 'failed')
      return {toolEvents: [], ...reset};
    if (typeof call.name !== 'string')
      throw new Error('Antigravity ACP completed a tool call without a name.');
    completed.add(id);
    calls.delete(id);
    return {
      ...reset,
      toolEvents: [
        createToolEvent(
          call.name,
          normalizeToolInput(call.rawInput ?? call.args ?? {}),
          call.status === 'failed' ? 'failure' : 'success',
          stringFromUnknown(call.rawOutput),
        ),
      ],
    };
  };
}

export function parseAntigravityJsonLine(
  line: string,
  lineNumber = 1,
): AntigravityParsedLine {
  const event = parseJsonObjectLine(line, lineNumber, 'Antigravity JSON event');

  if (event.event === 'step_update' && isRecord(event.step_update)) {
    return {toolEvents: parseToolStep(event.step_update)};
  }

  if (event.event === 'result' && isRecord(event.result)) {
    return parseResult(event.result);
  }

  return {toolEvents: []};
}

function parseToolStep(step: JsonObject): ToolEvent[] {
  const subagentInfo = isRecord(step.subagent_info)
    ? step.subagent_info
    : undefined;
  if (
    (step.state !== 'DONE' && step.state !== 'ERROR') ||
    (step.step_type !== 'tool' && subagentInfo === undefined)
  ) {
    return [];
  }

  const toolInfo = isRecord(step.tool_info) ? step.tool_info : undefined;
  const rawName =
    stringValue(toolInfo?.name) ??
    stringValue(step.tool_name) ??
    (subagentInfo === undefined ? undefined : 'invoke_subagent');
  if (rawName === undefined) return [];

  const error = toolInfo?.error;
  const status =
    step.state === 'ERROR' || error != null ? 'failure' : 'success';
  const input = normalizeToolInput(toolInfo?.parameters ?? subagentInfo ?? {});
  const message =
    stringFromUnknown(error) ?? stringFromUnknown(toolInfo?.output);

  return [createToolEvent(rawName, input, status, message)];
}

function parseResult(result: JsonObject): AntigravityParsedLine {
  const status = stringValue(result.status);
  const finalMessage = nonEmptyString(result.response);
  const terminalFailure = status !== undefined && status !== 'SUCCESS';
  const errorMessage = terminalFailure
    ? (stringFromUnknown(result.error) ??
      `Antigravity run ended with status ${status}`)
    : undefined;
  const deniedMcp =
    Array.isArray(result.denied_actions) &&
    result.denied_actions.some(
      (denied) => isRecord(denied) && denied.action === 'mcp',
    );

  return {
    toolEvents: [],
    ...(finalMessage === undefined ? {} : {finalMessage}),
    ...(errorMessage === undefined ? {} : {errorMessage}),
    ...(terminalFailure ? {terminalFailure: true} : {}),
    ...(deniedMcp ? {deniedMcp: true} : {}),
  };
}

const ANTIGRAVITY_TIMEOUT_STATUSES = new Set([
  'TIMEOUT',
  'TIMED_OUT',
  'DEADLINE_EXCEEDED',
]);

function isAntigravityTimeoutOutput(stdout: string): boolean {
  for (const {line} of jsonLines(stdout)) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      isRecord(event) &&
      event.event === 'result' &&
      isRecord(event.result) &&
      typeof event.result.status === 'string' &&
      ANTIGRAVITY_TIMEOUT_STATUSES.has(event.result.status.toUpperCase())
    ) {
      return true;
    }
  }
  return false;
}

function normalizeToolInput(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const normalized: JsonObject = {...input};
  let changed = false;
  if (typeof input.CommandLine === 'string') {
    normalized.command = input.CommandLine;
    changed = true;
  }
  if (typeof input.Url === 'string' && typeof input.url !== 'string') {
    normalized.url = input.Url;
    changed = true;
  }
  return changed ? normalized : input;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function stringFromUnknown(value: unknown): string | undefined {
  if (typeof value === 'string') return nonEmptyString(value);
  if (!isRecord(value)) return undefined;
  return (
    stringFromUnknown(value.message) ??
    stringFromUnknown(value.error) ??
    stringFromUnknown(value.detail)
  );
}
