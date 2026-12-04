import {
  type NewToolCall,
  promoteToolFields,
  TranscriptBuilder,
} from '../internal/builder.js';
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
  ToolCallStatus,
  Transcript,
  TranscriptFileChange,
  TranscriptToolKind,
  TranscriptUsage,
} from '../types.js';

/**
 * Parse Antigravity (`agy`) output into the normalized model. Two formats:
 *
 * - `--output-format stream-json`: `init`, `step_update` and `result` events.
 *   Each invocation opens with `init`. Agent text streams as `text_delta`
 *   fragments of one step, merged here into one message per step.
 * - ACP JSON-RPC (MCP-mocked runs): the agent's side of the protocol. Each
 *   invocation opens with the `initialize` response.
 */
export function parseAntigravity(raw: string): Transcript {
  const parser = new AntigravityParser();
  for (const entry of readJsonl(raw)) {
    if (entry.kind === 'text') parser.text(entry.line, entry.text);
    else if (entry.value.jsonrpc === '2.0') parser.acp(entry.line, entry.value);
    else parser.stream(entry.line, entry.value);
  }
  return parser.finish();
}

/** Agent text of one stream-json step, flushed when the step ends. */
type StepText = {key: string; line: number; text: string; thought?: boolean};

type TextEvent = {
  type: 'assistant_message' | 'thinking' | 'user_message';
  text: string;
};

// Steps that carry no content: the prompt is not echoed, and system
// messages are injected context without text.
const SILENT_STEPS = new Set(['user_input', 'system_message']);
// ACP updates describing the environment rather than the conversation.
const SILENT_UPDATES = new Set([
  'available_commands_update',
  'usage_update',
  'config_option_update',
]);
const ACP_CHUNKS: Record<string, TextEvent['type']> = {
  agent_message_chunk: 'assistant_message',
  agent_thought_chunk: 'thinking',
  user_message_chunk: 'user_message',
};
// ACP `ToolKind` for tool names the shared map does not know.
const ACP_KINDS: Record<string, TranscriptToolKind> = {
  read: 'read_file',
  edit: 'edit_file',
  delete: 'edit_file',
  move: 'edit_file',
  search: 'search_files',
  execute: 'shell',
  fetch: 'web_fetch',
};
const PATH_KEYS = ['Path', 'DirectoryPath', 'SearchPath', 'SearchDirectory'];
const EXIT_CODE_LINE = /^Command exited with code (-?\d+)/m;

class AntigravityParser {
  readonly #builder = new TranscriptBuilder('antigravity');
  // stream-json state
  #step: StepText | undefined;
  readonly #steps = new Map<string, ToolCallEvent>();
  #stepUsage: TranscriptUsage | undefined;
  #stepSeconds: number | undefined;
  // ACP state
  #open: TextEvent | undefined;
  #models = new Set<string>();
  #model: string | undefined;
  #title: string | undefined;

  text(line: number, text: string): void {
    this.#flushStep();
    this.#builder.raw(line, text);
    if (text.startsWith('{'))
      this.#builder.warn(line, 'Truncated or invalid JSON line.');
  }

  finish(): Transcript {
    this.#flushStep();
    return this.#builder.finish();
  }

  // --- stream-json -------------------------------------------------------

  stream(line: number, value: JsonObject): void {
    const step = isRecord(value.step_update) ? value.step_update : undefined;
    if (value.event === 'step_update' && step !== undefined)
      return this.#stepUpdate(line, step, value);
    this.#flushStep();
    if (value.event === 'init') {
      const init = isRecord(value.init) ? value.init : {};
      const sessionId = asString(value.conversation_id);
      const model = asString(init.model);
      this.#stepUsage = undefined;
      this.#stepSeconds = undefined;
      this.#builder.startTurn({
        line,
        ...(sessionId === undefined ? {} : {sessionId}),
        ...(model === undefined ? {} : {model}),
      });
      this.#builder.setSession({cwd: asString(init.cwd)});
      return;
    }
    if (value.event === 'result' && isRecord(value.result))
      return this.#result(line, value.result);
    this.#builder.raw(line, value);
  }

  #stepUpdate(line: number, step: JsonObject, value: JsonObject): void {
    const type = asString(step.step_type);
    const index = asNumber(step.step_index);
    const key = `${asString(step.conversation_id) ?? ''}#${
      index ?? `${type}:${asString(step.tool_name)}`
    }`;
    if (this.#step !== undefined && this.#step.key !== key) this.#flushStep();
    const done = step.state === 'DONE' || step.state === 'ERROR';
    if (done) this.#countStep(step);

    if (type === 'tool' || isRecord(step.subagent_info))
      return this.#toolStep(line, key, step, done);
    if (type === 'agent_response') {
      const delta = asString(step.text_delta);
      if (delta !== undefined || done) this.#step ??= {key, line, text: ''};
      if (this.#step !== undefined && delta !== undefined)
        this.#step.text += delta;
      if (!done) return;
      const usage = isRecord(step.usage) ? step.usage : {};
      if ((asNumber(usage.thinking_tokens) ?? 0) > 0 && this.#step)
        this.#step.thought = true;
      this.#flushStep();
      if (step.state === 'ERROR')
        this.#builder.add({
          type: 'error',
          line,
          message: errorText(step.error) ?? 'Antigravity step failed.',
        });
      return;
    }
    if (type !== undefined && SILENT_STEPS.has(type)) return;
    this.#builder.raw(line, value);
  }

  /** Emit the buffered step: withheld reasoning first, then its text. */
  #flushStep(): void {
    const step = this.#step;
    if (step === undefined) return;
    this.#step = undefined;
    // The stream reports thinking tokens per step but never their text.
    if (step.thought === true)
      this.#builder.add({
        type: 'thinking',
        line: step.line,
        text: '',
        redacted: true,
      });
    if (step.text.trim() !== '')
      this.#builder.add({
        type: 'assistant_message',
        line: step.line,
        text: step.text,
      });
  }

  #toolStep(line: number, key: string, step: JsonObject, done: boolean): void {
    const info = isRecord(step.tool_info) ? step.tool_info : {};
    const subagent = isRecord(step.subagent_info)
      ? step.subagent_info
      : undefined;
    let tool = this.#steps.get(key);
    if (tool === undefined) {
      const name =
        asString(info.name) ??
        asString(step.tool_name) ??
        (subagent === undefined ? 'unknown' : 'invoke_subagent');
      tool = this.#startTool({
        line,
        name,
        input: info.parameters ?? subagent ?? {},
        status: 'pending',
      });
      this.#steps.set(key, tool);
    }
    if (!done) return;
    this.#steps.delete(key);
    const error = errorText(info.error);
    const fields: Partial<ToolCallEvent> = {
      status:
        step.state === 'ERROR' || error !== undefined ? 'failure' : 'success',
    };
    const output = outputText(info.output);
    if (output !== undefined) fields.output = output;
    if (error !== undefined) fields.error = error;
    const seconds = asNumber(step.duration_seconds);
    if (seconds !== undefined) fields.durationMs = Math.round(seconds * 1000);
    const exitCode = tool.kind === 'shell' ? exitCodeOf(output) : undefined;
    if (exitCode !== undefined) fields.exitCode = exitCode;
    Object.assign(tool, fields);
  }

  #countStep(step: JsonObject): void {
    if (isRecord(step.usage))
      this.#stepUsage = addUsage(this.#stepUsage, streamUsage(step.usage));
    const seconds = asNumber(step.duration_seconds);
    if (seconds !== undefined)
      this.#stepSeconds = (this.#stepSeconds ?? 0) + seconds;
  }

  #result(line: number, result: JsonObject): void {
    const turn = this.#builder.turn;
    const sessionId = asString(result.conversation_id);
    if (turn.sessionId === undefined && sessionId !== undefined)
      turn.sessionId = sessionId;

    const status = asString(result.status);
    if (status === 'SUCCESS') {
      turn.status = 'success';
    } else if (status !== undefined) {
      const error =
        errorText(result.error) ??
        `Antigravity run ended with status ${status}.`;
      this.#builder.add({type: 'error', line, message: error});
      turn.status = 'error';
      turn.error = error;
    }

    // Deltas normally carry the reply; keep `response` when they did not.
    const response = asString(result.response) ?? '';
    if (
      response.trim() !== '' &&
      !turn.events.some((event) => event.type === 'assistant_message')
    )
      this.#builder.add({type: 'assistant_message', line, text: response});

    for (const denied of asArray(result.denied_actions))
      this.#builder.add({
        type: 'notice',
        line,
        text: `Permission denied: ${JSON.stringify(denied)}`,
      });

    // A resumed conversation reports usage and wall time since its first
    // turn, so a later turn sums its own steps instead.
    if ((asNumber(result.num_turns) ?? 1) <= 1) {
      const usage = isRecord(result.usage)
        ? streamUsage(result.usage)
        : undefined;
      if (usage !== undefined) turn.usage = usage;
      const seconds = asNumber(result.duration_seconds);
      if (seconds !== undefined) turn.durationMs = Math.round(seconds * 1000);
    } else {
      if (this.#stepUsage !== undefined) turn.usage = this.#stepUsage;
      if (this.#stepSeconds !== undefined)
        turn.durationMs = Math.round(this.#stepSeconds * 1000);
    }
    this.#stepUsage = undefined;
    this.#stepSeconds = undefined;
  }

  // --- ACP JSON-RPC ------------------------------------------------------

  acp(line: number, message: JsonObject): void {
    this.#flushStep();
    const method = asString(message.method);
    if (method !== undefined) {
      const params = isRecord(message.params) ? message.params : {};
      if (method === 'session/update' && isRecord(params.update))
        return this.#acpUpdate(line, params.update, message);
      if (method === 'session/request_permission') {
        const call = isRecord(params.toolCall) ? params.toolCall : {};
        const title = asString(call.title) ?? asString(call.name) ?? 'a tool';
        this.#builder.add({
          type: 'notice',
          line,
          text: `Permission requested for ${title}.`,
        });
        return;
      }
      return this.#builder.raw(line, message);
    }
    if (isRecord(message.error)) {
      const error = errorText(message.error) ?? 'Antigravity ACP error.';
      this.#builder.add({type: 'error', line, message: error});
      const turn = this.#builder.turn;
      turn.status = 'error';
      turn.error = error;
      return;
    }
    const result = isRecord(message.result) ? message.result : undefined;
    if (result === undefined) return this.#builder.raw(line, message);
    if ('protocolVersion' in result || 'agentCapabilities' in result) {
      // `initialize` opens every invocation.
      this.#open = undefined;
      this.#model = undefined;
      this.#models = new Set();
      this.#builder.startTurn({line});
      return;
    }
    if (typeof result.sessionId === 'string')
      return this.#acpSession(line, result, result.sessionId);
    if (typeof result.stopReason === 'string')
      return this.#acpPromptEnd(line, result, result.stopReason);
    // `{}` acknowledges `session/set_model` and similar requests.
    if (Object.keys(result).length > 0) this.#builder.raw(line, message);
  }

  #acpSession(line: number, result: JsonObject, sessionId: string): void {
    const turn = this.#builder.turn;
    if (turn.sessionId !== undefined && turn.sessionId !== sessionId)
      this.#builder.startTurn({line, sessionId});
    else turn.sessionId = sessionId;
    const models = isRecord(result.models) ? result.models : {};
    for (const model of asArray(models.availableModels))
      if (isRecord(model) && typeof model.modelId === 'string')
        this.#models.add(model.modelId);
    this.#model = asString(models.currentModelId) ?? this.#model;
    this.#acpConfig(result.configOptions);
  }

  /** `model` plus `thought_level` name the model id `session/set_model` took. */
  #acpConfig(options: unknown): void {
    const current = (id: string) => {
      const option = asArray(options).find(
        (item) => isRecord(item) && item.id === id,
      );
      return isRecord(option) ? asString(option.currentValue) : undefined;
    };
    const model = current('model');
    if (model === undefined) return;
    const level = current('thought_level');
    const withLevel = level === undefined ? model : `${model}-${level}`;
    this.#model = this.#models.has(withLevel) ? withLevel : model;
  }

  #commitModel(): void {
    const turn = this.#builder.turn;
    if (this.#model === undefined || turn.model !== undefined) return;
    turn.model = this.#model;
    this.#builder.setModel(this.#model);
  }

  #acpUpdate(line: number, update: JsonObject, message: JsonObject): void {
    const kind = asString(update.sessionUpdate) ?? '';
    if (kind === 'config_option_update') this.#acpConfig(update.configOptions);
    if (SILENT_UPDATES.has(kind)) return;
    const chunk = Object.hasOwn(ACP_CHUNKS, kind)
      ? ACP_CHUNKS[kind]
      : undefined;
    if (chunk !== undefined) {
      const content = isRecord(update.content) ? update.content : {};
      const text = asString(content.text);
      if (content.type !== 'text' || text === undefined)
        return this.#builder.raw(line, message);
      this.#commitModel();
      return this.#appendText(line, chunk, text);
    }
    switch (kind) {
      case 'tool_call':
      case 'tool_call_update':
        this.#commitModel();
        return this.#acpTool(line, update, message);
      case 'plan': {
        const items = asArray(update.entries)
          .filter(isRecord)
          .map((entry) => ({
            text: asString(entry.content) ?? '',
            status: todoStatus(entry.status),
          }));
        this.#builder.add({type: 'todo_list', line, items});
        return;
      }
      case 'session_info_update': {
        const title = asString(update.title);
        if (title === undefined || title === this.#title) return;
        this.#title = title;
        this.#builder.add({type: 'notice', line, text: `Session: ${title}`});
        return;
      }
      case 'current_mode_update': {
        const mode = asString(update.currentModeId) ?? 'unknown';
        this.#builder.add({type: 'notice', line, text: `Mode: ${mode}`});
        return;
      }
    }
    this.#builder.raw(line, message);
  }

  /** Merge a chunk into the previous event when it is the same open text. */
  #appendText(line: number, type: TextEvent['type'], text: string): void {
    const open = this.#open;
    if (open?.type === type && this.#builder.turn.events.at(-1) === open) {
      open.text += text;
      return;
    }
    this.#open = this.#builder.add({type, line, text});
  }

  #acpTool(line: number, update: JsonObject, message: JsonObject): void {
    const callId = asString(update.toolCallId);
    if (callId === undefined) return this.#builder.raw(line, message);
    const input = update.rawInput ?? update.args;
    const tool =
      this.#builder.findTool(callId) ??
      this.#startTool(
        {
          line,
          callId,
          name: asString(update.name) ?? asString(update.title) ?? 'unknown',
          input: input ?? {},
          status: 'pending',
        },
        update,
      );
    const status = acpStatus(update.status);
    if (status === undefined || status === 'pending') return;
    const fields: Partial<ToolCallEvent> = {status};
    const output = outputText(update.rawOutput) ?? contentText(update.content);
    if (output !== undefined) fields.output = output;
    const diffs = asArray(update.content).filter(
      (item) => isRecord(item) && item.type === 'diff',
    );
    if (diffs.length > 0) fields.fileChanges = diffs.map(diffChange);
    const exitCode = tool.kind === 'shell' ? exitCodeOf(output) : undefined;
    if (exitCode !== undefined) fields.exitCode = exitCode;
    this.#builder.completeTool(callId, fields);
  }

  #acpPromptEnd(line: number, result: JsonObject, stopReason: string): void {
    this.#commitModel();
    const turn = this.#builder.turn;
    if (isRecord(result.usage)) turn.usage = acpUsage(result.usage);
    if (stopReason === 'end_turn') {
      turn.status = 'success';
      return;
    }
    const error = `Antigravity stopped: ${stopReason}.`;
    this.#builder.add({type: 'error', line, message: error});
    turn.status = 'error';
    turn.error = error;
  }

  // --- shared ------------------------------------------------------------

  /** Start a call with Antigravity's PascalCase inputs promoted. */
  #startTool(call: NewToolCall, acpUpdate?: JsonObject): ToolCallEvent {
    const params = isRecord(call.input) ? call.input : {};
    // `call_mcp_tool` wraps the MCP tool's own arguments with its server and
    // tool names; keep the arguments as the input, like other harnesses.
    const server = asString(params.ServerName);
    const mcpTool = asString(params.ToolName);
    if (call.name === 'call_mcp_tool' && server && mcpTool)
      return this.#builder.startTool({
        ...call,
        kind: 'mcp',
        input: params.Arguments ?? {},
        mcp: {server, tool: mcpTool},
      });
    const promoted = promoteToolFields(call.name, call.input);
    const extra: Partial<NewToolCall> = {};
    if (promoted.kind === 'unknown' && acpUpdate !== undefined) {
      const acpKind = asString(acpUpdate.kind) ?? '';
      const kind = Object.hasOwn(ACP_KINDS, acpKind)
        ? ACP_KINDS[acpKind]
        : undefined;
      if (kind !== undefined) extra.kind = kind;
    }
    const path =
      promoted.path ??
      pickString(params, PATH_KEYS) ??
      firstLocation(acpUpdate?.locations);
    if (path !== undefined) extra.path = path;
    if (promoted.query === undefined) {
      const pattern = asString(params.Pattern);
      if (pattern !== undefined) extra.query = pattern;
    }
    const kind = extra.kind ?? promoted.kind;
    const fileChanges =
      path === undefined ? undefined : fileChangesFor(kind, path, params);
    if (fileChanges !== undefined) extra.fileChanges = fileChanges;
    return this.#builder.startTool({...extra, ...call});
  }
}

function fileChangesFor(
  kind: TranscriptToolKind,
  path: string,
  params: JsonObject,
): TranscriptFileChange[] | undefined {
  // The 1.5 stream sends only the path; older ones sent the content.
  if (kind === 'write_file') {
    const content = asString(params.CodeContent);
    return [
      {
        path,
        kind: 'unknown',
        ...(content === undefined ? {} : {newText: content}),
      },
    ];
  }
  return kind === 'edit_file' ? [{path, kind: 'update'}] : undefined;
}

/** ACP `{type: "diff", path, oldText, newText}` tool content. */
function diffChange(item: unknown): TranscriptFileChange {
  const diff = isRecord(item) ? item : {};
  const oldText = asString(diff.oldText);
  const newText = asString(diff.newText);
  return {
    path: asString(diff.path) ?? '',
    kind: oldText === undefined ? 'add' : 'update',
    ...(oldText === undefined ? {} : {oldText}),
    ...(newText === undefined ? {} : {newText}),
  };
}

function acpStatus(value: unknown): ToolCallStatus | undefined {
  switch (value) {
    case 'pending':
    case 'in_progress':
      return 'pending';
    case 'completed':
      return 'success';
    case 'failed':
      return 'failure';
  }
  return undefined;
}

function todoStatus(value: unknown): 'pending' | 'in_progress' | 'completed' {
  return value === 'in_progress' || value === 'completed' ? value : 'pending';
}

function streamUsage(usage: JsonObject): TranscriptUsage {
  return pickUsage({
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cachedInputTokens: usage.cache_read_tokens,
    reasoningTokens: usage.thinking_tokens,
  });
}

function acpUsage(usage: JsonObject): TranscriptUsage {
  return pickUsage({
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cachedInputTokens: usage.cachedReadTokens,
    cacheWriteTokens: usage.cachedWriteTokens,
    reasoningTokens: usage.thoughtTokens,
  });
}

function pickUsage(
  values: Partial<Record<keyof TranscriptUsage, unknown>>,
): TranscriptUsage {
  const usage: TranscriptUsage = {};
  for (const [key, value] of Object.entries(values)) {
    const number = asNumber(value);
    if (number !== undefined) usage[key as keyof TranscriptUsage] = number;
  }
  return usage;
}

function addUsage(
  total: TranscriptUsage | undefined,
  usage: TranscriptUsage,
): TranscriptUsage {
  const next: TranscriptUsage = {...total};
  for (const [key, value] of Object.entries(usage)) {
    const field = key as keyof TranscriptUsage;
    next[field] = (next[field] ?? 0) + value;
  }
  return next;
}

/** Tool output as streamed: strings as they are, anything else as JSON. */
function outputText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** Text of ACP tool content: `{type: "content", content: {type: "text"}}`. */
function contentText(content: unknown): string | undefined {
  const texts = asArray(content)
    .map((item) =>
      isRecord(item) && isRecord(item.content) ? item.content : {},
    )
    .filter((block) => block.type === 'text')
    .map((block) => asString(block.text) ?? '');
  return texts.length === 0 ? undefined : texts.join('\n');
}

function errorText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() === '' ? undefined : value;
  if (!isRecord(value)) return undefined;
  return (
    errorText(value.message) ??
    errorText(value.error) ??
    errorText(value.detail)
  );
}

function exitCodeOf(output: string | undefined): number | undefined {
  const match = output === undefined ? null : EXIT_CODE_LINE.exec(output);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

function pickString(
  input: JsonObject,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = asString(input[key]);
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

function firstLocation(locations: unknown): string | undefined {
  const [first] = asArray(locations);
  return isRecord(first) ? asString(first.path) : undefined;
}
