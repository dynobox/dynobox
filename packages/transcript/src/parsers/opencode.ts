import {type NewToolCall, TranscriptBuilder} from '../internal/builder.js';
import {
  asArray,
  asNumber,
  asString,
  isRecord,
  type JsonlLine,
  type JsonObject,
  readJsonl,
} from '../internal/jsonl.js';
import {normalizeToolKind} from '../toolKinds.js';
import type {
  AssistantMessageEvent,
  ThinkingEvent,
  TodoListEvent,
  ToolCallEvent,
  ToolCallStatus,
  Transcript,
  TranscriptEvent,
  TranscriptFileChange,
  TranscriptUsage,
} from '../types.js';

/**
 * Parse `opencode run --format json` output into the normalized model.
 *
 * Line types: `step_start`, `step_finish` (per-step tokens and cost),
 * `text`, `reasoning` (only with `--thinking`), `tool_use` (a tool part,
 * printed once it completed or failed) and `error`. The stream has no
 * session-start line: a turn ends at a `step_finish` whose reason is not
 * `tool-calls`, or at an `error`, and the next line starts a new turn.
 * Lines from another session inside a turn are subagent (child session)
 * work; they stay in the turn and nest under the `task` call that ran them
 * when that call names the child session.
 */
export function parseOpencode(raw: string): Transcript {
  const parser = new OpencodeParser();
  for (const entry of readJsonl(raw)) parser.line(entry);
  return parser.finish();
}

/** OpenCode built-in tools whose names `normalizeToolKind` does not know. */
const BUILTIN_TOOLS = new Set([
  'question',
  'todowrite',
  'todoread',
  'invalid',
  'batch',
  'lsp',
  'lsp_diagnostics',
  'lsp_hover',
  'codesearch',
  'plan_enter',
  'plan_exit',
]);

/** Step finish reasons after which OpenCode keeps working on the turn. */
const CONTINUE_REASONS = new Set(['tool-calls', 'unknown']);

type TextBlock = {
  event: AssistantMessageEvent | ThinkingEvent;
  messageId: string | undefined;
  /** Text of each part merged into the event, by part key. */
  parts: Map<string, string>;
};

type TrackedPart =
  | {kind: 'text'; block: TextBlock}
  | {kind: 'tool'; event: ToolCallEvent}
  | {kind: 'todo'; event: TodoListEvent};

class OpencodeParser {
  readonly #builder = new TranscriptBuilder('opencode');
  #started = false;
  #turnEnded = false;
  #parts = new Map<string, TrackedPart>();
  #firstTimestamp: number | undefined;
  /** Events from child sessions, nested once their task call is known. */
  readonly #childEvents: {event: TranscriptEvent; sessionId: string}[] = [];
  /** Task call id by the child session it ran. */
  readonly #taskSessions = new Map<string, string>();

  line(entry: JsonlLine): void {
    if (entry.kind === 'text') {
      this.#builder.raw(entry.line, entry.text);
      if (/^[[{]/.test(entry.text)) {
        this.#builder.warn(
          entry.line,
          'Line is not valid JSON (truncated?); kept as raw text.',
        );
      }
      return;
    }
    const {line, value} = entry;
    const part = isRecord(value.part) ? value.part : undefined;
    const sessionId = asString(value.sessionID) ?? asString(part?.sessionID);
    if (!this.#started || this.#turnEnded) this.#startTurn(line, sessionId);
    const turn = this.#builder.turn;
    if (turn.sessionId === undefined && sessionId !== undefined) {
      turn.sessionId = sessionId;
    }
    const child =
      sessionId !== undefined &&
      turn.sessionId !== undefined &&
      sessionId !== turn.sessionId;
    this.#track(asNumber(value.timestamp));

    const before = turn.events.length;
    if (!this.#event(line, value, part, child)) this.#builder.raw(line, value);
    if (child && sessionId !== undefined) {
      for (const event of turn.events.slice(before)) {
        this.#childEvents.push({event, sessionId});
      }
    }
  }

  finish(): Transcript {
    for (const {event, sessionId} of this.#childEvents) {
      const callId = this.#taskSessions.get(sessionId);
      if (callId !== undefined) event.parentCallId = callId;
    }
    return this.#builder.finish();
  }

  #startTurn(line: number, sessionId: string | undefined): void {
    this.#builder.startTurn(
      sessionId === undefined ? {line} : {line, sessionId},
    );
    this.#started = true;
    this.#turnEnded = false;
    this.#parts = new Map();
    this.#firstTimestamp = undefined;
  }

  /** The turn lasts from its first to its last timestamped line. */
  #track(timestamp: number | undefined): void {
    if (timestamp === undefined) return;
    this.#firstTimestamp ??= timestamp;
    const duration = timestamp - this.#firstTimestamp;
    if (duration >= 0) this.#builder.turn.durationMs = duration;
  }

  /** Returns false for a line with no rule. */
  #event(
    line: number,
    value: JsonObject,
    part: JsonObject | undefined,
    child: boolean,
  ): boolean {
    switch (value.type) {
      case 'step_start':
        return part !== undefined;
      case 'step_finish':
        if (part === undefined) return false;
        this.#stepFinish(line, value, part, child);
        return true;
      case 'text':
      case 'reasoning':
        if (part === undefined || typeof part.text !== 'string') return false;
        this.#text(line, value, part, value.type);
        return true;
      case 'tool_use':
        if (part === undefined || !isRecord(part.state)) return false;
        this.#tool(line, value, part, part.state);
        return true;
      case 'error': {
        const message =
          errorMessage(value.error) ?? 'OpenCode reported an error.';
        this.#builder.add({
          type: 'error',
          line,
          message,
          ...timestamp(asNumber(value.timestamp)),
        });
        if (!child) {
          const turn = this.#builder.turn;
          turn.status = 'error';
          turn.error = message;
          this.#turnEnded = true;
        }
        return true;
      }
      default:
        return false;
    }
  }

  #stepFinish(
    line: number,
    value: JsonObject,
    part: JsonObject,
    child: boolean,
  ): void {
    const turn = this.#builder.turn;
    const usage = addUsage(turn.usage, part);
    if (usage !== undefined) turn.usage = usage;
    const reason = asString(part.reason);
    if (child || reason === undefined || CONTINUE_REASONS.has(reason)) return;
    this.#turnEnded = true;
    turn.status ??= 'success';
    if (reason !== 'stop') {
      this.#builder.add({
        type: 'notice',
        line,
        text: `Step finished: ${reason}`,
        ...timestamp(asNumber(value.timestamp)),
      });
    }
  }

  #text(
    line: number,
    value: JsonObject,
    part: JsonObject,
    type: 'text' | 'reasoning',
  ): void {
    const text = asString(part.text) ?? '';
    const key = partKey(part, line);
    const messageId = asString(part.messageID);
    const eventType = type === 'text' ? 'assistant_message' : 'thinking';
    const tracked = this.#parts.get(key);
    let block = tracked?.kind === 'text' ? tracked.block : undefined;
    if (block === undefined) {
      // Consecutive parts of one message are one message.
      const last = this.#builder.turn.events.at(-1);
      const previous = [...this.#parts.values()].find(
        (entry) => entry.kind === 'text' && entry.block.event === last,
      );
      if (
        previous?.kind === 'text' &&
        previous.block.event.type === eventType &&
        previous.block.messageId === messageId &&
        messageId !== undefined
      ) {
        block = previous.block;
      }
    }
    if (block === undefined) {
      if (text === '' && type === 'text') return;
      const time = isRecord(part.time) ? part.time : undefined;
      const stamp = timestamp(
        asNumber(time?.start) ?? asNumber(value.timestamp),
      );
      const event =
        eventType === 'assistant_message'
          ? this.#builder.add({type: eventType, line, text, ...stamp})
          : this.#builder.add({type: eventType, line, text, ...stamp});
      block = {event, messageId, parts: new Map()};
    }
    block.parts.set(key, text);
    block.event.text = [...block.parts.values()].join('');
    if (block.event.type === 'thinking') {
      if (block.event.text === '') block.event.redacted = true;
      else delete block.event.redacted;
    }
    this.#parts.set(key, {kind: 'text', block});
  }

  #tool(
    line: number,
    value: JsonObject,
    part: JsonObject,
    state: JsonObject,
  ): void {
    const key = partKey(part, line);
    const tracked = this.#parts.get(key);
    const fields = toolFields(part, state);
    const time = isRecord(state.time) ? state.time : undefined;
    const stamp = timestamp(asNumber(time?.start) ?? asNumber(value.timestamp));

    const childSession = taskSession(state);
    if (childSession !== undefined && fields.callId !== undefined) {
      this.#taskSessions.set(childSession, fields.callId);
    }

    if (fields.name === 'todowrite' && fields.status !== 'failure') {
      const items = todoItems(fields.input);
      if (tracked?.kind === 'todo') {
        tracked.event.items = items;
        return;
      }
      if (tracked === undefined) {
        const event = this.#builder.add({
          type: 'todo_list',
          line,
          items,
          ...stamp,
        });
        this.#parts.set(key, {kind: 'todo', event});
        return;
      }
    }
    if (tracked?.kind === 'tool') {
      Object.assign(tracked.event, fields);
      return;
    }
    const event = this.#builder.startTool({...fields, line, ...stamp});
    this.#parts.set(key, {kind: 'tool', event});
  }
}

function toolFields(
  part: JsonObject,
  state: JsonObject,
): Omit<NewToolCall, 'line'> {
  const name = asString(part.tool) ?? 'unknown';
  const input = state.input;
  const meta = toolMetadata(state);
  const status = toolStatus(state, meta);
  const fields: Omit<NewToolCall, 'line'> = {name, input, status};

  const callId = asString(part.callID) ?? asString(part.id);
  if (callId !== undefined) fields.callId = callId;
  const mcp = mcpName(name);
  if (mcp !== undefined) {
    fields.kind = 'mcp';
    fields.mcp = mcp;
  }

  const output = asString(state.output);
  if (output !== undefined && output !== '') fields.output = output;
  const error = errorMessage(state.error);
  if (error !== undefined) fields.error = error;
  const exitCode = asNumber(meta.exit);
  if (exitCode !== undefined) fields.exitCode = exitCode;
  const time = isRecord(state.time) ? state.time : undefined;
  const start = asNumber(time?.start);
  const end = asNumber(time?.end);
  if (start !== undefined && end !== undefined && end >= start) {
    fields.durationMs = end - start;
  }

  const changes = fileChanges(name, input, meta);
  if (changes !== undefined) {
    fields.fileChanges = changes;
    const path = changes[0]?.path;
    if (path !== undefined && !hasPathInput(input)) fields.path = path;
  }
  return fields;
}

/** v2 nests the tool's own metadata under `metadata.metadata`. */
function toolMetadata(state: JsonObject): JsonObject {
  const outer = isRecord(state.metadata) ? state.metadata : {};
  return isRecord(outer.metadata) ? outer.metadata : outer;
}

function toolStatus(state: JsonObject, meta: JsonObject): ToolCallStatus {
  switch (state.status) {
    case 'completed':
      // A shell that exited non-zero, or was killed (exit null), failed.
      if (typeof meta.exit === 'number') {
        return meta.exit === 0 ? 'success' : 'failure';
      }
      return 'exit' in meta && meta.exit === null ? 'failure' : 'success';
    case 'error':
      return 'failure';
    default:
      return 'pending';
  }
}

/**
 * OpenCode names MCP tools `<server>_<tool>` with no marker, so any tool it
 * does not ship whose name has an underscore is taken as MCP, split at the
 * first underscore. A server name with an underscore splits wrongly.
 */
function mcpName(name: string): {server: string; tool: string} | undefined {
  if (normalizeToolKind(name) !== 'unknown' || BUILTIN_TOOLS.has(name)) {
    return undefined;
  }
  const split = name.indexOf('_');
  if (split <= 0 || split === name.length - 1) return undefined;
  return {server: name.slice(0, split), tool: name.slice(split + 1)};
}

function fileChanges(
  name: string,
  input: unknown,
  meta: JsonObject,
): TranscriptFileChange[] | undefined {
  const args = isRecord(input) ? input : {};
  const files = asArray(meta.files).filter(isRecord);
  if (files.length > 0) return files.flatMap(metadataFileChange);

  switch (name) {
    case 'write': {
      const path = filePath(args);
      if (path === undefined) return undefined;
      const change: TranscriptFileChange = {
        path,
        kind:
          meta.exists === true
            ? 'update'
            : meta.exists === false
              ? 'add'
              : 'unknown',
      };
      const content = asString(args.content);
      if (content !== undefined) change.newText = content;
      return [change];
    }
    case 'edit': {
      const path = filePath(args);
      if (path === undefined) return undefined;
      const change: TranscriptFileChange = {path, kind: 'update'};
      const oldText = asString(args.oldString);
      if (oldText !== undefined) change.oldText = oldText;
      const newText = asString(args.newString);
      if (newText !== undefined) change.newText = newText;
      const patch = asString(meta.diff);
      if (patch !== undefined && patch !== '') change.patch = patch;
      return [change];
    }
    case 'multiedit': {
      const path = filePath(args);
      return path === undefined ? undefined : [{path, kind: 'update'}];
    }
    case 'patch':
    case 'apply_patch': {
      const text = asString(args.patchText) ?? asString(args.patch);
      return text === undefined ? undefined : patchTextChanges(text);
    }
    default:
      return undefined;
  }
}

/** v2 `{file, patch, status}`; v1 `{filePath, diff, type, before, after}`. */
function metadataFileChange(file: JsonObject): TranscriptFileChange[] {
  const path =
    asString(file.file) ??
    asString(file.filePath) ??
    asString(file.relativePath) ??
    asString(file.path);
  if (path === undefined) return [];
  const change: TranscriptFileChange = {
    path,
    kind: changeKind(asString(file.status) ?? asString(file.type)),
  };
  const patch = asString(file.patch) ?? asString(file.diff);
  if (patch !== undefined && patch !== '') change.patch = patch;
  const before = asString(file.before);
  if (before !== undefined) change.oldText = before;
  const after = asString(file.after);
  if (after !== undefined) change.newText = after;
  return [change];
}

/** Files named by `*** Add/Update/Delete File:` headers of an apply_patch. */
function patchTextChanges(text: string): TranscriptFileChange[] {
  const changes: TranscriptFileChange[] = [];
  let current: {change: TranscriptFileChange; lines: string[]} | undefined;
  const close = () => {
    if (current === undefined) return;
    current.change.patch = current.lines.join('\n');
    changes.push(current.change);
    current = undefined;
  };
  for (const line of text.split('\n')) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header !== null) {
      close();
      current = {
        change: {path: header[2]!.trim(), kind: changeKind(header[1])},
        lines: [line],
      };
    } else if (line.startsWith('*** End Patch')) {
      close();
    } else {
      current?.lines.push(line);
    }
  }
  close();
  return changes;
}

function changeKind(value: string | undefined): TranscriptFileChange['kind'] {
  switch (value?.toLowerCase()) {
    case 'add':
    case 'added':
    case 'create':
    case 'created':
      return 'add';
    case 'update':
    case 'updated':
    case 'modify':
    case 'modified':
    case 'change':
    case 'changed':
    case 'move':
    case 'moved':
      return 'update';
    case 'delete':
    case 'deleted':
    case 'remove':
    case 'removed':
      return 'delete';
    default:
      return 'unknown';
  }
}

function filePath(args: JsonObject): string | undefined {
  return asString(args.filePath) ?? asString(args.path);
}

function hasPathInput(input: unknown): boolean {
  return isRecord(input) && filePath(input) !== undefined;
}

/** The child session a `task` call ran, when its metadata names it. */
function taskSession(state: JsonObject): string | undefined {
  for (const meta of [toolMetadata(state), state.metadata]) {
    if (!isRecord(meta)) continue;
    const id = asString(meta.sessionId) ?? asString(meta.sessionID);
    if (id !== undefined) return id;
  }
  return undefined;
}

function todoItems(input: unknown): TodoListEvent['items'] {
  const todos = isRecord(input) ? input.todos : undefined;
  return asArray(todos)
    .filter(isRecord)
    .map((todo) => ({
      text: asString(todo.content) ?? asString(todo.text) ?? '',
      status:
        todo.status === 'in_progress' ||
        todo.status === 'completed' ||
        todo.status === 'cancelled'
          ? todo.status
          : 'pending',
    }));
}

function addUsage(
  usage: TranscriptUsage | undefined,
  part: JsonObject,
): TranscriptUsage | undefined {
  const tokens = isRecord(part.tokens) ? part.tokens : {};
  const cache = isRecord(tokens.cache) ? tokens.cache : {};
  const values: [keyof TranscriptUsage, unknown][] = [
    ['inputTokens', tokens.input],
    ['outputTokens', tokens.output],
    ['reasoningTokens', tokens.reasoning],
    ['cachedInputTokens', cache.read],
    ['cacheWriteTokens', cache.write],
    ['costUsd', part.cost],
  ];
  let result = usage;
  for (const [key, value] of values) {
    const number = asNumber(value);
    if (number === undefined) continue;
    result ??= {};
    result[key] = (result[key] ?? 0) + number;
  }
  return result;
}

function partKey(part: JsonObject, line: number): string {
  const partId = asString(part.partID);
  if (partId !== undefined) return partId;
  const id = asString(part.id);
  if (id === undefined) return `line:${line}`;
  const messageId = asString(part.messageID);
  return messageId === undefined ? id : `${messageId}:${id}`;
}

function errorMessage(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() === '' ? undefined : value;
  if (!isRecord(value)) return undefined;
  for (const key of ['message', 'data', 'detail', 'error']) {
    const message = errorMessage(value[key]);
    if (message !== undefined) return message;
  }
  return asString(value.name);
}

function timestamp(ms: number | undefined): {timestamp?: string} {
  if (ms === undefined) return {};
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? {} : {timestamp: date.toISOString()};
}
