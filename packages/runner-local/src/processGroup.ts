import type {ChildProcess} from 'node:child_process';

import {execa, type ResultPromise} from 'execa';
import {onExit} from 'signal-exit';

type OwnedProcessOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  extendEnv?: boolean;
  reject?: boolean;
  stdin?: 'ignore';
  input?: string;
  timeout?: number;
  cancelSignal?: AbortSignal;
  forceKillAfterDelay?: number;
};
type OwnedLaunchOptions = OwnedProcessOptions & {
  detached: boolean;
  forceKillAfterDelay: number;
};

/** Start an owned process and stop its descendants before waiting on their pipes. */
export function startOwnedProcess(
  executable: string,
  args: readonly string[],
  options: OwnedProcessOptions,
): ResultPromise<OwnedLaunchOptions> & {stop(): void; timedOut(): boolean} {
  const child = execa<OwnedLaunchOptions>(executable, args, {
    ...options,
    detached: process.platform !== 'win32',
    forceKillAfterDelay: 1000,
  });
  const cleanupOwner = stopProcessGroupOnExit(child);
  const abort = new AbortController();
  const cleanupGroup = cancelProcessGroupOnAbort(child, abort.signal);
  let didTimeOut = false;
  const stop = () => {
    if (abort.signal.aborted) return;
    abort.abort();
    child.kill();
  };
  const onTimeout = () => {
    if (abort.signal.aborted) return;
    didTimeOut = true;
    stop();
  };
  const timer = options.timeout
    ? setTimeout(onTimeout, options.timeout)
    : undefined;
  options.cancelSignal?.addEventListener('abort', stop, {once: true});
  if (options.cancelSignal?.aborted) stop();
  // Descendants can hold stdout/stderr open after the parent exits. Waiting
  // for the complete execa result before stopping them would deadlock.
  child.once('exit', stop);
  const cleanup = () => {
    clearTimeout(timer);
    options.cancelSignal?.removeEventListener('abort', stop);
    child.removeListener('exit', stop);
    stop();
    cleanupGroup();
    cleanupOwner();
  };
  void child.then(cleanup, cleanup);
  // Execa's optional error fields conflict with exactOptionalPropertyTypes.
  return Object.assign(child, {
    stop,
    timedOut: () => didTimeOut,
  }) as ResultPromise<OwnedLaunchOptions> & {
    stop(): void;
    timedOut(): boolean;
  };
}

/** Whether a process timed out via execa's timer or `startOwnedProcess`'s timer. */
export function didProcessTimeOut(
  result: {timedOut?: boolean},
  child?: {timedOut?: () => boolean},
): boolean {
  return result.timedOut === true || child?.timedOut?.() === true;
}

/** Stop an owned group synchronously when Dynobox exits; returns an unregister function. */
export function stopProcessGroupOnExit(
  subprocess: Pick<ChildProcess, 'pid' | 'kill'>,
): () => void {
  // Detached children do not receive terminal signals or execa's exit cleanup.
  // Exit handlers must be synchronous: there is no time for a grace period.
  return onExit(() => {
    if (process.platform === 'win32') {
      subprocess.kill('SIGKILL');
    } else {
      stopProcessGroup(subprocess, 'SIGKILL');
    }
  });
}

/** Stop an owned POSIX process group when cancellation occurs. */
export function cancelProcessGroupOnAbort(
  subprocess: Pick<ChildProcess, 'pid'>,
  signal?: AbortSignal,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    stopProcessGroup(subprocess, 'SIGTERM');
    timer ??= setTimeout(() => stopProcessGroup(subprocess, 'SIGKILL'), 1000);
  };
  signal?.addEventListener('abort', cancel, {once: true});
  if (signal?.aborted) cancel();
  return () => {
    signal?.removeEventListener('abort', cancel);
    clearTimeout(timer);
    // Also stop children that closed their output pipes before the parent exited.
    if (signal?.aborted) stopProcessGroup(subprocess, 'SIGKILL');
  };
}

function stopProcessGroup(
  subprocess: Pick<ChildProcess, 'pid'>,
  signal: NodeJS.Signals,
): void {
  if (process.platform === 'win32' || subprocess.pid === undefined) return;
  try {
    process.kill(-subprocess.pid, signal);
  } catch {
    // The process group can exit before the cleanup handler runs.
  }
}
