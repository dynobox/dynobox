import type {
  AssertionResult,
  CliMockCall,
  HttpEvent,
} from '@dynobox/evaluators';
import type {HarnessId, PermissionMode} from '@dynobox/sdk';
import type {IrScenario, McpCallRecord, McpMockFailure} from '@dynobox/sdk/ir';

import type {ConversationTurn} from './conversation.js';
import type {
  Harness,
  HarnessResult,
  HarnessRunOutput,
  ToolEvent,
} from './harnesses/index.js';
import type {SetupResult} from './setup.js';

export type {CliMockCall} from '@dynobox/evaluators';

/** One compiled scenario/harness/iteration unit scheduled by the CLI. */
export type LocalRunnerJob = {
  id: string;
  scenario: IrScenario;
  harness: HarnessId;
  model?: string;
  permissionMode?: PermissionMode;
  iteration: number;
};

/** Progress events emitted while `runJob` advances through setup/harness/assertions. */
export type RunJobProgressEvent =
  | {
      type: 'fixtures.started';
      job: LocalRunnerJob;
      fixturesCount: number;
    }
  | {
      type: 'fixtures.completed';
      job: LocalRunnerJob;
      fixturesResult: SetupResult;
    }
  | {
      type: 'setup.started';
      job: LocalRunnerJob;
      commandCount: number;
    }
  | {
      type: 'setup.completed';
      job: LocalRunnerJob;
      setupResult: SetupResult;
    }
  | {
      type: 'harness.started';
      job: LocalRunnerJob;
      harnessId: string;
    }
  | {
      type: 'harness.completed';
      job: LocalRunnerJob;
      harnessId: string;
      success: boolean;
      toolCount: number;
      exitCode?: number;
      durationMs?: number;
    }
  | {
      /** A turn of a multi-turn job started with this user message. */
      type: 'harness.turn';
      job: LocalRunnerJob;
      harnessId: string;
      turn: number;
      prompt: string;
    }
  | {
      type: 'harness.tool';
      job: LocalRunnerJob;
      harnessId: string;
      toolEvent: ToolEvent;
      toolCount: number;
    }
  | {
      type: 'assertions.started';
      job: LocalRunnerJob;
      assertionCount: number;
    }
  | {
      type: 'assertions.completed';
      job: LocalRunnerJob;
      assertionResults: AssertionResult[];
      verificationFailed: boolean;
    };

/** Runtime options for local execution of one job. */
export type RunJobOptions = {
  harnesses?: readonly Harness[];
  scratchRoot?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (event: RunJobProgressEvent) => void;
};

export type LocalRunnerStatus =
  | 'passed'
  | 'setup_failed'
  | 'harness_failed'
  | 'assertion_failed';

/** Artifact produced by local execution and surfaced in debug output. */
export type LocalArtifact = {
  kind: 'work_dir';
  path: string;
};

/** Timing breakdown for setup, harness execution, and assertions. */
export type LocalRunnerTiming = {
  setupMs: number;
  harnessMs: number;
  assertionsMs: number;
  totalMs: number;
};

export type LocalRunnerWarning = {
  kind: 'permission_denied';
  message: string;
  tool?: {
    kind: string;
    rawName: string;
    command?: string;
  };
};

export type LocalMcpSummary = {
  ready: boolean;
  finalized: boolean;
  failures: readonly (
    | McpMockFailure
    | 'configuration_failed'
    | 'unsupported_version'
    | 'execution_failed'
    | 'timed_out'
  )[];
  calls: readonly Omit<McpCallRecord, 'input'>[];
};

/** One harness invocation: the prompt sent and the raw output it produced. */
export type TurnTranscript = {
  prompt: string;
  transcript: string;
};

/** Structured result returned by `runJob` for rendering and summaries. */
export type LocalRunnerResult = {
  jobId: string;
  scenarioId: string;
  harness: HarnessId;
  model?: string;
  harnessVersion: string | null;
  permissionMode?: PermissionMode;
  iteration: number;
  status: LocalRunnerStatus;
  passed: boolean;
  /** Whether the job failed because its timeout elapsed. */
  timedOut?: boolean;
  workDir: string;
  setupResult: SetupResult;
  harnessOutput?: HarnessRunOutput;
  harnessResult?: HarnessResult;
  /** Harness requests used by HTTP assertions and reports. */
  httpEvents: readonly HttpEvent[];
  /** Separate local request log when verification uses the scenario's HTTP mocks. */
  verificationHttpEvents?: readonly HttpEvent[];
  /** Completed mock calls captured before post-harness verification. */
  harnessCliMockCallCount: number;
  /** Complete ordered mock call log, including post-harness verification. */
  cliMockCalls: readonly CliMockCall[];
  /** Safe MCP evidence. Arguments/responses and runtime URLs are not retained. */
  mcp?: LocalMcpSummary;
  /**
   * Agent turns that produced a result, present when the scenario declares a
   * `user`. A turn whose harness run throws is not included.
   */
  turns?: ConversationTurn[];
  /**
   * Each harness invocation's prompt and raw output, in order. Uploaded
   * transcripts carry these as turn markers, since most harnesses do not echo
   * the prompt. Assertions and debug logs use `harnessResult` instead.
   */
  transcriptTurns?: TurnTranscript[];
  artifacts: LocalArtifact[];
  assertionResults: AssertionResult[];
  /** Whether post-harness verification produced a lifecycle failure. */
  verificationFailed: boolean;
  diagnostics: string[];
  warnings: LocalRunnerWarning[];
  timing: LocalRunnerTiming;
};
