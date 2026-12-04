import {
  type NewToolCall,
  type NewTranscriptEvent,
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
  TodoListEvent,
  ToolCallEvent,
  Transcript,
  TranscriptFileChange,
  TranscriptToolKind,
  TranscriptTurn,
  TranscriptUsage,
} from '../types.js';

/**
 * Parse Claude Code headless output (`-p --output-format stream-json
 * --verbose`) into the normalized model.
 *
 * Each `assistant` line holds one content block (text, thinking or tool_use);
 * blocks of one API message share `message.id`. Tool outcomes come back as
 * `tool_result` blocks in `user` lines, with Claude Code's structured view of
 * the result in `tool_use_result`. Subagent lines carry the spawning call's id
 * in `parent_tool_use_id`. Each invocation starts with SessionStart hook lines
 * and a `system`/`init` line and ends with a `result` line. The stream does
 * not echo the top-level prompt.
 */
export function parseClaudeCode(raw: string): Transcript {
  const parser = new ClaudeCodeParser();
  for (const entry of readJsonl(raw)) {
    if (entry.kind === 'text') parser.text(entry.line, entry.text);
    else parser.json(entry.line, entry.value);
  }
  return parser.finish();
}

type Context = {
  line: number;
  timestamp?: string;
  parentCallId?: string;
};

type ToolUpdate = Partial<Omit<ToolCallEvent, 'id' | 'type' | 'line'>>;

/** Tools whose kind `normalizeToolKind` does not know yet. */
const KIND_OVERRIDES: Record<string, TranscriptToolKind> = {
  // Claude Code 2.1 renamed the subagent tool from Task to Agent.
  Agent: 'task',
  NotebookEdit: 'edit_file',
};

class ClaudeCodeParser {
  readonly #builder = new TranscriptBuilder('claude-code');
  /** Tool call start times, for durations. */
  readonly #toolStarts = new Map<string, number>();
  /** TodoWrite calls, shown as todo lists rather than tool calls. */
  readonly #todoCalls = new Set<string>();
  #hasTurn = false;
  #turnClosed = false;
  #initSeen = false;
  #startNext = false;

  text(line: number, text: string): void {
    if (text.startsWith('{')) {
      this.#builder.warn(line, 'Line is not valid JSON (truncated?).');
    }
    this.#add({type: 'raw', line, value: text});
  }

  json(line: number, value: JsonObject): void {
    const context = lineContext(line, value);
    switch (value.type) {
      case 'system':
        return this.#system(context, value);
      case 'assistant':
        return this.#assistant(context, value);
      case 'user':
        return this.#user(context, value);
      case 'result':
        return this.#result(context, value);
      case 'rate_limit_event':
        return this.#rateLimit(context, value);
      // Partial-message deltas and tool progress repeat what the complete
      // `assistant` and `user` lines carry.
      case 'stream_event':
      case 'tool_progress':
        return;
      default:
        this.#add({...context, type: 'raw', value});
    }
  }

  finish(): Transcript {
    return this.#builder.finish();
  }

  /** The current turn, opening one when a new invocation has begun. */
  #turn(line: number, sessionId?: string): TranscriptTurn {
    if (this.#hasTurn && !this.#startNext) return this.#builder.turn;
    this.#hasTurn = true;
    this.#turnClosed = false;
    this.#initSeen = false;
    this.#startNext = false;
    return this.#builder.startTurn(
      sessionId === undefined ? {line} : {line, sessionId},
    );
  }

  #add<E extends NewTranscriptEvent>(event: E): void {
    this.#turn(event.line);
    this.#builder.add(event);
  }

  /**
   * A line that opens an invocation. The turn starts lazily, at the next
   * event, so lines that map to nothing never open an empty turn.
   */
  #beginInvocation(): void {
    if (this.#hasTurn && (this.#turnClosed || this.#initSeen)) {
      this.#startNext = true;
    }
  }

  #system(context: Context, value: JsonObject): void {
    switch (value.subtype) {
      case 'init':
        return this.#init(context, value);
      case 'hook_started':
      case 'hook_progress':
      case 'hook_response':
        if (value.hook_event === 'SessionStart' && this.#turnClosed) {
          this.#beginInvocation();
        }
        if (value.subtype === 'hook_response') {
          this.#hookResponse(context, value);
        }
        return;
      // Thinking token estimates and subagent bookkeeping: the thinking block,
      // the subagent's own lines and its tool_result carry the content.
      case 'thinking_tokens':
      case 'task_started':
      case 'task_progress':
      case 'task_updated':
        return;
      case 'task_notification':
        return this.#taskNotification(context, value);
      case 'status': {
        const status = asString(value.status);
        if (status !== undefined) this.#notice(context, `Status: ${status}`);
        return;
      }
      case 'compact_boundary':
        return this.#compactBoundary(context, value);
      case 'api_retry':
        return this.#apiRetry(context, value);
      case 'code_change_published':
        return this.#codeChange(context, value);
      default:
        this.#add({...context, type: 'raw', value});
    }
  }

  #notice(context: Context, text: string, routine = false): void {
    this.#add({
      ...context,
      type: 'notice',
      text,
      ...(routine ? {routine} : {}),
    });
  }

  #init(context: Context, value: JsonObject): void {
    this.#beginInvocation();
    const sessionId = asString(value.session_id);
    const previous = this.#hasTurn ? this.#builder.turn.sessionId : undefined;
    const turn = this.#turn(context.line, sessionId);
    if (sessionId !== undefined) turn.sessionId = sessionId;
    const model = asString(value.model);
    if (model !== undefined) {
      turn.model = model;
      this.#builder.setModel(model);
    }
    this.#initSeen = true;

    const version = asString(value.claude_code_version);
    const cwd = asString(value.cwd);
    this.#builder.setSession({cwd, harnessVersion: version});
    // Servers that are pending or need auth are the host's, not the run's.
    const servers = asArray(value.mcp_servers)
      .filter(isRecord)
      .filter(
        (server) => server.status === 'connected' || server.status === 'failed',
      )
      .map(
        (server) =>
          `${asString(server.name) ?? '?'} (${asString(server.status) ?? '?'})`,
      );
    this.#notice(
      context,
      joinParts(
        [
          sessionId !== undefined && sessionId === previous
            ? 'Session resumed'
            : 'Session started',
          model,
          version === undefined ? undefined : `Claude Code ${version}`,
          cwd === undefined ? undefined : `cwd ${cwd}`,
          servers.length === 0 ? undefined : `MCP: ${servers.join(', ')}`,
        ],
        ' · ',
      ),
      true,
    );
  }

  #hookResponse(context: Context, value: JsonObject): void {
    const outcome = asString(value.outcome);
    const exitCode = asNumber(value.exit_code);
    if (outcome === 'success' && (exitCode === undefined || exitCode === 0)) {
      return;
    }
    const name = asString(value.hook_name) ?? asString(value.hook_event) ?? '?';
    const detail = [value.stderr, value.output, value.stdout]
      .map((part) => asString(part)?.trim())
      .find((part) => part !== undefined && part !== '');
    this.#notice(
      context,
      `Hook ${name} ${outcome ?? 'finished'}` +
        (exitCode === undefined ? '' : ` (exit ${exitCode})`) +
        (detail === undefined ? '' : `: ${detail}`),
    );
  }

  #taskNotification(context: Context, value: JsonObject): void {
    const status = asString(value.status);
    if (status === 'completed') return;
    const callId = asString(value.tool_use_id);
    const summary = asString(value.summary);
    this.#add({
      ...context,
      ...(callId === undefined ? {} : {parentCallId: callId}),
      type: 'notice',
      text:
        `Subagent ${status ?? 'finished'}` +
        (summary === undefined || summary === '' ? '' : `: ${summary}`),
    });
  }

  #compactBoundary(context: Context, value: JsonObject): void {
    const metadata = isRecord(value.compact_metadata)
      ? value.compact_metadata
      : {};
    const tokens = asNumber(metadata.pre_tokens);
    const details = joinParts(
      [
        asString(metadata.trigger),
        tokens === undefined ? undefined : `${tokens} tokens before`,
      ],
      ', ',
    );
    this.#notice(
      context,
      `Conversation compacted${details === '' ? '' : ` (${details})`}`,
    );
  }

  #apiRetry(context: Context, value: JsonObject): void {
    const attempt = asNumber(value.attempt);
    const max = asNumber(value.max_retries);
    const reason =
      asString(value.error) ?? asNumber(value.error_status)?.toString();
    this.#notice(
      context,
      joinParts(
        [
          'API retry',
          attempt === undefined
            ? undefined
            : `${attempt}${max === undefined ? '' : `/${max}`}`,
          reason === undefined ? undefined : `after ${reason}`,
        ],
        ' ',
      ),
    );
  }

  #codeChange(context: Context, value: JsonObject): void {
    const target = joinParts(
      [asString(value.repo), asString(value.identifier)],
      '#',
    );
    const url = asString(value.url);
    this.#notice(
      context,
      `Code change ${asString(value.action) ?? 'published'}` +
        (target === '' ? '' : `: ${target}`) +
        (url === undefined ? '' : ` (${url})`),
    );
  }

  #rateLimit(context: Context, value: JsonObject): void {
    const info = isRecord(value.rate_limit_info) ? value.rate_limit_info : {};
    const status = asString(info.status);
    if (status === 'allowed') return;
    const kind = asString(info.rateLimitType);
    const resetsAt = asNumber(info.resetsAt);
    this.#notice(
      context,
      `Rate limit${kind === undefined ? '' : ` (${kind})`}: ${status ?? 'unknown'}` +
        (resetsAt === undefined ? '' : `, resets ${isoFromSeconds(resetsAt)}`),
      // `allowed_warning`: close to the limit, and the request still ran.
      status?.startsWith('allowed'),
    );
  }

  #assistant(context: Context, value: JsonObject): void {
    const message = isRecord(value.message) ? value.message : {};
    const content = message.content ?? value.content;
    if (typeof content === 'string') {
      if (content !== '') {
        this.#add({...context, type: 'assistant_message', text: content});
      }
    } else if (Array.isArray(content)) {
      for (const part of content) this.#assistantPart(context, part);
    } else {
      this.#add({...context, type: 'raw', value});
      return;
    }
    // API failures arrive as a synthetic assistant message with `error`.
    const error = asString(value.error);
    if (error !== undefined) {
      this.#add({...context, type: 'error', message: error});
    }
  }

  #assistantPart(context: Context, part: unknown): void {
    if (!isRecord(part)) {
      this.#add({...context, type: 'raw', value: part});
      return;
    }
    switch (part.type) {
      case 'text': {
        const text = asString(part.text);
        if (text !== undefined && text !== '') {
          this.#add({...context, type: 'assistant_message', text});
        }
        return;
      }
      case 'thinking': {
        // Claude Code withholds thinking text and keeps only the signature
        // unless thinking display is on.
        const text = asString(part.thinking) ?? '';
        this.#add({
          ...context,
          type: 'thinking',
          text,
          ...(text === '' ? {redacted: true} : {}),
        });
        return;
      }
      case 'redacted_thinking':
        this.#add({...context, type: 'thinking', text: '', redacted: true});
        return;
      case 'tool_use':
      case 'server_tool_use':
      case 'mcp_tool_use':
        this.#toolUse(context, part);
        return;
      default:
        // Server tool results (web search, ...) arrive inside the message.
        if (
          typeof part.type === 'string' &&
          part.type.endsWith('_tool_result') &&
          typeof part.tool_use_id === 'string' &&
          this.#builder.findTool(part.tool_use_id) !== undefined
        ) {
          this.#toolResult(context, part, undefined);
          return;
        }
        this.#add({...context, type: 'raw', value: part});
    }
  }

  #toolUse(context: Context, part: JsonObject): void {
    const name = asString(part.name) ?? 'unknown';
    const callId = asString(part.id);
    const input = part.input;

    if (name === 'TodoWrite') {
      const items = todoItems(input);
      if (items !== undefined) {
        if (callId !== undefined) this.#todoCalls.add(callId);
        this.#add({...context, type: 'todo_list', items});
        return;
      }
    }

    const call: NewToolCall = {
      ...context,
      name,
      input,
      status: 'pending',
      ...(callId === undefined ? {} : {callId}),
    };
    const kind = Object.hasOwn(KIND_OVERRIDES, name)
      ? KIND_OVERRIDES[name]
      : undefined;
    if (kind !== undefined) call.kind = kind;
    const fileChanges = fileChangesFromInput(name, input);
    if (fileChanges !== undefined) call.fileChanges = fileChanges;

    this.#turn(context.line);
    this.#builder.startTool(call);
    const started = timeOf(context.timestamp);
    if (callId !== undefined && started !== undefined) {
      this.#toolStarts.set(callId, started);
    }
  }

  #user(context: Context, value: JsonObject): void {
    const message = isRecord(value.message) ? value.message : {};
    const content = message.content ?? value.content;
    if (typeof content === 'string') {
      this.#add({...context, type: 'user_message', text: content});
      return;
    }
    if (!Array.isArray(content)) {
      this.#add({...context, type: 'raw', value});
      return;
    }
    const results = content.filter(
      (part) => isRecord(part) && part.type === 'tool_result',
    );
    // Claude Code writes one result per line; only then is its structured
    // view of the result unambiguous.
    const structured = results.length === 1 ? value.tool_use_result : undefined;
    for (const part of content) {
      if (isRecord(part) && part.type === 'tool_result') {
        this.#toolResult(context, part, structured);
      } else if (
        isRecord(part) &&
        part.type === 'text' &&
        typeof part.text === 'string'
      ) {
        // A subagent's prompt, or a prompt replayed by the CLI.
        this.#add({...context, type: 'user_message', text: part.text});
      } else {
        this.#add({...context, type: 'raw', value: part});
      }
    }
  }

  #toolResult(context: Context, part: JsonObject, structured: unknown): void {
    const callId = asString(part.tool_use_id);
    const isError = part.is_error === true;
    const text = contentText(part.content);

    if (callId !== undefined && this.#todoCalls.has(callId)) {
      if (isError) {
        this.#add({
          ...context,
          type: 'error',
          message: text ?? 'TodoWrite failed',
        });
      }
      return;
    }

    const event =
      callId === undefined ? undefined : this.#builder.findTool(callId);
    if (callId === undefined || event === undefined) {
      this.#builder.warn(
        context.line,
        `Tool result for unknown call ${callId ?? '(no id)'}.`,
      );
      this.#add({...context, type: 'raw', value: part});
      return;
    }

    const update: ToolUpdate = {status: isError ? 'failure' : 'success'};
    const exit =
      isError && event.kind === 'shell' && text !== undefined
        ? /^Exit code (\d+)/.exec(text)
        : null;
    if (exit?.[1] !== undefined && text !== undefined) {
      // A failed command: the text is its output, prefixed with the code.
      update.exitCode = Number(exit[1]);
      update.output = text;
    } else if (isError) {
      if (text !== undefined) update.error = text;
    } else {
      if (text !== undefined) update.output = text;
      if (
        event.kind === 'shell' &&
        isRecord(structured) &&
        structured.interrupted === false &&
        structured.backgroundTaskId === undefined
      ) {
        // Claude Code reports every non-zero exit as an error result.
        update.exitCode = 0;
      }
    }

    const fileChanges = enrichFileChanges(event, structured);
    if (fileChanges !== undefined) update.fileChanges = fileChanges;

    const started = this.#toolStarts.get(callId);
    const finished = timeOf(context.timestamp);
    if (
      started !== undefined &&
      finished !== undefined &&
      finished >= started
    ) {
      update.durationMs = finished - started;
    }
    this.#builder.completeTool(callId, update);
  }

  #result(context: Context, value: JsonObject): void {
    const turn = this.#turn(context.line, asString(value.session_id));
    const isError =
      value.is_error === true ||
      (typeof value.subtype === 'string' && value.subtype.startsWith('error'));
    turn.status = isError ? 'error' : 'success';
    const durationMs = asNumber(value.duration_ms);
    if (durationMs !== undefined) turn.durationMs = durationMs;
    const usage = resultUsage(value);
    if (usage !== undefined) turn.usage = usage;
    if (isError) {
      const result = asString(value.result);
      const errors = asArray(value.errors)
        .map((error) => asString(error))
        .filter((error) => error !== undefined);
      const message =
        result !== undefined && result !== ''
          ? result
          : errors.length > 0
            ? errors.join('\n')
            : (asString(value.subtype) ?? 'Claude Code run failed');
      turn.error = message;
      this.#add({...context, type: 'error', message});
    }
    this.#turnClosed = true;
  }
}

function lineContext(line: number, value: JsonObject): Context {
  const context: Context = {line};
  const timestamp = asString(value.timestamp) ?? asString(value.written_at);
  if (timestamp !== undefined) context.timestamp = timestamp;
  const parent = asString(value.parent_tool_use_id);
  if (parent !== undefined) context.parentCallId = parent;
  return context;
}

function joinParts(parts: (string | undefined)[], separator: string): string {
  return parts.filter((part) => part !== undefined).join(separator);
}

function timeOf(timestamp: string | undefined): number | undefined {
  if (timestamp === undefined) return undefined;
  const time = Date.parse(timestamp);
  return Number.isNaN(time) ? undefined : time;
}

function isoFromSeconds(seconds: number): string {
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? String(seconds) : date.toISOString();
}

/** Text of a `tool_result` block's content, as Claude Code returned it. */
function contentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (content === undefined || content === null) return undefined;
  if (!Array.isArray(content)) return JSON.stringify(content);
  return content
    .map((part) => {
      if (!isRecord(part)) return JSON.stringify(part);
      if (part.type === 'text' && typeof part.text === 'string') {
        return part.text;
      }
      // ToolSearch answers with references to the tools it loaded.
      if (
        part.type === 'tool_reference' &&
        typeof part.tool_name === 'string'
      ) {
        return part.tool_name;
      }
      if (part.type === 'image') {
        const source = isRecord(part.source) ? part.source : {};
        const media = asString(source.media_type);
        return media === undefined ? '[image]' : `[image: ${media}]`;
      }
      return JSON.stringify(part);
    })
    .join('\n');
}

const TODO_STATUSES: readonly string[] = [
  'pending',
  'in_progress',
  'completed',
] satisfies TodoListEvent['items'][number]['status'][];

function todoItems(input: unknown): TodoListEvent['items'] | undefined {
  if (!isRecord(input) || !Array.isArray(input.todos)) return undefined;
  return input.todos.filter(isRecord).map((todo) => {
    const status = asString(todo.status);
    return {
      text: asString(todo.content) ?? asString(todo.activeForm) ?? '',
      status:
        status !== undefined && TODO_STATUSES.includes(status)
          ? (status as TodoListEvent['items'][number]['status'])
          : 'pending',
    };
  });
}

/** File changes an edit tool's input describes, before its result. */
function fileChangesFromInput(
  name: string,
  input: unknown,
): TranscriptFileChange[] | undefined {
  if (!isRecord(input)) return undefined;
  const path = asString(input.file_path) ?? asString(input.notebook_path);
  if (path === undefined) return undefined;
  switch (name) {
    case 'Edit':
      return [editChange(path, input)];
    case 'MultiEdit':
      return asArray(input.edits)
        .filter(isRecord)
        .map((edit) => editChange(path, edit));
    case 'Write': {
      // Whether Write created or replaced the file is known from its result.
      const change: TranscriptFileChange = {path, kind: 'unknown'};
      const content = asString(input.content);
      if (content !== undefined) change.newText = content;
      return [change];
    }
    case 'NotebookEdit': {
      const change: TranscriptFileChange = {path, kind: 'update'};
      const source = asString(input.new_source);
      if (source !== undefined) change.newText = source;
      return [change];
    }
    default:
      return undefined;
  }
}

function editChange(path: string, edit: JsonObject): TranscriptFileChange {
  const change: TranscriptFileChange = {path, kind: 'update'};
  const oldText = asString(edit.old_string);
  if (oldText !== undefined) change.oldText = oldText;
  const newText = asString(edit.new_string);
  if (newText !== undefined) change.newText = newText;
  return change;
}

/**
 * Add what Claude Code's structured tool result knows: whether Write created
 * or replaced the file, the content it replaced, and the hunks applied.
 */
function enrichFileChanges(
  event: ToolCallEvent,
  structured: unknown,
): TranscriptFileChange[] | undefined {
  const changes = event.fileChanges;
  if (changes === undefined || !isRecord(structured)) return undefined;
  const patch = patchFromHunks(
    asString(structured.filePath) ?? changes[0]?.path ?? '',
    structured.structuredPatch,
  );
  const type = asString(structured.type);
  const originalFile = asString(structured.originalFile);
  return changes.map((change, index) => {
    const next: TranscriptFileChange = {...change};
    if (event.name === 'Write') {
      if (type === 'create') next.kind = 'add';
      else if (type === 'update') next.kind = 'update';
      if (originalFile !== undefined) next.oldText = originalFile;
    }
    // One patch covers every edit of the call; attach it once.
    if (patch !== undefined && index === 0) next.patch = patch;
    return next;
  });
}

/** Unified diff text from Claude Code's `structuredPatch` hunks. */
function patchFromHunks(path: string, hunks: unknown): string | undefined {
  const parts = asArray(hunks).filter(isRecord);
  if (parts.length === 0) return undefined;
  const lines = [`--- ${path}`, `+++ ${path}`];
  for (const hunk of parts) {
    const oldStart = asNumber(hunk.oldStart) ?? 0;
    const oldLines = asNumber(hunk.oldLines) ?? 0;
    const newStart = asNumber(hunk.newStart) ?? 0;
    const newLines = asNumber(hunk.newLines) ?? 0;
    lines.push(`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`);
    for (const line of asArray(hunk.lines)) {
      if (typeof line === 'string') lines.push(line);
    }
  }
  return lines.join('\n');
}

/**
 * Per-turn usage. `usage` covers this invocation only, but `total_cost_usd`
 * is cumulative across a resumed session, so prefer the per-invocation
 * `model_usage_since_last_result` cost when the stream has it.
 */
function resultUsage(value: JsonObject): TranscriptUsage | undefined {
  const usage: TranscriptUsage = {};
  const raw = isRecord(value.usage) ? value.usage : {};
  const input = asNumber(raw.input_tokens);
  if (input !== undefined) usage.inputTokens = input;
  const output = asNumber(raw.output_tokens);
  if (output !== undefined) usage.outputTokens = output;
  const cacheRead = asNumber(raw.cache_read_input_tokens);
  if (cacheRead !== undefined) usage.cachedInputTokens = cacheRead;
  const cacheWrite = asNumber(raw.cache_creation_input_tokens);
  if (cacheWrite !== undefined) usage.cacheWriteTokens = cacheWrite;
  const details = isRecord(raw.output_tokens_details)
    ? raw.output_tokens_details
    : {};
  const thinking = asNumber(details.thinking_tokens);
  if (thinking !== undefined) usage.reasoningTokens = thinking;
  const cost = sinceLastResultCost(value) ?? asNumber(value.total_cost_usd);
  if (cost !== undefined) usage.costUsd = cost;
  return Object.keys(usage).length === 0 ? undefined : usage;
}

function sinceLastResultCost(value: JsonObject): number | undefined {
  const models = value.model_usage_since_last_result;
  if (!isRecord(models)) return undefined;
  let total: number | undefined;
  for (const model of Object.values(models)) {
    const cost = isRecord(model) ? asNumber(model.costUSD) : undefined;
    if (cost !== undefined) total = (total ?? 0) + cost;
  }
  return total;
}
