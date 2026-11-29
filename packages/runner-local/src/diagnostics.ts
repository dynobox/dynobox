import type {HarnessResult, HarnessRunOutput} from './harnesses/index.js';
import type {SetupResult} from './setup.js';

export function setupFailureDiagnostic(setupResult: SetupResult): string {
  const failed = setupResult.logs.find((log) => log.exitCode !== 0);
  if (failed === undefined) return 'Scenario setup failed.';

  const stderr = failed.stderr.trim();
  return stderr.length === 0
    ? `Setup command failed with exit code ${failed.exitCode}: ${failed.command}`
    : `Setup command failed with exit code ${failed.exitCode}: ${failed.command}\n${stderr}`;
}

export function harnessExitDiagnostic(
  harnessResult: HarnessResult,
  harnessOutput: HarnessRunOutput,
): string {
  // The structured error names the cause; stderr often holds only notices,
  // such as Codex's "Reading additional input from stdin...". Keep both.
  const structured = harnessResult.errorMessage?.trim() ?? '';
  const stderr = harnessOutput.stderr.trim();
  const detail = [
    ...new Set([structured, stderr].filter((part) => part.length > 0)),
  ].join('\n');
  return detail.length === 0
    ? `Harness exited with code ${harnessResult.exitCode}.`
    : `Harness exited with code ${harnessResult.exitCode}: ${detail}`;
}

/** A harness invocation exceeded the job timeout. */
export class HarnessTimeoutError extends Error {
  override readonly name = 'HarnessTimeoutError';
}

export function formatTimeoutDuration(timeoutMs: number): string {
  if (timeoutMs < 1000 || timeoutMs % 1000 !== 0) return `${timeoutMs}ms`;
  const totalSeconds = timeoutMs / 1000;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join('');
}

export function harnessTimeoutDiagnostic(
  harnessId: string,
  timeoutMs?: number,
): string {
  return timeoutMs === undefined
    ? `Harness "${harnessId}" timed out.`
    : `Harness "${harnessId}" timed out after ${formatTimeoutDuration(timeoutMs)}.`;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
