import {type NewToolCall, TranscriptBuilder} from '../internal/builder.js';
import {
  asArray,
  asNumber,
  asString,
  isRecord,
  type JsonObject,
  readJsonl,
} from '../internal/jsonl.js';
import type {
  ToolCallEvent,
  Transcript,
  TranscriptFileChange,
  TranscriptUsage,
} from '../types.js';

/**
 * Parse `pi --mode json` output into the normalized model.
 *
 * Every invocation opens with a `session` header, so a multi-turn transcript
 * holds one header per turn. `message_end` carries the authoritative message;
 * `message_update` deltas are only used when a stream stops before it.
 * `turn_end` and `agent_end` repeat messages already seen and are skipped, and
 * `tool_execution_end` is preferred over the matching `toolResult` message.
 */
export function parsePi(raw: string): Transcript {
  const parser = new PiParser();
  for (const entry of readJsonl(raw)) {
    if (entry.kind === 'json') parser.event(entry.line, entry.value);
    else parser.text(entry.line, entry.text);
  }
  return parser.finish();
}

/** A content block rebuilt from `message_update` deltas. */
type StreamBlock = {
  line: number;
  type: 'text' | 'thinking' | 'toolCall';
  /** Text, thinking, or serialized tool arguments so far. */
  text: string;
  id?: string;
  name?: string;
  /** Complete arguments from `toolcall_end`. */
  input?: unknown;
};

type StreamingMessage = {
  line: number;
  message: JsonObject;
  blocks: Map<number, StreamBlock>;
};

type TurnState = {
  usage?: TranscriptUsage | undefined;
  /** Epoch ms of the first message and of the end of the last one. */
  start?: number;
  end?: number;
};

// Provider-level stream events: `message_end` carries their outcome.
const PROVIDER_STREAM_EVENTS = new Set(['start', 'done', 'error']);
// Lifecycle markers and repeated message state.
const SKIPPED_EVENTS = new Set([
  'agent_start',
  'agent_end',
  'turn_start',
  'turn_end',
  'queue_update',
]);
const EXIT_CODE_LINE = /Command exited with code (-?\d+)\s*$/;

class PiParser {
  readonly #builder = new TranscriptBuilder('pi');
  #streaming: StreamingMessage | undefined;
  #state: TurnState = {};
  /** Latest `tool_execution_update` output of calls that have not ended. */
  readonly #partials = new Map<string, string>();

  text(line: number, text: string): void {
    this.#builder.raw(line, text);
    if (text.startsWith('{'))
      this.#builder.warn(line, 'Truncated or invalid JSON line.');
  }

  event(line: number, value: JsonObject): void {
    const type = asString(value.type) ?? '';
    if (SKIPPED_EVENTS.has(type)) return;
    switch (type) {
      case 'session':
        return this.#session(line, value);
      case 'agent_settled':
        return this.#settled(line, value);
      case 'message_start':
        return this.#messageStart(line, value);
      case 'message_update':
        return this.#messageUpdate(line, value);
      case 'message_end':
        return this.#messageEnd(line, value);
      case 'tool_execution_start':
      case 'tool_execution_update':
      case 'tool_execution_end':
        return this.#toolExecution(line, type, value);
    }
    const notice = noticeFor(type, value);
    if (notice === undefined) this.#builder.raw(line, value);
    else if (notice.error)
      this.#builder.add({type: 'error', line, message: notice.text});
    else this.#builder.add({type: 'notice', line, text: notice.text});
  }

  finish(): Transcript {
    this.#flushStreaming();
    this.#endTurn();
    return this.#builder.finish();
  }

  #session(line: number, value: JsonObject): void {
    this.#flushStreaming();
    this.#endTurn();
    const sessionId = asString(value.id);
    this.#builder.startTurn(
      sessionId === undefined ? {line} : {line, sessionId},
    );
    this.#builder.setSession({cwd: asString(value.cwd)});
  }

  #settled(line: number, value: JsonObject): void {
    if (value.aborted !== true) return;
    const turn = this.#builder.turn;
    if (turn.status === 'error') return;
    const message = 'Pi run was aborted.';
    this.#builder.add({type: 'error', line, message});
    turn.status = 'error';
    turn.error = message;
  }

  #messageStart(line: number, value: JsonObject): void {
    const message = value.message;
    if (!isRecord(message)) return this.#builder.raw(line, value);
    // Other roles arrive complete in their `message_end`.
    if (message.role !== 'assistant') return;
    this.#flushStreaming();
    this.#streaming = {line, message, blocks: new Map()};
  }

  #messageUpdate(line: number, value: JsonObject): void {
    const update = value.assistantMessageEvent;
    const type = isRecord(update) ? asString(update.type) : undefined;
    if (!isRecord(update) || type === undefined)
      return this.#builder.raw(line, value);
    if (PROVIDER_STREAM_EVENTS.has(type)) return;
    const match = /^(text|thinking|toolcall)_(start|delta|end)$/.exec(type);
    const index = asNumber(update.contentIndex);
    if (match === null || index === undefined)
      return this.#builder.raw(line, value);

    const streaming = (this.#streaming ??= {
      line,
      message: {},
      blocks: new Map(),
    });
    const blockType: StreamBlock['type'] =
      match[1] === 'toolcall'
        ? 'toolCall'
        : match[1] === 'thinking'
          ? 'thinking'
          : 'text';
    let block = streaming.blocks.get(index);
    if (block === undefined || match[2] === 'start') {
      block = {line, type: blockType, text: ''};
      streaming.blocks.set(index, block);
    }
    if (match[2] === 'delta') {
      block.text += asString(update.delta) ?? '';
    } else if (blockType === 'toolCall') {
      const call = isRecord(update.toolCall) ? update.toolCall : update;
      const id = asString(call.id);
      const name = asString(call.name) ?? asString(call.toolName);
      if (id !== undefined) block.id = id;
      if (name !== undefined) block.name = name;
      if ('arguments' in call) block.input = call.arguments;
    } else if (typeof update.content === 'string') {
      block.text = update.content;
    }
  }

  #messageEnd(line: number, value: JsonObject): void {
    const message = value.message;
    if (!isRecord(message)) return this.#builder.raw(line, value);
    switch (message.role) {
      case 'assistant':
        return this.#assistant(line, message);
      case 'user':
        return this.#user(line, message);
      case 'toolResult':
        return this.#toolResult(line, message);
      case 'system':
        // The system prompt and tool list: environment, not conversation.
        return;
      case 'bashExecution':
        return this.#bashExecution(line, message);
      case 'custom':
      case 'branchSummary':
      case 'compactionSummary': {
        const text = asString(message.summary) ?? textOf(message.content) ?? '';
        this.#builder.add({type: 'notice', line, text, ...timeOf(message)});
        return;
      }
    }
    this.#builder.raw(line, value);
  }

  #assistant(line: number, message: JsonObject): void {
    const streaming = this.#streaming;
    this.#streaming = undefined;
    this.#setModel(message);
    const extra = timeOf(message);
    for (const [index, block] of asArray(message.content).entries()) {
      if (!isRecord(block)) continue;
      const start = streaming?.blocks.get(index)?.line ?? streaming?.line;
      this.#emitBlock(start ?? line, block, extra);
    }

    const state = this.#state;
    state.usage = addUsage(state.usage, message.usage);
    const timestamp = asNumber(message.timestamp);
    if (timestamp !== undefined) {
      state.start ??= timestamp;
      const end = timestamp + (asNumber(message.durationMs) ?? 0);
      state.end = Math.max(state.end ?? end, end);
    }

    const stop = asString(message.stopReason);
    const turn = this.#builder.turn;
    if (stop === 'error' || stop === 'aborted') {
      const error =
        nonEmpty(message.errorMessage) ??
        (stop === 'aborted'
          ? 'Pi run was aborted.'
          : 'Pi stream ended with an error.');
      this.#builder.add({type: 'error', line, message: error, ...extra});
      turn.status = 'error';
      turn.error = error;
      return;
    }
    if (stop === undefined || stop === 'pending') return;
    // The last message decides the turn, so a retried error does not stick.
    turn.status = 'success';
    delete turn.error;
    if (stop === 'length')
      this.#builder.add({
        type: 'notice',
        line,
        text: 'Response stopped at the output token limit.',
      });
  }

  #emitBlock(
    line: number,
    block: JsonObject,
    extra: {timestamp?: string},
  ): void {
    switch (block.type) {
      case 'text': {
        const text = asString(block.text) ?? '';
        if (text !== '')
          this.#builder.add({type: 'assistant_message', line, text, ...extra});
        return;
      }
      case 'thinking': {
        const text = asString(block.thinking) ?? '';
        // A signature without text is reasoning the provider withheld.
        const redacted =
          block.redacted === true ||
          (text === '' && block.thinkingSignature !== undefined);
        if (text === '' && !redacted) return;
        this.#builder.add({
          type: 'thinking',
          line,
          text,
          ...(redacted ? {redacted: true} : {}),
          ...extra,
        });
        return;
      }
      case 'toolCall': {
        const callId = asString(block.id);
        if (callId !== undefined && this.#builder.findTool(callId)) return;
        this.#startTool({
          line,
          name: asString(block.name) ?? 'unknown',
          input: block.arguments ?? {},
          status: 'pending',
          ...(callId === undefined ? {} : {callId}),
          ...extra,
        });
      }
    }
  }

  /** Emit what streamed of an assistant message that never ended. */
  #flushStreaming(): void {
    const streaming = this.#streaming;
    if (streaming === undefined) return;
    this.#streaming = undefined;
    this.#setModel(streaming.message);
    this.#builder.warn(
      streaming.line,
      'Assistant message ended without message_end.',
    );
    const extra = timeOf(streaming.message);
    const blocks = [...streaming.blocks].sort(([a], [b]) => a - b);
    for (const [, block] of blocks) {
      const content: JsonObject =
        block.type === 'text'
          ? {type: 'text', text: block.text}
          : block.type === 'thinking'
            ? {type: 'thinking', thinking: block.text}
            : {
                type: 'toolCall',
                id: block.id,
                name: block.name,
                arguments: block.input ?? parsePartialJson(block.text),
              };
      this.#emitBlock(block.line, content, extra);
    }
  }

  #user(line: number, message: JsonObject): void {
    const timestamp = asNumber(message.timestamp);
    if (timestamp !== undefined) this.#state.start ??= timestamp;
    const text = textOf(message.content);
    if (text !== undefined && text !== '')
      this.#builder.add({type: 'user_message', line, text, ...timeOf(message)});
  }

  #toolResult(line: number, message: JsonObject): void {
    this.#state.usage = addUsage(this.#state.usage, message.usage);
    const timestamp = asNumber(message.timestamp);
    if (timestamp !== undefined)
      this.#state.end = Math.max(this.#state.end ?? timestamp, timestamp);
    const callId = asString(message.toolCallId);
    const existing =
      callId === undefined ? undefined : this.#builder.findTool(callId);
    // `tool_execution_end` already completed the call with more detail.
    if (existing !== undefined && existing.status !== 'pending') return;
    const tool =
      existing ??
      this.#startTool({
        line,
        name: asString(message.toolName) ?? 'unknown',
        input: {},
        status: 'pending',
        ...(callId === undefined ? {} : {callId}),
      });
    this.#completeTool(tool, message, message.isError, message.durationMs);
  }

  #bashExecution(line: number, message: JsonObject): void {
    const command = asString(message.command) ?? '';
    const exitCode = asNumber(message.exitCode);
    const failed =
      message.cancelled === true || (exitCode !== undefined && exitCode !== 0);
    const output = asString(message.output);
    this.#startTool({
      line,
      name: 'bashExecution',
      kind: 'shell',
      input: {command},
      command,
      status: failed ? 'failure' : 'success',
      ...(output === undefined ? {} : {output}),
      ...(exitCode === undefined ? {} : {exitCode}),
      ...timeOf(message),
    });
  }

  #toolExecution(line: number, type: string, value: JsonObject): void {
    const callId = asString(value.toolCallId);
    if (callId === undefined) return this.#builder.raw(line, value);
    const tool =
      this.#builder.findTool(callId) ??
      this.#startTool({
        line,
        callId,
        name: asString(value.toolName) ?? 'unknown',
        input: value.args ?? {},
        status: 'pending',
      });
    if (type === 'tool_execution_update') {
      const partial = isRecord(value.partialResult)
        ? textOf(value.partialResult.content)
        : undefined;
      if (partial !== undefined) this.#partials.set(callId, partial);
    } else if (type === 'tool_execution_end') {
      this.#partials.delete(callId);
      this.#completeTool(tool, value.result, value.isError, value.durationMs);
    }
  }

  #startTool(call: NewToolCall): ToolCallEvent {
    const fileChanges = fileChangesFromInput(call.name, call.input);
    return this.#builder.startTool(
      fileChanges === undefined ? call : {...call, fileChanges},
    );
  }

  #completeTool(
    tool: ToolCallEvent,
    result: unknown,
    isError: unknown,
    durationMs: unknown,
  ): void {
    tool.status = isError === true ? 'failure' : 'success';
    const output = textOf(isRecord(result) ? result.content : result);
    if (output !== undefined) tool.output = output;
    const duration = asNumber(durationMs);
    if (duration !== undefined) tool.durationMs = duration;
    if (!isRecord(result)) return;

    const details = isRecord(result.details) ? result.details : {};
    const structured = isRecord(result.structuredContent)
      ? result.structuredContent
      : {};
    if (tool.kind === 'shell') {
      const exitCode =
        asNumber(structured.exit_code) ??
        asNumber(details.exitCode) ??
        exitCodeFromOutput(output);
      if (exitCode !== undefined) tool.exitCode = exitCode;
    }
    // MCP results name the real server; native tool names lose its hyphens.
    const server = asString(details.server);
    const mcpTool = asString(details.tool);
    if (server !== undefined && mcpTool !== undefined)
      tool.mcp = {server, tool: mcpTool};
    const patch = asString(details.patch);
    if (patch !== undefined && tool.path !== undefined) {
      // The patch covers every edit; keep old/new text when there is one.
      const single =
        tool.fileChanges?.length === 1 ? tool.fileChanges[0] : undefined;
      tool.fileChanges = [{...single, path: tool.path, kind: 'update', patch}];
    }
  }

  #setModel(message: JsonObject): void {
    const model = asString(message.model);
    if (model === undefined) return;
    this.#builder.turn.model ??= model;
    this.#builder.setModel(model);
  }

  #endTurn(): void {
    for (const [callId, output] of this.#partials) {
      const tool = this.#builder.findTool(callId);
      if (tool?.status === 'pending' && tool.output === undefined)
        tool.output = output;
    }
    this.#partials.clear();
    const {usage, start, end} = this.#state;
    this.#state = {};
    if (usage !== undefined) this.#builder.turn.usage = usage;
    if (start !== undefined && end !== undefined && end >= start)
      this.#builder.turn.durationMs = end - start;
  }
}

function noticeFor(
  type: string,
  value: JsonObject,
): {text: string; error?: boolean} | undefined {
  switch (type) {
    case 'compaction_start':
      return {
        text: `Compacting context (${asString(value.reason) ?? 'auto'}).`,
      };
    case 'compaction_end': {
      const error = nonEmpty(value.errorMessage);
      if (error !== undefined)
        return {text: `Compaction failed: ${error}`, error: true};
      if (value.aborted === true) return {text: 'Compaction aborted.'};
      const before = isRecord(value.result)
        ? asNumber(value.result.tokensBefore)
        : undefined;
      return {
        text:
          before === undefined
            ? 'Context compacted.'
            : `Context compacted from ${before} tokens.`,
      };
    }
    case 'auto_retry_start':
    case 'summarization_retry_scheduled': {
      const attempt = asNumber(value.attempt);
      const max = asNumber(value.maxAttempts);
      const error = nonEmpty(value.errorMessage);
      const count =
        attempt === undefined ? '' : ` (attempt ${attempt}/${max ?? '?'})`;
      return {
        text: `Retrying${count}${error === undefined ? '.' : ` after: ${error}`}`,
      };
    }
    case 'auto_retry_end':
      return value.success === false
        ? {
            text: `Retry failed: ${nonEmpty(value.finalError) ?? 'unknown error'}`,
            error: true,
          }
        : {text: 'Retry succeeded.'};
    case 'summarization_retry_attempt_start':
      return {text: 'Retrying summarization.'};
    case 'summarization_retry_finished':
      return {text: 'Summarization retry finished.'};
    case 'session_info_changed': {
      const name = asString(value.name);
      return {
        text: name === undefined ? 'Session name cleared.' : `Session: ${name}`,
      };
    }
    case 'thinking_level_changed':
      return {text: `Thinking level: ${asString(value.level) ?? 'unknown'}`};
    case 'extension_error':
      return {
        text: `Extension error: ${asString(value.error) ?? 'unknown error'}`,
        error: true,
      };
  }
  return undefined;
}

/** Text of a string or a content-block array; undefined without text. */
function textOf(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  const texts = asArray(content)
    .filter(isRecord)
    .filter((block) => block.type === 'text')
    .map((block) => asString(block.text) ?? '');
  return texts.length === 0 ? undefined : texts.join('\n');
}

function fileChangesFromInput(
  name: string,
  input: unknown,
): TranscriptFileChange[] | undefined {
  if (!isRecord(input)) return undefined;
  const path = asString(input.path);
  if (path === undefined) return undefined;
  if (name === 'write') {
    const content = asString(input.content);
    // `write` creates or overwrites; the stream does not say which.
    return [
      {
        path,
        kind: 'unknown',
        ...(content === undefined ? {} : {newText: content}),
      },
    ];
  }
  if (name !== 'edit') return undefined;
  const edits = Array.isArray(input.edits)
    ? input.edits.filter(isRecord)
    : [input];
  return edits.map((edit) => {
    const change: TranscriptFileChange = {path, kind: 'update'};
    const oldText = asString(edit.oldText);
    const newText = asString(edit.newText);
    if (oldText !== undefined) change.oldText = oldText;
    if (newText !== undefined) change.newText = newText;
    return change;
  });
}

function addUsage(
  total: TranscriptUsage | undefined,
  usage: unknown,
): TranscriptUsage | undefined {
  if (!isRecord(usage)) return total;
  const next: TranscriptUsage = {...total};
  const add = (key: keyof TranscriptUsage, value: unknown) => {
    const number = asNumber(value);
    if (number !== undefined) next[key] = (next[key] ?? 0) + number;
  };
  add('inputTokens', usage.input);
  add('outputTokens', usage.output);
  add('cachedInputTokens', usage.cacheRead);
  add('cacheWriteTokens', usage.cacheWrite);
  // Pi counts reasoning inside `output` already.
  add('reasoningTokens', usage.reasoning);
  if (isRecord(usage.cost)) add('costUsd', usage.cost.total);
  return next;
}

function exitCodeFromOutput(output: string | undefined): number | undefined {
  const match = output === undefined ? null : EXIT_CODE_LINE.exec(output);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

function parsePartialJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function timeOf(message: JsonObject): {timestamp?: string} {
  const ms = asNumber(message.timestamp);
  // Date throws past ±8.64e15 ms.
  if (ms === undefined || Math.abs(ms) > 8.64e15) return {};
  return {timestamp: new Date(ms).toISOString()};
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}
