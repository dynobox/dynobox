import {
  type NewToolCall,
  type NewTranscriptEvent,
  TranscriptBuilder,
} from '../internal/builder.js';
import {
  asNumber,
  asString,
  isRecord,
  type JsonObject,
  readJsonl,
} from '../internal/jsonl.js';
import type {
  AssistantMessageEvent,
  ThinkingEvent,
  TodoListEvent,
  ToolCallEvent,
  Transcript,
  TranscriptFileChange,
  TranscriptToolKind,
  TranscriptTurn,
  TranscriptUsage,
} from '../types.js';

/**
 * Parse Cursor agent headless output (`-p --output-format stream-json`) into
 * the normalized model.
 *
 * Each invocation starts with a `system`/`init` line and the prompt as a
 * `user` line, and ends with a `result` line. Thinking streams as `thinking`
 * deltas closed by `completed`; assistant text arrives as one `assistant` line
 * per segment between tool calls. Tools are `tool_call` lines, `started` then
 * `completed`, keyed by `call_id`, with the call under a `<name>ToolCall` key
 * and its outcome in that object's `result`.
 */
export function parseCursor(raw: string): Transcript {
  const parser = new CursorParser();
  for (const entry of readJsonl(raw)) {
    if (entry.kind === 'text') parser.text(entry.line, entry.text);
    else parser.json(entry.line, entry.value);
  }
  return parser.finish();
}

type Context = {line: number; timestamp?: string};

type ToolUpdate = Partial<Omit<ToolCallEvent, 'id' | 'type' | 'line'>>;

/** A `tool_call` payload resolved to a tool name and input. */
type CursorTool = {
  name: string;
  input: unknown;
  /** The object holding `args` and `result`. */
  body: JsonObject;
  kind?: TranscriptToolKind;
  mcp?: {server: string; tool: string};
};

const TODO_TOOLS = new Set(['updateTodos', 'todoWrite']);

class CursorParser {
  readonly #builder = new TranscriptBuilder('cursor');
  readonly #todos = new Map<string, TodoListEvent>();
  #hasTurn = false;
  #turnClosed = false;
  #initSeen = false;
  /** Open thinking block that later deltas extend. */
  #thinking: ThinkingEvent | undefined;
  /** Assistant text that an adjacent assistant line extends. */
  #assistant: AssistantMessageEvent | undefined;

  text(line: number, text: string): void {
    if (text.startsWith('{')) {
      this.#builder.warn(line, 'Line is not valid JSON (truncated?).');
    }
    this.#add({type: 'raw', line, value: text});
  }

  json(line: number, value: JsonObject): void {
    const context = lineContext(line, value);
    // Only an adjacent line of the same kind extends open text.
    if (value.type !== 'assistant') this.#assistant = undefined;
    if (value.type !== 'thinking') this.#thinking = undefined;
    switch (value.type) {
      case 'system':
        if (value.subtype === 'init') return this.#init(context, value);
        break;
      case 'user':
        return this.#user(context, value);
      case 'assistant':
        return this.#assistantText(context, value);
      case 'thinking':
        if (value.subtype === 'delta')
          return this.#thinkingDelta(context, value);
        if (value.subtype === 'completed') {
          this.#thinking = undefined;
          return;
        }
        break;
      case 'tool_call':
        if (value.subtype === 'started' || value.subtype === 'completed') {
          return this.#toolCall(context, value);
        }
        break;
      case 'interaction_query':
        return this.#interaction(context, value);
      case 'result':
        return this.#result(context, value);
    }
    this.#add({...context, type: 'raw', value});
  }

  finish(): Transcript {
    return this.#builder.finish();
  }

  #turn(line: number): TranscriptTurn {
    if (this.#hasTurn) return this.#builder.turn;
    this.#hasTurn = true;
    return this.#builder.startTurn({line});
  }

  /** Add an event. Any event ends open thinking and assistant text. */
  #add<E extends NewTranscriptEvent>(event: E): E & {id: string} {
    this.#turn(event.line);
    this.#thinking = undefined;
    this.#assistant = undefined;
    return this.#builder.add(event);
  }

  #init(context: Context, value: JsonObject): void {
    const sessionId = asString(value.session_id);
    const previous = this.#hasTurn ? this.#builder.turn.sessionId : undefined;
    let turn: TranscriptTurn;
    if (this.#hasTurn && (this.#turnClosed || this.#initSeen)) {
      turn = this.#builder.startTurn({line: context.line});
    } else {
      turn = this.#turn(context.line);
    }
    this.#turnClosed = false;
    this.#initSeen = true;
    if (sessionId !== undefined) turn.sessionId = sessionId;
    const model = asString(value.model);
    if (model !== undefined) {
      turn.model = model;
      this.#builder.setModel(model);
    }
    const cwd = asString(value.cwd);
    this.#builder.setSession({cwd});
    this.#add({
      ...context,
      type: 'notice',
      routine: true,
      text: [
        sessionId !== undefined && sessionId === previous
          ? 'Session resumed'
          : 'Session started',
        model,
        cwd === undefined ? undefined : `cwd ${cwd}`,
      ]
        .filter((part) => part !== undefined)
        .join(' · '),
    });
  }

  #user(context: Context, value: JsonObject): void {
    const message = isRecord(value.message) ? value.message : {};
    const text = messageText(message.content);
    if (text === undefined) {
      this.#add({...context, type: 'raw', value});
      return;
    }
    this.#add({...context, type: 'user_message', text});
  }

  #assistantText(context: Context, value: JsonObject): void {
    const message = isRecord(value.message) ? value.message : {};
    const text = messageText(message.content);
    if (text === undefined) {
      this.#add({...context, type: 'raw', value});
      return;
    }
    if (text === '') return;
    // Adjacent segments are one reply, as Cursor's own `result` joins them.
    if (this.#assistant !== undefined) {
      this.#assistant.text += text;
      return;
    }
    this.#assistant = this.#add({...context, type: 'assistant_message', text});
  }

  #thinkingDelta(context: Context, value: JsonObject): void {
    const text = asString(value.text) ?? '';
    if (this.#thinking !== undefined) {
      this.#thinking.text += text;
      return;
    }
    this.#thinking = this.#add({...context, type: 'thinking', text});
  }

  #toolCall(context: Context, value: JsonObject): void {
    const payload = isRecord(value.tool_call) ? value.tool_call : {};
    const tool = resolveTool(payload);
    if (tool === undefined) {
      this.#add({...context, type: 'raw', value});
      return;
    }
    const callId = asString(value.call_id) ?? asString(payload.toolCallId);
    const completed = value.subtype === 'completed';

    if (TODO_TOOLS.has(tool.name)) {
      this.#todoList(context, tool, callId, completed);
      return;
    }

    const existing =
      callId === undefined ? undefined : this.#builder.findTool(callId);
    let event = existing;
    if (event === undefined) {
      const call: NewToolCall = {
        ...context,
        name: tool.name,
        input: tool.input,
        status: 'pending',
        ...(callId === undefined ? {} : {callId}),
        ...(tool.kind === undefined ? {} : {kind: tool.kind}),
        ...(tool.mcp === undefined ? {} : {mcp: tool.mcp}),
        ...promotedFields(tool),
      };
      const fileChanges = fileChangesFor(tool, undefined);
      if (fileChanges !== undefined) call.fileChanges = fileChanges;
      this.#turn(context.line);
      event = this.#builder.startTool(call);
    }
    if (!completed) return;

    const update = toolResult(tool);
    const durationMs = elapsed(payload.startedAtMs, payload.completedAtMs);
    if (durationMs !== undefined) update.durationMs = durationMs;
    Object.assign(event, update);
  }

  #todoList(
    context: Context,
    tool: CursorTool,
    callId: string | undefined,
    completed: boolean,
  ): void {
    const args = isRecord(tool.body.args) ? tool.body.args : {};
    const result = isRecord(tool.body.result) ? tool.body.result : {};
    const success = isRecord(result.success) ? result.success : {};
    // The result holds the merged list; the args may hold only changes.
    const items =
      todoItems(success.todos) ?? todoItems(args.todos) ?? ([] as const);
    const existing = callId === undefined ? undefined : this.#todos.get(callId);
    if (existing !== undefined) {
      if (completed && todoItems(success.todos) !== undefined) {
        existing.items = [...items];
      }
      return;
    }
    const event = this.#add({...context, type: 'todo_list', items: [...items]});
    if (callId !== undefined) this.#todos.set(callId, event);
  }

  #interaction(context: Context, value: JsonObject): void {
    const queryType = asString(value.query_type);
    // The askQuestion tool call that follows carries the question and answer.
    if (queryType === 'askQuestionInteractionQuery') return;
    // Cursor asks before some tools (web fetch) and the run approves them.
    // Only a refusal says something the tool call does not.
    if (value.subtype === 'request') return;
    const response = isRecord(value.response) ? value.response : {};
    if (isApproved(response)) return;
    const reason = findString(response, 'reason');
    this.#add({
      ...context,
      type: 'notice',
      text:
        `Interaction ${asString(value.subtype) ?? 'query'}: ${queryType ?? 'unknown'}` +
        (reason === undefined ? '' : ` (${reason})`),
    });
  }

  #result(context: Context, value: JsonObject): void {
    const turn = this.#turn(context.line);
    const isError = value.is_error === true || value.subtype === 'error';
    turn.status = isError ? 'error' : 'success';
    const durationMs = asNumber(value.duration_ms);
    if (durationMs !== undefined) turn.durationMs = durationMs;
    const usage = resultUsage(value.usage);
    if (usage !== undefined) turn.usage = usage;
    if (isError) {
      const message =
        asString(value.result) ||
        asString(value.error) ||
        findString(value.error, 'message') ||
        'Cursor run failed';
      turn.error = message;
      this.#add({...context, type: 'error', message});
    }
    this.#turnClosed = true;
  }
}

function lineContext(line: number, value: JsonObject): Context {
  const context: Context = {line};
  const ms = asNumber(value.timestamp_ms);
  if (ms !== undefined) {
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) context.timestamp = date.toISOString();
  }
  return context;
}

/** Text of a message's content parts, or undefined if it has none. */
function messageText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const texts = content
    .filter(isRecord)
    .map((part) => asString(part.text))
    .filter((text) => text !== undefined);
  return texts.length === 0 ? undefined : texts.join('');
}

/**
 * Name and input of a `tool_call` payload. Built-in tools sit under a
 * `<name>ToolCall` key and keep that name (`readToolCall` is `read`), as
 * Dynobox's own tool events do. MCP calls are named `mcp__<server>__<tool>`
 * with the server Dynobox's mock was registered as.
 */
function resolveTool(payload: JsonObject): CursorTool | undefined {
  const fn = isRecord(payload.function) ? payload.function : undefined;
  if (fn !== undefined && typeof fn.name === 'string') {
    return {
      name: fn.name,
      input: parseArguments(fn.arguments ?? fn.args),
      body: fn,
    };
  }

  const mcpCall = isRecord(payload.mcpToolCall)
    ? payload.mcpToolCall
    : undefined;
  if (mcpCall !== undefined) {
    const args = isRecord(mcpCall.args) ? mcpCall.args : {};
    const server =
      asString(args.serverIdentifier) || asString(args.providerIdentifier);
    const tool = asString(args.toolName) || asString(args.name);
    if (server !== undefined && tool !== undefined) {
      const logical = logicalServer(server);
      return {
        name: `mcp__${logical}__${tool}`,
        input: args.args,
        body: mcpCall,
        kind: 'mcp',
        mcp: {server: logical, tool},
      };
    }
  }

  for (const [key, body] of Object.entries(payload)) {
    if (!key.endsWith('ToolCall') || !isRecord(body)) continue;
    const base = key.slice(0, -'ToolCall'.length) || key;
    return {
      name: `${base.slice(0, 1).toLowerCase()}${base.slice(1)}`,
      input: body.args,
      body,
    };
  }
  return undefined;
}

/**
 * Dynobox registers each MCP mock with Cursor as `<server>_dynobox`, which
 * Cursor reports as `plugin-dynobox-<server>_dynobox`.
 */
function logicalServer(server: string): string {
  return /^(?:plugin-dynobox-)?(.+)_dynobox$/.exec(server)?.[1] ?? server;
}

function parseArguments(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** Fields `promoteToolFields` would miss in Cursor's argument names. */
function promotedFields(
  tool: CursorTool,
): Pick<ToolCallEvent, 'path' | 'query'> {
  const args = isRecord(tool.input) ? tool.input : {};
  const fields: Pick<ToolCallEvent, 'path' | 'query'> = {};
  const pattern = asString(args.globPattern);
  if (pattern !== undefined && pattern !== '') fields.query = pattern;
  const directory = asString(args.targetDirectory);
  if (directory !== undefined && directory !== '') fields.path = directory;
  return fields;
}

/** Outcome fields of a completed call, from its `result`. */
function toolResult(tool: CursorTool): ToolUpdate {
  const result = tool.body.result;
  if (!isRecord(result)) return {status: 'success'};

  const success = result.success;
  if (isRecord(success)) {
    const update: ToolUpdate = {status: 'success'};
    const exitCode = asNumber(success.exitCode ?? success.exit_code);
    if (exitCode !== undefined) {
      update.exitCode = exitCode;
      if (exitCode !== 0) update.status = 'failure';
      const output = shellOutput(success);
      if (output !== undefined) update.output = output;
    } else if (success.isError === true || success.is_error === true) {
      update.status = 'failure';
      const error = successOutput(success);
      if (error !== undefined) update.error = error;
    } else {
      const output = successOutput(success);
      if (output !== undefined) update.output = output;
    }
    const fileChanges = fileChangesFor(tool, success);
    if (fileChanges !== undefined) update.fileChanges = fileChanges;
    return update;
  }
  if (success === true) return {status: 'success'};

  // Every other outcome (failure, error, rejected, permissionDenied, ...)
  // is a failure.
  const update: ToolUpdate = {status: 'failure'};
  // Skip flags such as `isBackground` that sit beside the outcome.
  const [key, detail] =
    Object.entries(result).find(
      ([, value]) => isRecord(value) || typeof value === 'string',
    ) ?? [];
  if (isRecord(detail)) {
    const exitCode = asNumber(detail.exitCode ?? detail.exit_code);
    const output = shellOutput(detail);
    if (exitCode !== undefined) update.exitCode = exitCode;
    if (exitCode !== undefined && output !== undefined) {
      update.output = output;
      return update;
    }
  }
  const message =
    asString(detail) ||
    ['message', 'errorMessage', 'reason', 'error']
      .map((name) => findString(detail, name))
      .find((text) => text !== undefined) ||
    (detail === undefined ? undefined : `${key}: ${JSON.stringify(detail)}`);
  if (message !== undefined) update.error = message;
  return update;
}

function shellOutput(result: JsonObject): string | undefined {
  const interleaved = asString(result.interleavedOutput);
  if (interleaved !== undefined) return interleaved;
  const stdout = asString(result.stdout);
  const stderr = asString(result.stderr);
  if (stdout === undefined && stderr === undefined) return undefined;
  return [stdout, stderr]
    .filter((part) => part !== undefined && part !== '')
    .join('\n');
}

/** `{id, webFetchRequestResponse: {approved: {}}}`: the run said yes. */
function isApproved(response: JsonObject): boolean {
  return Object.values(response).some(
    (answer) => isRecord(answer) && answer.approved !== undefined,
  );
}

function successOutput(success: JsonObject): string | undefined {
  // Web fetch: `{url, markdown}`.
  const markdown = asString(success.markdown);
  if (markdown !== undefined) return markdown;
  const content = success.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    // MCP results: `[{text: {text}}]`.
    return content
      .map((part) => {
        if (!isRecord(part)) return JSON.stringify(part);
        if (typeof part.text === 'string') return part.text;
        if (isRecord(part.text) && typeof part.text.text === 'string') {
          return part.text.text;
        }
        return JSON.stringify(part);
      })
      .join('\n');
  }
  if (Array.isArray(success.files)) {
    return success.files.filter((file) => typeof file === 'string').join('\n');
  }
  const message = asString(success.message);
  if (message !== undefined) return message;
  return JSON.stringify(success);
}

/**
 * File changes of an edit / write / delete call. Cursor's edit args hold the
 * new text for the edited region; its result holds the whole file before and
 * after, and a unified diff.
 */
function fileChangesFor(
  tool: CursorTool,
  success: JsonObject | undefined,
): TranscriptFileChange[] | undefined {
  const args = isRecord(tool.input) ? tool.input : {};
  const path = asString(success?.path) ?? asString(args.path);
  if (path === undefined) return undefined;
  if (tool.name === 'delete') return [{path, kind: 'delete'}];
  if (tool.name !== 'edit' && tool.name !== 'write') return undefined;

  const change: TranscriptFileChange = {path, kind: 'unknown'};
  const before = asString(success?.beforeFullFileContent);
  const after =
    asString(success?.afterFullFileContent) ??
    asString(args.streamContent) ??
    asString(args.fileText);
  const diff = asString(success?.diffString);
  if (success !== undefined) {
    change.kind =
      before === undefined &&
      (diff === undefined || diff.startsWith('--- /dev/null'))
        ? 'add'
        : 'update';
  }
  if (before !== undefined) change.oldText = before;
  if (after !== undefined) change.newText = after;
  if (diff !== undefined) change.patch = diff;
  return [change];
}

function todoItems(value: unknown): TodoListEvent['items'] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter(isRecord).map((todo) => ({
    text: asString(todo.content) ?? asString(todo.text) ?? '',
    status: todoStatus(asString(todo.status)),
  }));
}

function todoStatus(
  status: string | undefined,
): TodoListEvent['items'][number]['status'] {
  const normalized = status
    ?.toLowerCase()
    .replace(/^todo_status_/, '')
    .replace(/[^a-z]/g, '');
  if (normalized === 'inprogress') return 'in_progress';
  if (
    normalized === 'completed' ||
    normalized === 'complete' ||
    normalized === 'done'
  ) {
    return 'completed';
  }
  if (normalized === 'cancelled' || normalized === 'canceled') {
    return 'cancelled';
  }
  return 'pending';
}

function elapsed(start: unknown, end: unknown): number | undefined {
  const from = Number(start);
  const to = Number(end);
  if (start === undefined || end === undefined) return undefined;
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) {
    return undefined;
  }
  return to - from;
}

function resultUsage(value: unknown): TranscriptUsage | undefined {
  if (!isRecord(value)) return undefined;
  const usage: TranscriptUsage = {};
  const input = asNumber(value.inputTokens);
  if (input !== undefined) usage.inputTokens = input;
  const output = asNumber(value.outputTokens);
  if (output !== undefined) usage.outputTokens = output;
  const cacheRead = asNumber(value.cacheReadTokens);
  if (cacheRead !== undefined) usage.cachedInputTokens = cacheRead;
  const cacheWrite = asNumber(value.cacheWriteTokens);
  if (cacheWrite !== undefined) usage.cacheWriteTokens = cacheWrite;
  return Object.keys(usage).length === 0 ? undefined : usage;
}

/** First non-empty string under `key`, searching nested objects. */
function findString(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const direct = asString(value[key]);
  if (direct !== undefined && direct.trim() !== '') return direct;
  for (const nested of Object.values(value)) {
    const found = findString(nested, key);
    if (found !== undefined) return found;
  }
  return undefined;
}
