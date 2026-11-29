/**
 * Option parsing helpers for the `run` subcommand: collecting repeated flags,
 * validating ids against the SDK's allowlist, and translating
 * `ExecuteCliOptions` into the local runner's `RunJobOptions`.
 */

import {
  AntigravityHarness,
  ClaudeCodeHarness,
  CodexHarness,
  CursorHarness,
  OpenCodeHarness,
  PiHarness,
  type RunJobOptions,
} from '@dynobox/runner-local';
import {
  HARNESS_IDS,
  type HarnessId,
  PERMISSION_MODES,
  type PermissionMode,
} from '@dynobox/sdk';
import type {IrScenario} from '@dynobox/sdk/ir';
import {CommanderError} from 'commander';

import {unique} from '../util/unique.js';
import type {ExecuteCliOptions} from './execute.js';
import {configErrorExitCode} from './exitCodes.js';

export type ReporterFormat = 'text' | 'json';

/** Collect repeated/comma-separated option values into a flat list. */
export function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/**
 * Parse a list of raw `--harness` values into validated `HarnessId`s, or
 * `undefined` if no overrides were supplied.
 *
 * Throws `CommanderError(configErrorExitCode)` for unknown ids so the
 * top-level executor can map it to the documented exit code.
 */
export function validateHarnessOverrides(
  values: readonly string[] | undefined,
): HarnessId[] | undefined {
  const harnesses = values?.flatMap((value) =>
    value
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0),
  );
  if (harnesses === undefined || harnesses.length === 0) return undefined;

  const validHarnesses = new Set<string>(HARNESS_IDS);
  const invalid = harnesses.find((harness) => !validHarnesses.has(harness));
  if (invalid !== undefined) {
    throw new CommanderError(
      configErrorExitCode,
      'dynobox.harness',
      `Invalid harness "${invalid}". Expected one of: ${HARNESS_IDS.join(', ')}`,
    );
  }

  return harnesses as HarnessId[];
}

export function validateModelOverrides(
  values: readonly string[] | undefined,
  harnesses: readonly HarnessId[] | undefined,
): string[] | undefined {
  if (values === undefined || values.length === 0) return undefined;

  const models = values.flatMap((value) =>
    value.split(',').map((part) => part.trim()),
  );
  if (models.some((model) => model.length === 0)) {
    throw new CommanderError(
      configErrorExitCode,
      'dynobox.model',
      'Invalid model override. Model values cannot be empty.',
    );
  }
  if (harnesses === undefined || harnesses.length === 0) {
    throw new CommanderError(
      configErrorExitCode,
      'dynobox.model',
      '--model requires --harness.',
    );
  }
  if (models.length !== harnesses.length) {
    throw new CommanderError(
      configErrorExitCode,
      'dynobox.model',
      `Expected one --model value per --harness value; received ${harnesses.length} harnesses and ${models.length} models.`,
    );
  }

  return models;
}

export function validatePermissionModeOverride(
  value: string | undefined,
): PermissionMode | undefined {
  if (value === undefined) return undefined;
  const validModes = new Set<string>(PERMISSION_MODES);
  if (!validModes.has(value)) {
    throw new CommanderError(
      configErrorExitCode,
      'dynobox.permissionMode',
      `Invalid permission mode "${value}". Expected one of: ${PERMISSION_MODES.join(', ')}`,
    );
  }
  return value as PermissionMode;
}

export function validateReporterFormat(
  value: string | undefined,
): ReporterFormat {
  if (value === undefined) return 'text';
  if (value === 'text' || value === 'json') return value;
  throw new CommanderError(
    configErrorExitCode,
    'dynobox.reporter',
    `Invalid reporter "${value}". Expected one of: text, json`,
  );
}

export function validateIterations(value: string | undefined): number {
  if (value === undefined) return 1;
  const iterations = Number(value);
  if (!Number.isInteger(iterations) || iterations < 1) {
    throw new CommanderError(
      configErrorExitCode,
      'dynobox.iterations',
      `Invalid iterations "${value}". Expected a positive integer.`,
    );
  }
  return iterations;
}

export function validateScenarioFilters(
  values: readonly string[] | undefined,
): string[] | undefined {
  const patterns = values?.flatMap((value) =>
    value
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0),
  );
  if (patterns === undefined || patterns.length === 0) return undefined;
  return unique(patterns);
}

export const DEFAULT_FIRST_TURN_TIMEOUT_MS = 180_000;
export const DEFAULT_EXTRA_TURN_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

const DURATION_UNITS_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
};

/**
 * Parse a `--timeout` flag value into milliseconds, `null` to disable job
 * timeouts (`none` or `0`), or `undefined` when omitted.
 */
export function validateTimeout(
  value: string | undefined,
): number | null | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  const normalized = trimmed.toLowerCase();
  if (normalized === 'none' || normalized === '0') return null;

  const partPattern = /(\d+)(ms|s|m|h)/g;
  let totalMs = 0;
  let matchedLength = 0;
  for (const match of normalized.matchAll(partPattern)) {
    if (match.index !== matchedLength) break;
    const amount = Number(match[1]);
    const unitMs = DURATION_UNITS_MS[match[2]!]!;
    totalMs += amount * unitMs;
    matchedLength += match[0].length;
  }

  if (
    trimmed.length === 0 ||
    matchedLength !== normalized.length ||
    !Number.isFinite(totalMs) ||
    totalMs <= 0
  ) {
    throw new CommanderError(
      configErrorExitCode,
      'dynobox.timeout',
      `Invalid timeout "${value}". Expected a positive duration with units such as 90s, 5m, 1m30s, 500ms, or "none".`,
    );
  }

  if (totalMs > MAX_TIMEOUT_MS) {
    throw new CommanderError(
      configErrorExitCode,
      'dynobox.timeout',
      `Invalid timeout "${value}". Timeout must be at most ${MAX_TIMEOUT_MS}ms.`,
    );
  }

  return totalMs;
}

/**
 * Default per-job timeout: 3 minutes for the first turn plus 2 minutes for
 * each additional turn in a multi-turn scenario.
 */
export function defaultJobTimeoutMs(
  scenario: Pick<IrScenario, 'user'>,
): number {
  const turns = scenarioTurnCount(scenario.user);
  return Math.min(
    MAX_TIMEOUT_MS,
    DEFAULT_FIRST_TURN_TIMEOUT_MS + (turns - 1) * DEFAULT_EXTRA_TURN_TIMEOUT_MS,
  );
}

function scenarioTurnCount(user: IrScenario['user']): number {
  if (user === undefined) return 1;
  return 'replies' in user ? user.replies.length + 1 : user.maxTurns;
}

/**
 * Resolve the effective `RunJobOptions` for one job, applying `--timeout`,
 * programmatic `options.timeoutMs`, or the turn-scaled default.
 */
export function resolveJobRunOptions(
  runOptions: RunJobOptions,
  job: {scenario: Pick<IrScenario, 'user'>},
  timeoutOverride: number | null | undefined,
): RunJobOptions {
  if (timeoutOverride === null) {
    const {timeoutMs: _omitted, ...withoutTimeout} = runOptions;
    return withoutTimeout;
  }
  const timeoutMs =
    timeoutOverride ??
    runOptions.timeoutMs ??
    defaultJobTimeoutMs(job.scenario);
  return {...runOptions, timeoutMs};
}

/**
 * Translate the options passed to `executeCli` into the shape expected by
 * `runJob`. Defaults the harness list to the real harnesses; tests
 * override with `FakeHarness`.
 */
export function buildRunJobOptions(options: ExecuteCliOptions): RunJobOptions {
  const runOptions: RunJobOptions = {
    harnesses: options.harnesses ?? [
      new ClaudeCodeHarness(),
      new CodexHarness(),
      new OpenCodeHarness(),
      new PiHarness(),
      new CursorHarness(),
      new AntigravityHarness(),
    ],
  };

  if (options.scratchRoot !== undefined)
    runOptions.scratchRoot = options.scratchRoot;
  if (options.env !== undefined) runOptions.env = options.env;
  if (options.timeoutMs !== undefined) runOptions.timeoutMs = options.timeoutMs;
  return runOptions;
}
