import type {
  HarnessId,
  PermissionMode,
  ToolEvent as SdkToolEvent,
} from '@dynobox/sdk';

export type {ShellToolEvent, ToolEvent, ToolKind} from '@dynobox/sdk';

/** Configuration and environment passed to a harness invocation. */
export type HarnessInput = {
  /** The scenario prompt to send to the agent. */
  prompt: string;
  /** Working directory for the harness process. */
  workDir: string;
  /** Environment variables (proxy settings, API keys, etc.). */
  env: Record<string, string>;
  /** Whether the harness must preserve Dynobox CLI mock interception. */
  cliMocksEnabled?: boolean;
  /** Optional invocation timeout in milliseconds. */
  timeoutMs?: number;
  /** Cancel an active invocation and await its cleanup. */
  signal?: AbortSignal;
  /** Grants for the mock tools declared by this job. */
  allowedMcpTools?: readonly {server: string; tool: string}[];
  /** Optional harness-specific model name or alias. */
  model?: string;
  /** Optional permission/sandbox mode for the harness invocation. */
  permissionMode?: PermissionMode;
  /** Optional live callback for tool events observed while the harness runs. */
  onToolEvent?: (event: SdkToolEvent) => void;
  /**
   * Multi-turn runs: keep the session resumable and, when `resumeId` is set,
   * continue that session with `prompt` as the next user message.
   */
  session?: {resumeId?: string};
};

/** Raw output from a harness invocation, before any extraction. */
export type HarnessRunOutput = {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** Whether the harness process exceeded its invocation timeout. */
  timedOut?: boolean;
  /** Harness-specific invocation metadata used during result extraction. */
  metadata?: Record<string, unknown>;
};

/** Structured result after extracting transcript and final message. */
export type HarnessResult = {
  exitCode: number;
  durationMs: number;
  /** Full agent transcript (stdout or PTY capture). */
  transcript: string;
  /** The final assistant message, if extractable. */
  finalMessage: string | undefined;
  /** Canonicalized harness tool events observed during the run. */
  toolEvents: SdkToolEvent[];
  /** Structured harness error text when the process output exposes one. */
  errorMessage?: string;
  /** Native session ID to pass back as `session.resumeId` for the next turn. */
  sessionId?: string;
};

/** Loopback mock server URLs and declared tool names for one invocation. */
export type McpServerConnections = Readonly<
  Record<
    string,
    {
      url: string;
      tools: readonly string[];
      /** Observe actual fixture discovery before admitting a task, when supported. */
      isDiscovered?: () => boolean;
    }
  >
>;

/** Result of one MCP adapter invocation. */
export type McpHarnessRun = {
  output: HarnessRunOutput;
  harnessReady: boolean;
  /** Version reported by the harness under the MCP launch configuration. */
  version: string | null;
  /** Tool events under logical mock names, replacing extracted events. */
  toolEvents?: SdkToolEvent[];
};

export type PreparedMcpHarness = {
  run(
    input: HarnessInput,
    servers: McpServerConnections,
  ): Promise<McpHarnessRun>;
};

/**
 * A harness drives an agent CLI (Claude Code, Codex, etc.).
 *
 * Invocation (`run`) is separated from result extraction
 * (`extractResult`) so the orchestrator can store raw output as a debug
 * artifact before parsing, and each adapter can implement its own
 * extraction logic.
 */
export interface Harness {
  readonly id: HarnessId;
  /** Executable lookup used by built-in harnesses, for PATH collision checks. */
  readonly executable?: string;

  /** Best-effort installed executable version for run provenance. */
  version?(): Promise<string | null>;

  /**
   * Resolve executable on the original PATH, before CLI mocks are installed.
   * `signal` aborts when the job stops waiting for preparation.
   */
  prepareMcp?(
    input: Pick<HarnessInput, 'workDir' | 'env' | 'signal'>,
  ): Promise<PreparedMcpHarness>;

  /**
   * Launch the agent and return raw output. The same adapter instance may run
   * concurrent model or permission-mode configurations.
   */
  run(input: HarnessInput): Promise<HarnessRunOutput>;

  /** Parse raw invocation output into a structured result. */
  extractResult(raw: HarnessRunOutput): HarnessResult;
}
