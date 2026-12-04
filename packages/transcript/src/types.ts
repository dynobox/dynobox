/**
 * Normalized transcript model shared by every harness parser and renderer.
 *
 * Parsers turn a harness's raw headless output (the JSONL Dynobox stores as a
 * job's `raw_transcript`) into this shape. Renderers only read this shape, so
 * a harness's stream format never leaks past its parser.
 */

/** Harnesses with a dedicated parser. Mirrors `HARNESS_IDS` in `@dynobox/sdk`. */
export const TRANSCRIPT_HARNESS_IDS = [
  'claude-code',
  'codex',
  'opencode',
  'pi',
  'cursor',
  'antigravity',
] as const;

export type TranscriptHarnessId = (typeof TRANSCRIPT_HARNESS_IDS)[number];

/** Canonical tool kinds. Mirrors `TOOL_KINDS` in `@dynobox/sdk`. */
export const TRANSCRIPT_TOOL_KINDS = [
  'shell',
  'read_file',
  'write_file',
  'edit_file',
  'search_files',
  'web_fetch',
  'web_search',
  'mcp',
  'task',
  'skill',
  'unknown',
] as const;

export type TranscriptToolKind = (typeof TRANSCRIPT_TOOL_KINDS)[number];

export type Transcript = {
  /** Harness the raw transcript came from, or the id that was passed in. */
  harness: string;
  /** Model reported by the stream, when it reports one. */
  model?: string;
  /** Directory the session started in, when the stream reports it. */
  cwd?: string;
  /** Version of the harness CLI, when the stream reports it. */
  harnessVersion?: string;
  /** One entry per agent invocation. Multi-turn runs resume the session. */
  turns: TranscriptTurn[];
  /** Problems met while parsing. Parsing never throws. */
  warnings: TranscriptWarning[];
};

export type TranscriptTurn = {
  /** 0-based position in `Transcript.turns`. */
  index: number;
  /** Native session / thread id reported by the harness for this turn. */
  sessionId?: string;
  /** Model reported for this turn, when it differs per turn. */
  model?: string;
  events: TranscriptEvent[];
  /** Outcome the harness reported at the end of the turn, if it reports one. */
  status?: 'success' | 'error';
  /** Error text for a failed turn. */
  error?: string;
  durationMs?: number;
  usage?: TranscriptUsage;
};

/**
 * Usage for one turn. Parsers convert running totals (Codex thread usage,
 * Claude Code `total_cost_usd`, Antigravity resumed results) to per-turn
 * values, so summing turns never double counts.
 */
export type TranscriptUsage = {
  /** Input tokens not served from cache. Cache reads are `cachedInputTokens`. */
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
};

export type TranscriptWarning = {
  /** 1-based line in the raw transcript. */
  line: number;
  message: string;
};

/** Fields every event carries. */
export type TranscriptEventBase = {
  /** Stable id within one parse: `<turnIndex>:<sequence>`. */
  id: string;
  /** 1-based line in the raw transcript where the event starts. */
  line: number;
  /** ISO timestamp, when the stream provides one. */
  timestamp?: string;
  /**
   * Tool call id of the subagent / task call this event ran under, for
   * harnesses that stream nested agent work (e.g. Claude Code's
   * `parent_tool_use_id`). Renderers nest such events under that call.
   */
  parentCallId?: string;
};

export type UserMessageEvent = TranscriptEventBase & {
  type: 'user_message';
  text: string;
};

export type AssistantMessageEvent = TranscriptEventBase & {
  type: 'assistant_message';
  /** Markdown as the model wrote it. Renderers must sanitize. */
  text: string;
};

export type ThinkingEvent = TranscriptEventBase & {
  type: 'thinking';
  /** Empty when the harness only reports that reasoning happened. */
  text: string;
  /** The harness withheld or encrypted the reasoning content. */
  redacted?: boolean;
};

export type ToolCallStatus = 'pending' | 'success' | 'failure';

export type TranscriptFileChange = {
  path: string;
  kind: 'add' | 'update' | 'delete' | 'unknown';
  /** Text replaced by an edit, when the stream carries it. */
  oldText?: string;
  /** Text written by an edit or a new file, when the stream carries it. */
  newText?: string;
  /** Unified diff / patch text, when the stream carries one. */
  patch?: string;
};

export type ToolCallEvent = TranscriptEventBase & {
  type: 'tool_call';
  /** Harness tool call id used to pair the call with its result. */
  callId?: string;
  /** Tool name exactly as the harness reported it. */
  name: string;
  kind: TranscriptToolKind;
  /** Tool input exactly as the harness reported it. */
  input: unknown;
  status: ToolCallStatus;
  /** Tool result text (stdout, file contents, MCP response text, ...). */
  output?: string;
  /** Error text when the call failed and the error is separate from output. */
  error?: string;
  /** Shell command, promoted for `kind: 'shell'`. */
  command?: string;
  exitCode?: number;
  /** Primary file path, promoted for file tools. */
  path?: string;
  /** Search pattern / query, promoted for search and web tools. */
  query?: string;
  /** URL, promoted for `web_fetch`. */
  url?: string;
  /** MCP server and tool, promoted for `kind: 'mcp'`. */
  mcp?: {server: string; tool: string};
  /** Files the call created or changed, with content when the stream has it. */
  fileChanges?: TranscriptFileChange[];
  durationMs?: number;
};

export type TodoListEvent = TranscriptEventBase & {
  type: 'todo_list';
  items: {
    text: string;
    status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
  }[];
};

export type ErrorEvent = TranscriptEventBase & {
  type: 'error';
  message: string;
};

/** Informational line: session start, compaction, retries, rate limits. */
export type NoticeEvent = TranscriptEventBase & {
  type: 'notice';
  text: string;
  /** Status the harness's own UI does not print, such as a session start. */
  routine?: true;
};

/** A line no parser rule understood. Renderers show it as raw JSON/text. */
export type RawEvent = TranscriptEventBase & {
  type: 'raw';
  value: unknown;
};

export type TranscriptEvent =
  | UserMessageEvent
  | AssistantMessageEvent
  | ThinkingEvent
  | ToolCallEvent
  | TodoListEvent
  | ErrorEvent
  | NoticeEvent
  | RawEvent;

export type TranscriptEventType = TranscriptEvent['type'];

/** Signature every harness parser implements. Must never throw. */
export type TranscriptParser = (raw: string) => Transcript;
