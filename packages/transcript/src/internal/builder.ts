import {normalizeToolKind} from '../toolKinds.js';
import type {
  ToolCallEvent,
  Transcript,
  TranscriptEvent,
  TranscriptToolKind,
  TranscriptTurn,
} from '../types.js';
import {asString, isRecord} from './jsonl.js';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/** An event as a parser supplies it: the builder assigns `id`. */
export type NewTranscriptEvent = DistributiveOmit<TranscriptEvent, 'id'>;

export type NewToolCall = Omit<ToolCallEvent, 'id' | 'type' | 'kind'> & {
  /** Defaults to `normalizeToolKind(name)`. */
  kind?: TranscriptToolKind;
};

export const turnLines = new WeakMap<TranscriptTurn, number>();

/**
 * Accumulates turns and events for one parse. Parsers call `startTurn` when
 * the stream shows a new invocation (multi-turn transcripts are the turns'
 * outputs joined line by line), `add` for each event, and `startTool` /
 * `completeTool` to pair a tool call with its result.
 */
export class TranscriptBuilder {
  readonly #transcript: Transcript;
  readonly #tools = new Map<string, ToolCallEvent>();
  #turn: TranscriptTurn | undefined;
  #sequence = 0;

  constructor(harness: string) {
    this.#transcript = {harness, turns: [], warnings: []};
  }

  /** Begin a new turn. Later events go to it. */
  startTurn(
    init: {sessionId?: string; model?: string; line?: number} = {},
  ): TranscriptTurn {
    const turn: TranscriptTurn = {
      index: this.#transcript.turns.length,
      events: [],
    };
    if (init.line !== undefined) turnLines.set(turn, init.line);
    if (init.sessionId !== undefined) turn.sessionId = init.sessionId;
    if (init.model !== undefined) {
      turn.model = init.model;
      this.setModel(init.model);
    }
    this.#transcript.turns.push(turn);
    this.#turn = turn;
    this.#sequence = 0;
    // Some harnesses restart call ids per invocation (Codex `item_0`), so a
    // result must never pair with a call from an earlier turn.
    this.#tools.clear();
    return turn;
  }

  /** The current turn, starting the first one if none has begun. */
  get turn(): TranscriptTurn {
    return this.#turn ?? this.startTurn();
  }

  /** Whether the current turn has any events yet. */
  get turnIsEmpty(): boolean {
    return this.#turn === undefined || this.#turn.events.length === 0;
  }

  setModel(model: string): void {
    this.#transcript.model ??= model;
  }

  /** Where the session runs, and on which version. First report wins. */
  setSession(session: {
    cwd?: string | undefined;
    harnessVersion?: string | undefined;
  }): void {
    const {cwd, harnessVersion} = session;
    if (cwd !== undefined) this.#transcript.cwd ??= cwd;
    if (harnessVersion !== undefined)
      this.#transcript.harnessVersion ??= harnessVersion;
  }

  add<E extends NewTranscriptEvent>(event: E): E & {id: string} {
    const turn = this.turn;
    const withId = {...event, id: `${turn.index}:${this.#sequence++}`};
    turn.events.push(withId as TranscriptEvent);
    return withId;
  }

  /**
   * Add a tool call. Fields promoted from `input` (command, path, query, url,
   * mcp) fill in only where the caller did not set them.
   */
  startTool(call: NewToolCall): ToolCallEvent {
    const {kind, ...rest} = call;
    const promoted = promoteToolFields(call.name, call.input);
    const event = this.add({
      ...promoted,
      ...rest,
      type: 'tool_call',
      kind: kind ?? promoted.kind,
    });
    if (call.callId !== undefined) this.#tools.set(call.callId, event);
    return event;
  }

  findTool(callId: string): ToolCallEvent | undefined {
    return this.#tools.get(callId);
  }

  /** Merge a result into an earlier call. Returns undefined if unknown. */
  completeTool(
    callId: string,
    result: Partial<Omit<ToolCallEvent, 'id' | 'type' | 'line'>>,
  ): ToolCallEvent | undefined {
    const event = this.#tools.get(callId);
    if (event === undefined) return undefined;
    Object.assign(event, result);
    return event;
  }

  /** Keep a JSON line no rule understood. */
  raw(line: number, value: unknown): void {
    this.add({type: 'raw', line, value});
  }

  warn(line: number, message: string): void {
    this.#transcript.warnings.push({line, message});
  }

  finish(): Transcript {
    return this.#transcript;
  }
}

type PromotedToolFields = Pick<
  ToolCallEvent,
  'kind' | 'command' | 'path' | 'query' | 'url' | 'mcp'
>;

const PATH_KEYS = [
  'file_path',
  'filePath',
  'path',
  'absolute_path',
  'absolutePath',
  'target_file',
  'TargetFile',
  'AbsolutePath',
  'Path',
  'notebook_path',
  'DirectoryPath',
  'SearchPath',
  'SearchDirectory',
];
const QUERY_KEYS = [
  'pattern',
  'Pattern',
  'query',
  'Query',
  'regex',
  'glob',
  'q',
];
const URL_KEYS = ['url', 'Url', 'URL', 'uri'];
const COMMAND_KEYS = ['command', 'cmd', 'CommandLine', 'commandLine'];

/** Best-effort promotion of common input keys. Parsers may override. */
export function promoteToolFields(
  name: string,
  input: unknown,
): PromotedToolFields {
  const kind = normalizeToolKind(name);
  const fields: PromotedToolFields = {kind};
  const mcp = parseMcpName(name);
  if (mcp !== undefined) fields.mcp = mcp;
  if (!isRecord(input)) return fields;

  const command = pickCommand(input);
  if (command !== undefined) fields.command = command;
  const path = pickString(input, PATH_KEYS);
  if (path !== undefined) fields.path = path;
  const query = pickString(input, QUERY_KEYS);
  if (query !== undefined) fields.query = query;
  const url = pickString(input, URL_KEYS);
  if (url !== undefined) fields.url = url;
  return fields;
}

/** `mcp__server__tool` (Claude Code style). Other styles: parser-specific. */
export function parseMcpName(
  name: string,
): {server: string; tool: string} | undefined {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return {server: match[1], tool: match[2]};
}

function pickString(
  input: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = asString(input[key]);
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

function pickCommand(input: Record<string, unknown>): string | undefined {
  for (const key of COMMAND_KEYS) {
    const value = input[key];
    if (typeof value === 'string' && value !== '') return value;
    if (Array.isArray(value) && value.every((part) => typeof part === 'string'))
      return value.join(' ');
  }
  return undefined;
}
