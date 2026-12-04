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
import type {
  AssistantMessageEvent,
  ThinkingEvent,
  TodoListEvent,
  ToolCallEvent,
  ToolCallStatus,
  Transcript,
  TranscriptFileChange,
  TranscriptUsage,
} from '../types.js';

/**
 * Parse `codex exec --json` output into the normalized model.
 *
 * Line types: `thread.started` (starts a turn), `turn.started`,
 * `turn.completed` (usage), `turn.failed`, top-level `error`, and
 * `item.started` / `item.updated` / `item.completed` whose `item.type` is
 * `agent_message`, `reasoning`, `command_execution`, `mcp_tool_call`,
 * `web_search`, `file_change`, `todo_list` or `error` (a warning). Every item
 * line carries the item's full state, so a later line for the same item id
 * updates the earlier event instead of adding one.
 */
export function parseCodex(raw: string): Transcript {
  const parser = new CodexParser();
  for (const entry of readJsonl(raw)) parser.line(entry);
  return parser.finish();
}

/** Suffix runner-local gives Codex MCP mock servers (`<name>_dynobox`). */
const MOCK_SERVER_SUFFIX = '_dynobox';

type ItemPhase = 'started' | 'updated' | 'completed';

type TrackedItem =
  | {kind: 'text'; event: AssistantMessageEvent | ThinkingEvent}
  | {kind: 'tool'; event: ToolCallEvent}
  | {kind: 'todo'; event: TodoListEvent; signature: string};

type ToolFields = Omit<NewToolCall, 'line'>;

class CodexParser {
  readonly #builder = new TranscriptBuilder('codex');
  /** Item ids restart at `item_0` in every invocation, so track per turn. */
  #items = new Map<string, TrackedItem>();
  #turnStarted = false;
  #turnDone = false;
  #lastError: string | undefined;
  /** Codex reports usage summed over the whole thread, resumes included. */
  readonly #threadUsage = new Map<string, TranscriptUsage>();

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
    switch (value.type) {
      case 'thread.started':
        this.#startTurn(line, asString(value.thread_id));
        return;
      case 'turn.started':
        // `codex exec` runs one turn per `thread.started`. Another turn
        // without a new `thread.started` still gets its own turn.
        if (this.#turnStarted || this.#turnDone) {
          this.#startTurn(line, this.#builder.turn.sessionId);
        }
        this.#turnStarted = true;
        return;
      case 'turn.completed':
        this.#completeTurn(value);
        return;
      case 'turn.failed':
        this.#failTurn(line, value);
        return;
      case 'error': {
        const message = asString(value.message);
        if (message === undefined) break;
        this.#builder.add({type: 'error', line, message});
        this.#lastError = message;
        return;
      }
      case 'item.started':
      case 'item.updated':
      case 'item.completed': {
        if (!isRecord(value.item)) break;
        const phase = value.type.slice('item.'.length) as ItemPhase;
        if (this.#item(line, phase, value.item)) return;
        break;
      }
    }
    this.#builder.raw(line, value);
  }

  finish(): Transcript {
    return this.#builder.finish();
  }

  #startTurn(line: number, sessionId: string | undefined): void {
    this.#builder.startTurn(
      sessionId === undefined ? {line} : {line, sessionId},
    );
    this.#items = new Map();
    this.#turnStarted = false;
    this.#turnDone = false;
    this.#lastError = undefined;
  }

  #completeTurn(value: JsonObject): void {
    const turn = this.#builder.turn;
    this.#turnDone = true;
    turn.status ??= 'success';
    if (!isRecord(value.usage)) return;
    const total = codexUsage(value.usage);
    const sessionId = turn.sessionId;
    const previous =
      sessionId === undefined ? undefined : this.#threadUsage.get(sessionId);
    turn.usage =
      previous === undefined ? total : (usageDelta(total, previous) ?? total);
    if (sessionId !== undefined) this.#threadUsage.set(sessionId, total);
  }

  #failTurn(line: number, value: JsonObject): void {
    const turn = this.#builder.turn;
    this.#turnDone = true;
    turn.status = 'error';
    const message = isRecord(value.error)
      ? asString(value.error.message)
      : undefined;
    if (message === undefined) {
      turn.error ??= 'Turn failed.';
      return;
    }
    turn.error = apiErrorMessage(message);
    // Codex usually sends the same text as a top-level `error` first.
    if (message !== this.#lastError) {
      this.#builder.add({type: 'error', line, message});
    }
  }

  /** Returns false for an item type with no rule. */
  #item(line: number, phase: ItemPhase, item: JsonObject): boolean {
    const id = asString(item.id);
    const tracked = id === undefined ? undefined : this.#items.get(id);
    const track = (entry: TrackedItem) => {
      if (id !== undefined) this.#items.set(id, entry);
    };

    switch (item.type) {
      case 'agent_message':
      case 'reasoning': {
        const text = asString(item.text) ?? '';
        if (tracked?.kind === 'text') {
          tracked.event.text = text;
          return true;
        }
        const event = this.#builder.add(
          item.type === 'agent_message'
            ? {type: 'assistant_message', line, text}
            : {type: 'thinking', line, text},
        );
        track({kind: 'text', event});
        return true;
      }
      case 'command_execution':
      case 'mcp_tool_call':
      case 'web_search':
      case 'file_change': {
        const fields = toolFields(item, phase);
        if (id !== undefined) fields.callId = id;
        if (tracked?.kind === 'tool') {
          Object.assign(tracked.event, fields);
          return true;
        }
        const event = this.#builder.startTool({...fields, line});
        track({kind: 'tool', event});
        return true;
      }
      case 'todo_list': {
        const items = todoItems(item.items);
        const signature = JSON.stringify(items);
        // Each plan update is a new snapshot. The `item.completed` that
        // repeats the last plan at the end of the turn is not.
        if (tracked?.kind === 'todo' && tracked.signature === signature) {
          return true;
        }
        const event = this.#builder.add({type: 'todo_list', line, items});
        track({kind: 'todo', event, signature});
        return true;
      }
      case 'error': {
        // Codex streams warnings (e.g. missing model metadata) as error items.
        const text = asString(item.message);
        if (text === undefined) return false;
        this.#builder.add({type: 'notice', line, text});
        return true;
      }
      default:
        return false;
    }
  }
}

function toolFields(item: JsonObject, phase: ItemPhase): ToolFields {
  switch (item.type) {
    case 'command_execution':
      return commandFields(item, phase);
    case 'mcp_tool_call':
      return mcpFields(item, phase);
    case 'web_search':
      return webSearchFields(item, phase);
    default:
      return fileChangeFields(item, phase);
  }
}

function commandFields(item: JsonObject, phase: ItemPhase): ToolFields {
  const raw = asString(item.command) ?? '';
  const fields: ToolFields = {
    name: 'command_execution',
    kind: 'shell',
    input: {command: raw},
    status: itemStatus(item, phase),
    command: unwrapShellCommand(raw),
  };
  const output = asString(item.aggregated_output);
  if (output !== undefined && output !== '') fields.output = output;
  const exitCode = asNumber(item.exit_code);
  if (exitCode !== undefined) {
    fields.exitCode = exitCode;
    if (phase !== 'started' && item.status !== 'declined') {
      fields.status = exitCode === 0 ? 'success' : 'failure';
    }
  }
  return fields;
}

function mcpFields(item: JsonObject, phase: ItemPhase): ToolFields {
  const rawServer = asString(item.server) ?? '';
  // Show the server name the dyno configured, not runner-local's alias.
  const server =
    rawServer.endsWith(MOCK_SERVER_SUFFIX) &&
    rawServer.length > MOCK_SERVER_SUFFIX.length
      ? rawServer.slice(0, -MOCK_SERVER_SUFFIX.length)
      : rawServer;
  const tool = asString(item.tool) ?? '';
  const fields: ToolFields = {
    name: `mcp__${server}__${tool}`,
    kind: 'mcp',
    input: item.arguments,
    status: itemStatus(item, phase),
    mcp: {server, tool},
  };
  const result = isRecord(item.result) ? item.result : undefined;
  if (result !== undefined) {
    const output = mcpResultText(result);
    if (output !== undefined) fields.output = output;
    if (result.isError === true || result.is_error === true) {
      fields.status = 'failure';
    }
  }
  const error = isRecord(item.error)
    ? asString(item.error.message)
    : asString(item.error);
  if (error !== undefined && error !== '') {
    fields.error = error;
    if (phase !== 'started') fields.status = 'failure';
  }
  return fields;
}

/**
 * Codex reports searches, page opens and in-page finds as `web_search` items.
 * An `open_page` action is a fetch of `action.url`.
 */
function webSearchFields(item: JsonObject, phase: ItemPhase): ToolFields {
  const action = isRecord(item.action) ? item.action : undefined;
  const openPage = action?.type === 'open_page';
  const input: JsonObject = {};
  for (const [key, value] of Object.entries(item)) {
    if (!['id', 'type', 'status', 'results', 'error'].includes(key)) {
      input[key] = value;
    }
  }
  const fields: ToolFields = {
    name: 'web_search',
    kind: openPage ? 'web_fetch' : 'web_search',
    input,
    status: itemStatus(item, phase),
  };
  const query =
    nonEmpty(asString(action?.query)) ??
    nonEmpty(asString(asArray(action?.queries)[0])) ??
    nonEmpty(asString(action?.pattern)) ??
    nonEmpty(asString(item.query));
  if (query !== undefined) fields.query = query;
  const url = nonEmpty(asString(action?.url));
  if (url !== undefined) fields.url = url;

  const results = Array.isArray(item.results)
    ? item.results.filter(isRecord)
    : undefined;
  const pageText = results?.map(resultText).filter((text) => text !== '');
  if (pageText !== undefined && pageText.length > 0) {
    fields.output = pageText.join('\n\n');
  }
  const error = asString(item.error);
  if (error !== undefined && error !== '') fields.error = error;
  // Codex gives open_page items no status. A failed read has results with
  // only a title (e.g. "Internal Error") and no page text.
  if (
    openPage &&
    item.status === undefined &&
    phase === 'completed' &&
    results !== undefined &&
    pageText?.length === 0
  ) {
    fields.status = 'failure';
    const title = results
      .map((result) => nonEmpty(asString(result.title)))
      .find((value) => value !== undefined);
    if (title !== undefined) fields.error ??= title;
  }
  return fields;
}

/** Codex lists the changed paths and kinds only: no content or diff. */
function fileChangeFields(item: JsonObject, phase: ItemPhase): ToolFields {
  const changes: TranscriptFileChange[] = [];
  for (const change of asArray(item.changes)) {
    if (!isRecord(change)) continue;
    const path = asString(change.path);
    if (path === undefined) continue;
    changes.push({path, kind: changeKind(change.kind)});
  }
  const fields: ToolFields = {
    name: 'file_change',
    kind:
      changes.length > 0 && changes.every((change) => change.kind === 'add')
        ? 'write_file'
        : 'edit_file',
    input: {changes: item.changes},
    status: itemStatus(item, phase),
    fileChanges: changes,
  };
  if (changes[0] !== undefined) fields.path = changes[0].path;
  return fields;
}

function itemStatus(item: JsonObject, phase: ItemPhase): ToolCallStatus {
  switch (item.status) {
    case 'in_progress':
      return 'pending';
    case 'completed':
      return 'success';
    case 'failed':
    case 'declined':
      return 'failure';
    default:
      return phase === 'completed' ? 'success' : 'pending';
  }
}

function changeKind(value: unknown): TranscriptFileChange['kind'] {
  const kind = isRecord(value) ? value.type : value;
  return kind === 'add' || kind === 'update' || kind === 'delete'
    ? kind
    : 'unknown';
}

function todoItems(value: unknown): TodoListEvent['items'] {
  return asArray(value)
    .filter(isRecord)
    .map((item) => ({
      text: asString(item.text) ?? '',
      status:
        item.status === 'in_progress' || item.status === 'completed'
          ? item.status
          : item.completed === true
            ? 'completed'
            : 'pending',
    }));
}

/** An MCP result's content blocks: text as sent, other blocks as JSON. */
function mcpResultText(result: JsonObject): string | undefined {
  const parts = asArray(result.content).map((block) =>
    isRecord(block) && block.type === 'text' && typeof block.text === 'string'
      ? block.text
      : JSON.stringify(block),
  );
  if (parts.length > 0) return parts.join('\n');
  const structured = result.structured_content ?? result.structuredContent;
  return structured === undefined || structured === null
    ? undefined
    : JSON.stringify(structured);
}

function resultText(result: JsonObject): string {
  for (const key of ['snippet', 'text', 'content']) {
    const value = result[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
    const text = asArray(value)
      .map((block) => (isRecord(block) ? (asString(block.text) ?? '') : ''))
      .join('');
    if (text.trim() !== '') return text;
  }
  return '';
}

function codexUsage(usage: JsonObject): TranscriptUsage {
  const result: TranscriptUsage = {};
  const set = (key: keyof TranscriptUsage, value: unknown) => {
    const number = asNumber(value);
    if (number !== undefined) result[key] = number;
  };
  // Codex counts cached tokens inside `input_tokens`; the model counts them
  // apart, as the other harnesses report them.
  const input = asNumber(usage.input_tokens);
  const cached = asNumber(usage.cached_input_tokens);
  set(
    'inputTokens',
    input !== undefined && cached !== undefined && cached <= input
      ? input - cached
      : input,
  );
  set('cachedInputTokens', cached);
  set('cacheWriteTokens', usage.cache_write_input_tokens);
  set('outputTokens', usage.output_tokens);
  set('reasoningTokens', usage.reasoning_output_tokens);
  return result;
}

/**
 * One turn's usage from two running thread totals. Undefined when a total
 * shrank, i.e. the stream did not report running totals after all.
 */
function usageDelta(
  total: TranscriptUsage,
  previous: TranscriptUsage,
): TranscriptUsage | undefined {
  const delta: TranscriptUsage = {};
  for (const key of Object.keys(total) as (keyof TranscriptUsage)[]) {
    const value = total[key] ?? 0;
    const before = previous[key] ?? 0;
    if (value < before) return undefined;
    delta[key] = value - before;
  }
  return delta;
}

/** The inner message of a JSON API error, or the message as is. */
function apiErrorMessage(message: string): string {
  const text = message.trim();
  if (!text.startsWith('{')) return text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed) && isRecord(parsed.error)) {
      const inner = asString(parsed.error.message)?.trim();
      if (inner) return inner;
    }
  } catch {
    // Not JSON after all.
  }
  return text;
}

const SHELL_WRAPPER = /^(?:\S*\/)?(?:bash|zsh|sh)\s+-(?:lc|cl|c)\s+([\s\S]+)$/;

/**
 * Codex runs each command through a shell (`/bin/zsh -lc '…'`), and the
 * interactive CLI shows only the inner script. Return that script when the
 * wrapper's argument is one quoted word, otherwise the command unchanged.
 */
export function unwrapShellCommand(command: string): string {
  const argument = SHELL_WRAPPER.exec(command.trim())?.[1];
  if (argument === undefined) return command;
  return shellWord(argument) ?? command;
}

/** The value of one POSIX shell word, or undefined if `text` is not one. */
function shellWord(text: string): string | undefined {
  let word = '';
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === "'") {
      const end = text.indexOf("'", index + 1);
      if (end < 0) return undefined;
      word += text.slice(index + 1, end);
      index = end + 1;
    } else if (char === '"') {
      index++;
      let closed = false;
      while (index < text.length) {
        const inner = text[index]!;
        if (inner === '"') {
          closed = true;
          index++;
          break;
        }
        const next = text[index + 1];
        if (inner === '\\' && next !== undefined && '"\\$`\n'.includes(next)) {
          if (next !== '\n') word += next;
          index += 2;
          continue;
        }
        word += inner;
        index++;
      }
      if (!closed) return undefined;
    } else if (/[\s;&|<>()$`\\]/.test(char)) {
      // Unquoted whitespace or shell syntax: not a single plain word.
      return undefined;
    } else {
      word += char;
      index++;
    }
  }
  return word;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value;
}
