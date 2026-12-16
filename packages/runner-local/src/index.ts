import {basename} from 'node:path';

import {
  assertionRequiresVerify,
  type AssertionResult,
  captureArtifactBaselines,
  evaluateAssertions,
  preEvaluateAnyOfObservationBranches,
} from '@dynobox/evaluators';
import {DynoboxConfigError} from '@dynobox/sdk/compiler';
import type {McpObservation} from '@dynobox/sdk/ir';
import {execa} from 'execa';

import {type CliMockController, startCliMockController} from './cliMocks.js';
import {
  canReply,
  ConversationError,
  ConversationTimeoutError,
  type ConversationTurn,
  mergeTurnOutputs,
  mergeTurnResults,
  nextUserMessage,
} from './conversation.js';
import {
  errorMessage,
  harnessExitDiagnostic,
  harnessTimeoutDiagnostic,
  HarnessTimeoutError,
  setupFailureDiagnostic,
} from './diagnostics.js';
import type {
  Harness,
  HarnessInput,
  HarnessResult,
  HarnessRunOutput,
  ToolEvent,
} from './harnesses/index.js';
import type {
  McpServerConnections,
  PreparedMcpHarness,
} from './harnesses/types.js';
import type {HttpCapture} from './http/proxy.js';
import {startHttpCapture} from './http/proxy.js';
import {
  type McpMockController,
  startMcpMockController,
} from './mcpMocks/controller.js';
import {assertMcpExecutionSupported} from './mcpMocks/eligibility.js';
import {
  awaitMcpPreparation,
  mcpDeadline,
  mcpFailure,
  McpHarnessError,
} from './mcpMocks/errors.js';
import {
  permissionWarningsFromHarnessFailure,
  permissionWarningsFromToolEvents,
} from './permissionWarnings.js';
import {buildResult, buildTiming, setupDurationMs} from './result.js';
import type {
  LocalArtifact,
  LocalMcpSummary,
  LocalRunnerJob,
  LocalRunnerResult,
  RunJobOptions,
  RunJobProgressEvent,
  TurnTranscript,
} from './runTypes.js';
import type {SetupResult} from './setup.js';
import {runScenarioFixtures, runScenarioSetup} from './setup.js';
import {runVerifyCommands} from './verify.js';
import {createWorkDir} from './workDir.js';

export type {ConversationTurn} from './conversation.js';
export type {
  Harness,
  HarnessInput,
  HarnessResult,
  HarnessRunOutput,
  ShellToolEvent,
  ToolEvent,
  ToolKind,
} from './harnesses/index.js';
export type {
  AntigravityHarnessOptions,
  ClaudeCodeHarnessOptions,
  CodexHarnessOptions,
  CursorHarnessOptions,
  OpenCodeHarnessOptions,
  PiHarnessOptions,
} from './harnesses/index.js';
export {
  AntigravityHarness,
  ClaudeCodeHarness,
  CodexHarness,
  CursorHarness,
  FakeHarness,
  normalizeToolKind,
  OpenCodeHarness,
  PiHarness,
} from './harnesses/index.js';
export {ensureDynoboxCA} from './http/ca.js';
export {buildHttpRoutes, matchHttpEndpointId} from './http/events.js';
export {scenarioUsesMcp} from './mcpMocks/eligibility.js';
export type {
  CliMockCall,
  LocalArtifact,
  LocalMcpSummary,
  LocalRunnerJob,
  LocalRunnerResult,
  LocalRunnerStatus,
  LocalRunnerTiming,
  LocalRunnerWarning,
  RunJobOptions,
  RunJobProgressEvent,
  TurnTranscript,
} from './runTypes.js';
export type {
  RunFixturesOptions,
  RunSetupOptions,
  SetupCommandLog,
  SetupResult,
} from './setup.js';
export {
  runFixtures,
  runScenarioFixtures,
  runScenarioSetup,
  runSetup,
} from './setup.js';
export {runVerifyCommands} from './verify.js';
export type {HttpEvent} from '@dynobox/evaluators';

/**
 * Run one compiled scenario/harness job locally.
 *
 * Pipeline (early exits return a structured result and skip later steps):
 *   1. Check MCP support before any workspace is created
 *   2. Create work directory
 *   3. Materialize fixtures
 *   4. Run setup commands (real PATH — CLI mocks not installed yet)
 *   5. Resolve harness + start version probe (real PATH)
 *   6. Prepare the MCP adapter when mocks are declared (real PATH)
 *   7. Install CLI mocks when configured (after collision checks)
 *   8. Capture artifact baselines + start HTTP capture
 *   9. Invoke harness (mocked PATH / HTTP proxy env)
 *  10. Finalize harness-phase mocks, extract result, check exit code
 *  11. Evaluate observation assertions from harness-phase data only
 *  12. Run verify commands in a new mock phase (mocked PATH)
 *  13. Evaluate verify assertions and decide pass/fail
 *  14. Always stop MCP, HTTP capture + CLI mocks in `finally`
 *
 * Returns a structured result for CLI renderers and upload.
 */
export async function runJob(
  job: LocalRunnerJob,
  options: RunJobOptions = {},
): Promise<LocalRunnerResult> {
  // --- 1. MCP support (fail before creating a workspace) ------------------
  assertMcpExecutionSupported(job.scenario);
  const usesMcp = job.scenario.mcpMocks !== undefined;
  // Only tools declared by this job receive permission to run.
  const mocks = job.scenario.mcpMocks;
  const allowedMcpTools = Object.entries(mocks ?? {}).flatMap(
    ([server, definition]) =>
      Object.keys(definition.tools).map((tool) => ({server, tool})),
  );
  const user = job.scenario.user;
  if (
    user !== undefined &&
    'persona' in user &&
    !options.harnesses?.some((candidate) => candidate.id === user.harness)
  )
    throw new DynoboxConfigError(
      `No harness registered for simulated user harness "${user.harness}".`,
    );
  if (usesMcp) {
    if (
      !options.harnesses?.find((candidate) => candidate.id === job.harness)
        ?.prepareMcp
    )
      throw new DynoboxConfigError(
        'The registered harness does not implement MCP mock execution.',
      );
  }
  // --- 2. Work directory ---------------------------------------------------
  const workDir = await createWorkDir(options.scratchRoot);
  const artifacts: LocalArtifact[] = [{kind: 'work_dir', path: workDir}];

  // --- 3. Fixtures ---------------------------------------------------------
  emitProgress(options, {
    type: 'fixtures.started',
    job,
    fixturesCount: job.scenario.fixtures.length,
  });
  const fixturesResult = await runScenarioFixtures({
    scenario: job.scenario,
    workDir,
  });
  emitProgress(options, {type: 'fixtures.completed', job, fixturesResult});
  if (!fixturesResult.success) {
    const setupMs = setupDurationMs(fixturesResult);
    return buildResult(job, {
      status: 'setup_failed',
      workDir,
      setupResult: fixturesResult,
      artifacts,
      diagnostics: [setupFailureDiagnostic(fixturesResult)],
      timing: buildTiming({setupMs}),
    });
  }

  // --- 4. Setup commands (real PATH; mocks not installed) ------------------
  const setupOptions: Parameters<typeof runScenarioSetup>[0] = {
    scenario: job.scenario,
    workDir,
  };
  if (options.env !== undefined) setupOptions.env = options.env;
  if (options.signal !== undefined) setupOptions.signal = options.signal;

  emitProgress(options, {
    type: 'setup.started',
    job,
    commandCount: job.scenario.setup.length,
  });
  const commandSetupResult = await runScenarioSetup(setupOptions);

  // A cancelled setup command exits non-zero; report cancellation, not failure.
  options.signal?.throwIfAborted();

  const setupResult: SetupResult = {
    success: commandSetupResult.success,
    logs: [...fixturesResult.logs, ...commandSetupResult.logs],
  };
  const setupMs = setupDurationMs(setupResult);
  emitProgress(options, {type: 'setup.completed', job, setupResult});
  if (!setupResult.success) {
    return buildResult(job, {
      status: 'setup_failed',
      workDir,
      setupResult,
      artifacts,
      diagnostics: [setupFailureDiagnostic(setupResult)],
      timing: buildTiming({setupMs}),
    });
  }

  // --- 5. Resolve harness + version probe (real PATH) ----------------------
  emitProgress(options, {
    type: 'harness.started',
    job,
    harnessId: job.harness,
  });
  const harness = options.harnesses?.find(
    (candidate) => candidate.id === job.harness,
  );
  if (harness === undefined) {
    emitProgress(options, {
      type: 'harness.completed',
      job,
      harnessId: job.harness,
      success: false,
      toolCount: 0,
    });
    return buildResult(job, {
      status: 'harness_failed',
      workDir,
      setupResult,
      artifacts,
      diagnostics: [
        `No harness registered for scenario harness "${job.harness}".`,
      ],
      timing: buildTiming({setupMs}),
    });
  }

  // MCP probes must use the same exclusive configuration and environment as
  // execution. The prepared adapter reports that version with its output.
  let harnessVersion = usesMcp
    ? Promise.resolve<string | null>(null)
    : Promise.resolve()
        .then(() => harness.version?.() ?? null)
        .catch(() => null);

  // --- 6. Prepare MCP adapter (real PATH, before CLI mocks) ----------------
  // One deadline covers MCP preparation, controller start and the harness run.
  const remainingMcpTime = mcpDeadline(options.timeoutMs, options.signal);
  let preparedMcp: PreparedMcpHarness | undefined;
  if (usesMcp) {
    try {
      preparedMcp = await awaitMcpPreparation(
        (signal) =>
          harness.prepareMcp!({workDir, env: options.env ?? {}, signal}),
        options.timeoutMs === undefined ? undefined : remainingMcpTime(),
        options.signal,
      );
    } catch (error) {
      options.signal?.throwIfAborted();
      const failure = mcpFailure(error, 'configuration_failed');
      emitProgress(options, {
        type: 'harness.completed',
        job,
        harnessId: harness.id,
        success: false,
        toolCount: 0,
      });
      return buildResult(job, {
        status: 'harness_failed',
        ...(failure.category === 'timed_out' ? {timedOut: true} : {}),
        workDir,
        setupResult,
        artifacts,
        mcp: {
          ready: false,
          finalized: false,
          failures: [failure.category],
          calls: [],
        },
        diagnostics: [`MCP preparation failed: ${failure.message}`],
        timing: buildTiming({setupMs}),
      });
    }
  }

  // --- 7. Install CLI mocks (if any) ---------------------------------------
  // Reject mocks that would shadow the harness binary itself (e.g. mock
  // "claude" while running the Claude Code harness).
  if (
    harness.executable !== undefined &&
    Object.hasOwn(job.scenario.cliMocks, basename(harness.executable))
  ) {
    emitProgress(options, {
      type: 'harness.completed',
      job,
      harnessId: harness.id,
      success: false,
      toolCount: 0,
    });
    return buildResult(job, {
      status: 'harness_failed',
      workDir,
      setupResult,
      artifacts,
      harnessVersion: await harnessVersion,
      diagnostics: [
        `CLI mock "${harness.executable}" conflicts with harness "${harness.id}".`,
      ],
      timing: buildTiming({setupMs}),
    });
  }

  const hasCliMocks = Object.keys(job.scenario.cliMocks).length > 0;
  // Needed so package-script PATH injection preserves the project's script-shell.
  const baseScriptShell = hasCliMocks
    ? await resolvePackageScriptShell(workDir, options.env)
    : undefined;
  let cliMockController: CliMockController | undefined;
  try {
    if (hasCliMocks) {
      cliMockController = await startCliMockController(job.scenario.cliMocks);
      await cliMockController.install();
    }
  } catch (error) {
    await cliMockController?.stop();
    emitProgress(options, {
      type: 'harness.completed',
      job,
      harnessId: harness.id,
      success: false,
      toolCount: 0,
    });
    return buildResult(job, {
      status: 'harness_failed',
      workDir,
      setupResult,
      artifacts,
      harnessVersion: await harnessVersion,
      diagnostics: [`CLI mocks failed to initialize: ${errorMessage(error)}`],
      timing: buildTiming({setupMs}),
    });
  }

  // --- 8–14. Construct the final result only after cleanup outcomes are known.
  let httpCapture: HttpCapture | undefined;
  let mcpController: McpMockController | undefined;
  let mcpObservation: McpObservation | undefined;
  let mcpReady = false;
  let mcpToolEvents: ToolEvent[] | undefined;
  const turns: ConversationTurn[] = [];
  // Every invocation's prompt and output, for transcript uploads.
  const transcriptTurns: TurnTranscript[] = [];
  const mcpDiagnostics: string[] = [];
  const mcpFailures = new Set<LocalMcpSummary['failures'][number]>();
  const recordMcpError = (error: unknown): string => {
    const failure = mcpFailure(error, 'execution_failed');
    mcpFailures.add(failure.category);
    return failure.message;
  };
  const finalizeMcp = async (succeeded: boolean) => {
    if (mcpController === undefined || mcpObservation !== undefined) return;
    try {
      mcpObservation = await mcpController.finalize({
        harnessReady: mcpReady,
        harnessSucceeded: succeeded,
      });
      // Compare per-tool counts, because attempts cannot be paired with
      // receipts reliably: the mock's received arguments can differ from the
      // harness's reported input. Every attempt not reported as failed must
      // have reached the mock. Failed attempts may have been rejected before
      // reaching it, but at least one attempt must have arrived.
      const mockNames = new Set(
        allowedMcpTools.map(({server, tool}) => `mcp__${server}__${tool}`),
      );
      const receipts = new Map<string, number>();
      for (const {server, tool} of mcpObservation.calls) {
        const name = `mcp__${server}__${tool}`;
        receipts.set(name, (receipts.get(name) ?? 0) + 1);
      }
      const attempted = new Set<string>();
      const required = new Map<string, number>();
      for (const event of mcpToolEvents ?? []) {
        if (!mockNames.has(event.rawName)) continue;
        attempted.add(event.rawName);
        if (event.status !== 'failure')
          required.set(event.rawName, (required.get(event.rawName) ?? 0) + 1);
      }
      for (const name of attempted) {
        const received = receipts.get(name) ?? 0;
        if (received === 0 || (required.get(name) ?? 0) > received)
          mcpDiagnostics.push(
            `Harness reported ${name}, but the MCP mock did not receive a matching call. Check permissions, tool arguments, and the MCP connection.`,
          );
      }
      if (mcpDiagnostics.length > 0) {
        mcpObservation = {
          ...mcpObservation,
          ready: false,
        };
        mcpFailures.add('execution_failed');
      }
      for (const failure of mcpObservation.failures) mcpFailures.add(failure);
    } catch {
      mcpFailures.add('cleanup_failed');
    }
  };
  let result: LocalRunnerResult;
  try {
    result = await executeHarnessAndVerify(harness);
  } catch (error) {
    if (!usesMcp || options.signal?.aborted) throw error;
    const message = recordMcpError(error);
    result = buildResult(job, {
      status: 'harness_failed',
      workDir,
      setupResult,
      artifacts,
      harnessVersion: await harnessVersion,
      diagnostics: [`MCP job execution failed: ${message}`],
      timing: buildTiming({setupMs}),
    });
  } finally {
    // --- 14. Cleanup MCP, HTTP capture + CLI mocks on every exit path -----
    await finalizeMcp(false);
    const cleanup = await Promise.allSettled([
      stopHttpCapture(httpCapture),
      cliMockController?.stop(),
    ]);
    if (usesMcp && cleanup.some((outcome) => outcome.status === 'rejected'))
      mcpFailures.add('cleanup_failed');
  }
  if (job.scenario.user !== undefined) result.turns = turns;
  if (transcriptTurns.length > 0) result.transcriptTurns = transcriptTurns;
  if (usesMcp) {
    result.mcp = {
      ready: mcpObservation?.ready ?? false,
      finalized: mcpObservation?.finalized ?? false,
      failures: [...mcpFailures],
      calls: (mcpObservation?.calls ?? []).map(
        ({sequence, server, tool, category}) => ({
          sequence,
          server,
          tool,
          category,
        }),
      ),
    };
    if (mcpFailures.size > 0) {
      result.status = 'harness_failed';
      result.passed = false;
      if (mcpFailures.has('timed_out')) result.timedOut = true;
      result.diagnostics.push(
        ...new Set(mcpDiagnostics),
        ...[...mcpFailures].map((failure) => `MCP ${failure}.`),
      );
    }
  }
  return result;

  async function executeHarnessAndVerify(
    harness: Harness,
  ): Promise<LocalRunnerResult> {
    // --- 8. Baselines + HTTP capture ---------------------------------------
    const cliMockEnv =
      cliMockController?.env(
        options.env?.PATH ?? process.env.PATH ?? '',
        baseScriptShell,
        {...process.env, ...options.env},
      ) ?? {};
    const artifactBaselines = captureArtifactBaselines(
      job.scenario.assertions,
      workDir,
    );

    try {
      httpCapture = await startHttpCapture(job.scenario, workDir);
    } catch (error) {
      emitProgress(options, {
        type: 'harness.completed',
        job,
        harnessId: harness.id,
        success: false,
        toolCount: 0,
      });
      return buildResult(job, {
        status: 'harness_failed',
        workDir,
        setupResult,
        artifacts,
        harnessVersion: await harnessVersion,
        diagnostics: [`HTTP capture failed to start: ${errorMessage(error)}`],
        timing: buildTiming({setupMs}),
      });
    }

    // --- 9. Run harness (mocked PATH + HTTP proxy env) ---------------------
    // A scenario `user` makes this a conversation: each reply resumes the
    // agent's session as one more turn, until the user is done.
    let harnessOutput: HarnessRunOutput;
    let harnessTimedOut = false;
    const harnessStartedAt = Date.now();
    let liveToolCount = 0;
    const turnOutputs: HarnessRunOutput[] = [];
    const turnResults: HarnessResult[] = [];
    // The prompt of a turn whose harness run has not returned yet.
    let pendingPrompt: string | undefined;
    // Upload the transcript extraction kept, as the joined transcript does.
    const useExtractedTranscript = (extracted: HarnessResult) => {
      const last = transcriptTurns.at(-1);
      if (last !== undefined && extracted.transcript !== '')
        last.transcript = extracted.transcript;
    };
    let extractionError: unknown;
    // Without MCP the deadline still covers every turn and user reply.
    const remainingTime = () => {
      if (options.timeoutMs === undefined) return undefined;
      if (usesMcp) return remainingMcpTime();
      const remaining = options.timeoutMs - (Date.now() - harnessStartedAt);
      if (remaining <= 0)
        throw new HarnessTimeoutError(
          harnessTimeoutDiagnostic(harness.id, options.timeoutMs),
        );
      return remaining;
    };
    try {
      const harnessEnv = {
        ...(options.env ?? {}),
        ...(httpCapture?.env ?? {}),
        ...cliMockEnv,
      };
      const harnessInput: HarnessInput = {
        ...(allowedMcpTools.length === 0 ? {} : {allowedMcpTools}),
        ...(options.signal === undefined ? {} : {signal: options.signal}),
        prompt: job.scenario.prompt,
        workDir,
        env: harnessEnv,
        ...(cliMockController === undefined ? {} : {cliMocksEnabled: true}),
        ...(job.model === undefined ? {} : {model: job.model}),
        ...(job.permissionMode === undefined
          ? {}
          : {permissionMode: job.permissionMode}),
        onToolEvent: (toolEvent: ToolEvent) => {
          liveToolCount += 1;
          emitProgress(options, {
            type: 'harness.tool',
            job,
            harnessId: harness.id,
            toolEvent,
            toolCount: liveToolCount,
          });
        },
      };
      let servers: McpServerConnections | undefined;
      if (preparedMcp !== undefined) {
        remainingMcpTime();
        mcpController = await startMcpMockController(job.scenario.mcpMocks!);
        servers = Object.fromEntries(
          Object.entries(mcpController.urls).map(([name, url]) => [
            name,
            {
              url,
              tools: Object.keys(job.scenario.mcpMocks![name]!.tools),
              isDiscovered: () => mcpController!.isDiscovered(name),
            },
          ]),
        );
      }
      const runTurn = async (
        input: HarnessInput,
      ): Promise<{output: HarnessRunOutput; toolEvents?: ToolEvent[]}> => {
        // Without a job timeout the adapter keeps its own defaults.
        const timeoutMs = remainingTime();
        const timed =
          timeoutMs === undefined ? input : {...input, timeoutMs: timeoutMs};
        if (preparedMcp === undefined)
          return {output: await harness.run(timed)};
        mcpController!.beginTurn();
        const run = await preparedMcp.run(timed, servers!);
        // Every turn must be ready; a later ready turn cannot hide an earlier one.
        mcpReady =
          turnOutputs.length === 0
            ? run.harnessReady
            : mcpReady && run.harnessReady;
        if (run.toolEvents !== undefined)
          mcpToolEvents = [...(mcpToolEvents ?? []), ...run.toolEvents];
        harnessVersion = Promise.resolve(run.version);
        return {
          output: run.output,
          ...(run.toolEvents === undefined ? {} : {toolEvents: run.toolEvents}),
        };
      };
      let prompt = job.scenario.prompt;
      let resumeId: string | undefined;
      for (;;) {
        if (user !== undefined)
          emitProgress(options, {
            type: 'harness.turn',
            job,
            harnessId: harness.id,
            turn: turns.length + 1,
            prompt,
          });
        pendingPrompt = prompt;
        const turn = await runTurn({
          ...harnessInput,
          prompt,
          ...(user === undefined
            ? {}
            : {session: resumeId === undefined ? {} : {resumeId}}),
        });
        turnOutputs.push(turn.output);
        transcriptTurns.push({prompt, transcript: turn.output.stdout});
        pendingPrompt = undefined;
        // execa resolves when cancelled; stop before extraction or a persona run.
        options.signal?.throwIfAborted();
        if (turn.output.timedOut === true) {
          harnessTimedOut = true;
          let partialResult: HarnessResult | undefined;
          try {
            partialResult = harness.extractResult(turn.output);
            if (turn.toolEvents !== undefined)
              partialResult = {...partialResult, toolEvents: turn.toolEvents};
            turnResults.push(partialResult);
            useExtractedTranscript(partialResult);
          } catch {
            // A timed-out process can leave truncated output; keep raw logs and
            // report the timeout rather than a parse failure.
          }
          if (user !== undefined) {
            turns.push({
              prompt,
              ...(partialResult?.finalMessage === undefined
                ? {}
                : {finalMessage: partialResult.finalMessage}),
              durationMs: turn.output.durationMs,
            });
          }
          break;
        }
        let turnResult: HarnessResult;
        try {
          turnResult = harness.extractResult(turn.output);
        } catch (error) {
          extractionError = error;
          break;
        }
        // MCP adapters report tool events under logical mock names.
        if (turn.toolEvents !== undefined)
          turnResult = {...turnResult, toolEvents: turn.toolEvents};
        turnResults.push(turnResult);
        useExtractedTranscript(turnResult);
        if (user === undefined) break;
        turns.push({
          prompt,
          ...(turnResult.finalMessage === undefined
            ? {}
            : {finalMessage: turnResult.finalMessage}),
          durationMs: turnResult.durationMs,
        });
        // Mock lifecycle failures cannot be recovered by a later turn, even
        // when the agent catches the command error and exits successfully.
        if (
          turnResult.exitCode !== 0 ||
          (cliMockController?.failures().length ?? 0) > 0 ||
          (httpCapture?.failures.length ?? 0) > 0 ||
          !canReply(user, turns)
        )
          break;
        // A resumed turn may omit the session header; keep the known ID unless
        // the harness reports a new one.
        const sessionId = turnResult.sessionId ?? resumeId;
        // Fail before a persona spends a model call on a reply nobody can send.
        if (sessionId === undefined)
          throw new ConversationError(
            `Harness "${harness.id}" did not report a session ID to resume.`,
          );
        const timeoutMs = remainingTime();
        const reply = await nextUserMessage(user, turns, {
          ...(options.harnesses === undefined
            ? {}
            : {harnesses: options.harnesses}),
          ...(options.env === undefined ? {} : {env: options.env}),
          ...(options.scratchRoot === undefined
            ? {}
            : {scratchRoot: options.scratchRoot}),
          ...(timeoutMs === undefined ? {} : {timeoutMs}),
          ...(options.signal === undefined ? {} : {signal: options.signal}),
        });
        options.signal?.throwIfAborted();
        if (reply === undefined) break;
        prompt = reply;
        resumeId = sessionId;
      }
      harnessOutput = mergeTurnOutputs(turnOutputs);
      // A conversation's harness time includes the user's replies.
      if (user !== undefined)
        harnessOutput = {
          ...harnessOutput,
          durationMs: Date.now() - harnessStartedAt,
        };
    } catch (error) {
      options.signal?.throwIfAborted();
      // A failed MCP run still returns the output of the turn that failed.
      if (
        error instanceof McpHarnessError &&
        error.output !== undefined &&
        pendingPrompt !== undefined
      )
        transcriptTurns.push({
          prompt: pendingPrompt,
          transcript: error.output.stdout,
        });
      const mcpMessage =
        usesMcp && !(error instanceof ConversationError)
          ? recordMcpError(error)
          : undefined;
      await finalizeMcp(false);
      await cliMockController?.finalizePendingCalls();
      const cliMockFailures = cliMockController?.failures() ?? [];
      // Stopping records handlers still pending, often the timeout's cause.
      await stopHttpCapture(httpCapture);
      emitProgress(options, {
        type: 'harness.completed',
        job,
        harnessId: harness.id,
        success: false,
        toolCount: liveToolCount,
      });
      const timedOut =
        error instanceof HarnessTimeoutError ||
        error instanceof ConversationTimeoutError ||
        (error instanceof McpHarnessError && error.category === 'timed_out');
      return buildResult(job, {
        status: 'harness_failed',
        ...(timedOut ? {timedOut: true} : {}),
        workDir,
        setupResult,
        artifacts,
        harnessVersion: await harnessVersion,
        diagnostics: [
          error instanceof HarnessTimeoutError
            ? harnessTimeoutDiagnostic(harness.id, options.timeoutMs)
            : error instanceof ConversationError
              ? error.message
              : mcpMessage !== undefined
                ? `MCP harness execution failed: ${mcpMessage}`
                : `Harness "${harness.id}" failed to run: ${errorMessage(error)}`,
          ...cliMockFailures.map((failure) => failure.message),
          ...(httpCapture?.failures ?? []),
        ],
        ...(error instanceof McpHarnessError && error.output !== undefined
          ? {harnessOutput: mergeTurnOutputs([...turnOutputs, error.output])}
          : turnOutputs.length > 0
            ? {harnessOutput: mergeTurnOutputs(turnOutputs)}
            : {}),
        // Keep completed turns' evidence for JSON reports and --debug logs.
        ...(turnResults.length === 0
          ? {}
          : {harnessResult: mergeTurnResults(turnResults)}),
        httpEvents: httpCapture?.events ?? [],
        cliMockCalls: cliMockController?.calls() ?? [],
        timing: buildTiming({
          setupMs,
          harnessMs: Date.now() - harnessStartedAt,
        }),
      });
    }
    // execa resolves (reject: false) when cancelled; report cancellation, not
    // a harness exit code.
    options.signal?.throwIfAborted();

    // --- 10. Seal MCP evidence before verification can mutate the workspace.
    await finalizeMcp(!harnessTimedOut && harnessOutput.exitCode === 0);
    // --- Finalize other harness-phase mocks; extract + validate result -----
    await cliMockController?.finalizePendingCalls();
    const httpEvents = httpCapture?.events ?? [];
    const httpMockFailures = httpCapture?.failures ?? [];
    const harnessCliMockFailures = cliMockController?.failures() ?? [];
    // Only successful jobs with mocked verification commands need the proxy.
    const willVerifyHttp =
      !harnessTimedOut &&
      extractionError === undefined &&
      turnResults.at(-1)?.exitCode === 0 &&
      harnessCliMockFailures.length === 0 &&
      httpMockFailures.length === 0 &&
      mcpFailures.size === 0 &&
      Object.keys(job.scenario.httpMocks ?? {}).length > 0 &&
      job.scenario.assertions.some(assertionRequiresVerify);
    if (willVerifyHttp) await httpCapture?.beginVerification();
    // Finalizing the harness can itself report unfinished HTTP handlers.
    if (!willVerifyHttp || httpMockFailures.length > 0) {
      await stopHttpCapture(httpCapture);
      httpCapture = undefined;
    }

    if (harnessTimedOut) {
      const partialResult =
        turnResults.length === 0 ? undefined : mergeTurnResults(turnResults);
      emitProgress(options, {
        type: 'harness.completed',
        job,
        harnessId: harness.id,
        success: false,
        toolCount: liveToolCount,
        exitCode: harnessOutput.exitCode,
        durationMs: harnessOutput.durationMs,
      });
      return buildResult(job, {
        status: 'harness_failed',
        timedOut: true,
        workDir,
        setupResult,
        artifacts,
        harnessVersion: await harnessVersion,
        harnessOutput,
        ...(partialResult === undefined ? {} : {harnessResult: partialResult}),
        httpEvents,
        cliMockCalls: cliMockController?.calls() ?? [],
        diagnostics: [
          harnessTimeoutDiagnostic(harness.id, options.timeoutMs),
          ...harnessCliMockFailures.map((failure) => failure.message),
          ...httpMockFailures,
        ],
        warnings: [
          ...(partialResult === undefined
            ? []
            : permissionWarningsFromToolEvents(partialResult.toolEvents)),
          ...permissionWarningsFromHarnessFailure(harnessOutput, {
            transcript: harnessOutput.stdout,
          }),
        ],
        timing: buildTiming({
          setupMs,
          harnessMs: harnessOutput.durationMs,
        }),
      });
    }
    if (
      harnessCliMockFailures.length > 0 ||
      httpMockFailures.length > 0 ||
      mcpFailures.size > 0
    ) {
      emitProgress(options, {
        type: 'harness.completed',
        job,
        harnessId: harness.id,
        success: false,
        toolCount: liveToolCount,
        exitCode: harnessOutput.exitCode,
        durationMs: harnessOutput.durationMs,
      });
      return buildResult(job, {
        status: 'harness_failed',
        workDir,
        setupResult,
        artifacts,
        harnessVersion: await harnessVersion,
        harnessOutput,
        httpEvents,
        cliMockCalls: cliMockController?.calls() ?? [],
        diagnostics: [
          ...harnessCliMockFailures.map((failure) => failure.message),
          ...httpMockFailures,
        ],
        timing: buildTiming({
          setupMs,
          harnessMs: harnessOutput.durationMs,
        }),
      });
    }

    let harnessResult: HarnessResult;
    try {
      if (extractionError !== undefined) throw extractionError;
      harnessResult = mergeTurnResults(turnResults);
      if (user !== undefined)
        harnessResult = {
          ...harnessResult,
          durationMs: harnessOutput.durationMs,
        };
    } catch (error) {
      emitProgress(options, {
        type: 'harness.completed',
        job,
        harnessId: harness.id,
        success: false,
        toolCount: liveToolCount,
        exitCode: harnessOutput.exitCode,
        durationMs: harnessOutput.durationMs,
      });
      return buildResult(job, {
        status: 'harness_failed',
        workDir,
        setupResult,
        artifacts,
        harnessVersion: await harnessVersion,
        harnessOutput,
        httpEvents,
        cliMockCalls: cliMockController?.calls() ?? [],
        diagnostics: [
          `Harness "${harness.id}" failed to extract result: ${errorMessage(error)}`,
        ],
        timing: buildTiming({
          setupMs,
          harnessMs: harnessOutput.durationMs,
        }),
      });
    }

    if (harnessResult.exitCode !== 0) {
      emitProgress(options, {
        type: 'harness.completed',
        job,
        harnessId: harness.id,
        success: false,
        toolCount: liveToolCount,
        exitCode: harnessResult.exitCode,
        durationMs: harnessResult.durationMs,
      });
      return buildResult(job, {
        status: 'harness_failed',
        workDir,
        setupResult,
        artifacts,
        harnessVersion: await harnessVersion,
        harnessOutput,
        harnessResult,
        httpEvents,
        cliMockCalls: cliMockController?.calls() ?? [],
        diagnostics: [harnessExitDiagnostic(harnessResult, harnessOutput)],
        warnings: [
          ...permissionWarningsFromToolEvents(harnessResult.toolEvents),
          ...permissionWarningsFromHarnessFailure(harnessOutput, harnessResult),
        ],
        timing: buildTiming({
          setupMs,
          harnessMs: harnessResult.durationMs,
        }),
      });
    }

    emitProgress(options, {
      type: 'harness.completed',
      job,
      harnessId: harness.id,
      success: true,
      toolCount: harnessResult.toolEvents.length,
      exitCode: harnessResult.exitCode,
      durationMs: harnessResult.durationMs,
    });

    // --- 11. Observation assertions (harness-phase data only) --------------
    emitProgress(options, {
      type: 'assertions.started',
      job,
      assertionCount: job.scenario.assertions.length,
    });
    const assertionsStartedAt = Date.now();
    // Snapshot mock calls before verify so command.called / similar assertions
    // only see harness-phase invocations. The result payload still gets the
    // full ordered log after verify (step 11).
    const harnessCliMockCalls = cliMockController?.calls() ?? [];
    const observationInput = {
      ...(mcpObservation === undefined ? {} : {mcpObservation}),
      toolEvents: harnessResult.toolEvents,
      httpEvents,
      cliMockCalls: harnessCliMockCalls,
      cliMockExecutableNames:
        cliMockController?.executableNames ??
        Object.keys(job.scenario.cliMocks),
      workDir,
      transcript: harnessResult.transcript,
      finalMessage: harnessResult.finalMessage,
      artifactBaselines,
    };
    // Cache observation branches before verification commands can mutate the
    // workdir (including nested anyOf verify branches).
    const anyOfObservationBranches = preEvaluateAnyOfObservationBranches(
      job.scenario.assertions,
      observationInput,
    );
    const preVerifyAssertions = job.scenario.assertions.filter(
      (assertion) => !assertionRequiresVerify(assertion),
    );
    const postVerifyAssertions = job.scenario.assertions.filter(
      assertionRequiresVerify,
    );
    const nonVerifyAssertionResults = evaluateAssertions({
      assertions: preVerifyAssertions,
      ...observationInput,
      anyOfObservationBranches,
    });

    // --- 12. Verify commands (new mock phase, mocked PATH) -----------------
    const verifyOptions: Parameters<typeof runVerifyCommands>[0] = {
      scenario: job.scenario,
      workDir,
      ...(options.signal === undefined ? {} : {signal: options.signal}),
    };
    // Open a new mock phase so verify traffic is recorded separately from the
    // harness-phase snapshot used above for observation assertions.
    cliMockController?.beginPhase();
    const verifyCliMockEnv =
      cliMockController?.env(
        options.env?.PATH ?? process.env.PATH ?? '',
        baseScriptShell,
        {...process.env, ...options.env},
      ) ?? {};
    verifyOptions.env = {
      ...options.env,
      ...httpCapture?.env,
      ...verifyCliMockEnv,
    };
    options.signal?.throwIfAborted();
    const verifyCommandResults = await runVerifyCommands(verifyOptions);
    options.signal?.throwIfAborted();
    await cliMockController?.finalizePendingCalls();

    await stopHttpCapture(httpCapture);
    const verifyHttpFailures = httpCapture?.verificationFailures ?? [];

    // --- 13. Verify assertions + pass/fail ---------------------------------
    // Still uses observationInput (harness-phase mocks), plus verify results.
    const verifyAssertionResults = evaluateAssertions({
      assertions: postVerifyAssertions,
      ...observationInput,
      verifyCommandResults,
      anyOfObservationBranches,
    });
    // Reassemble results in original assertion order (pre- and post-verify
    // evaluations were split above).
    const resultsByAssertionId = new Map<string, AssertionResult[]>();
    for (const result of [
      ...nonVerifyAssertionResults,
      ...verifyAssertionResults,
    ]) {
      const results = resultsByAssertionId.get(result.assertionId) ?? [];
      results.push(result);
      resultsByAssertionId.set(result.assertionId, results);
    }
    const assertionResults = job.scenario.assertions.map((assertion) => {
      const result = resultsByAssertionId.get(assertion.id)?.shift();
      if (result === undefined) {
        throw new Error(`Missing assertion result for ${assertion.id}.`);
      }
      return result;
    });
    const assertionsMs = Date.now() - assertionsStartedAt;
    // Mock lifecycle failures during verify (or leftover pending calls) fail
    // the run even when every assertion result is passing.
    const cliMockFailures = cliMockController?.failures() ?? [];
    const verificationFailed =
      cliMockFailures.length > 0 || verifyHttpFailures.length > 0;
    emitProgress(options, {
      type: 'assertions.completed',
      job,
      assertionResults,
      verificationFailed,
    });
    const passed =
      !verificationFailed && assertionResults.every((result) => result.passed);
    const warnings = permissionWarningsFromToolEvents(harnessResult.toolEvents);

    return buildResult(job, {
      status: passed ? 'passed' : 'assertion_failed',
      workDir,
      setupResult,
      artifacts,
      harnessVersion: await harnessVersion,
      harnessOutput,
      harnessResult,
      httpEvents,
      ...(httpCapture === undefined
        ? {}
        : {verificationHttpEvents: httpCapture.verificationEvents}),
      harnessCliMockCallCount: harnessCliMockCalls.length,
      // Full ordered log (harness + verify phases) for renderers/debug.
      cliMockCalls: cliMockController?.calls() ?? [],
      assertionResults,
      verificationFailed,
      diagnostics: [
        ...cliMockFailures.map((failure) => failure.message),
        ...verifyHttpFailures.map((failure) => `Verification: ${failure}`),
      ],
      warnings,
      timing: buildTiming({
        setupMs,
        harnessMs: harnessResult.durationMs,
        assertionsMs,
      }),
    });
  }
}

async function resolvePackageScriptShell(
  workDir: string,
  envOverrides: Record<string, string> | undefined,
): Promise<string> {
  const configured =
    normalizePackageScriptShell(envOverrides?.npm_config_script_shell) ??
    normalizePackageScriptShell(envOverrides?.NPM_CONFIG_SCRIPT_SHELL) ??
    normalizePackageScriptShell(process.env.npm_config_script_shell) ??
    normalizePackageScriptShell(process.env.NPM_CONFIG_SCRIPT_SHELL);
  if (configured !== undefined) return configured;

  try {
    const result = await execa('npm', ['config', 'get', 'script-shell'], {
      cwd: workDir,
      env: {...process.env, ...(envOverrides ?? {})},
      reject: false,
      stdin: 'ignore',
      timeout: 5_000,
    });
    const scriptShell = normalizePackageScriptShell(result.stdout);
    if (result.exitCode === 0 && scriptShell !== undefined) {
      return scriptShell;
    }
  } catch {
    // Fall back to the platform shell when npm config cannot be resolved.
  }
  return '/bin/sh';
}

function normalizePackageScriptShell(
  value: string | undefined,
): string | undefined {
  const normalized = value?.trim();
  if (
    normalized === undefined ||
    normalized.length === 0 ||
    normalized === 'null' ||
    normalized === 'undefined'
  ) {
    return undefined;
  }
  return normalized;
}

function emitProgress(
  options: RunJobOptions,
  event: RunJobProgressEvent,
): void {
  options.onProgress?.(event);
}

async function stopHttpCapture(
  httpCapture: HttpCapture | undefined,
): Promise<void> {
  if (httpCapture === undefined) return;
  await httpCapture.stop();
}
