import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {gzip} from 'node:zlib';

import {
  describeCommandMatcher as describeCommandMatcherText,
  describeShellCommandMatcher,
} from '@dynobox/evaluators';
import {
  type CoverageBundle,
  RUN_ARTIFACT_LIMITS,
  RUN_UPLOAD_LIMITS,
  RUN_UPLOAD_SCHEMA_VERSION,
  type RunUploadAssertionDefinitionV2,
  type RunUploadAssertionDisplayChildV2,
  type RunUploadAssertionDisplayV2,
  type RunUploadAssertionEvidenceV2,
  type RunUploadAssertionV2,
  type RunUploadDynoV8,
  runUploadGitRepositorySchema,
  type RunUploadGitV6,
  type RunUploadJobConversationV7,
  type RunUploadJobHttpV8,
  type RunUploadJobMcpV5,
  type RunUploadJobRef,
  type RunUploadJobV8,
  type RunUploadV8 as RunUploadPayloadV8,
  RunUploadV8,
} from '@dynobox/run-schema';
import type {
  LocalRunnerJob,
  LocalRunnerResult,
  ToolEvent,
  TurnTranscript,
} from '@dynobox/runner-local';
import type {TextMatcher} from '@dynobox/sdk';
import type {IrAssertion} from '@dynobox/sdk/ir';

import {assertionByIdForJobs} from '../jobs.js';
import {
  describeAssertion,
  describeExpectation,
  describeToolEvent,
  isObservedCommand,
  isShellToolEvent,
  webFetchArgs,
  webFetchPhrase,
} from '../render/describe.js';
import {
  anyOfBranchResults,
  anyOfMatchedBranch,
  assertionBranchWithId,
} from '../util/assertionBranch.js';
import {
  assertionResultEvidence,
  formatHttpEvent,
  isHttpEvent,
  isToolEvent,
} from '../util/evidence.js';
import {
  formatVerifyCommandResult,
  isVerifyCommandResult,
} from '../util/verifyCommandResult.js';
import {readPackageVersion} from '../util/version.js';
import {type AuthEnvironment, resolveAuthToken} from './auth.js';
import {resolveApiUrl} from './identityApi.js';

const execFileAsync = promisify(execFile);
const gzipAsync = promisify(gzip);
const RUN_UPLOAD_TIMEOUT_MS = 10_000;
const ARTIFACT_UPLOAD_TIMEOUT_MS = 60_000;
const TRANSCRIPT_UPLOAD_CONCURRENCY = 4;
const MAX_UNCOMPRESSED_TRANSCRIPT_BYTES = 50 * 1024 * 1024;

/**
 * One compiled dyno file's slice of the run. `jobs` must appear in the same
 * order they were executed so `results` can be re-aligned positionally.
 */
export type UploadRunDynoInput = {
  /** Path of the authored .dyno file relative to the working directory. */
  dynoPath: string;
  /** Authored config name, when the dyno declared one. */
  name: string | null;
  /** The thing being tested; groups dynos on the dashboard. */
  target: string;
  jobs: readonly LocalRunnerJob[];
};

export type UploadRunInput = {
  dynos: readonly UploadRunDynoInput[];
  /** One result per job, flattened across `dynos` in execution order. */
  results: readonly LocalRunnerResult[];
  runFailed: boolean;
  /** The path the CLI was pointed at (`dynobox run <inputPath>`). */
  inputPath: string;
  /** Upload gzipped raw harness transcripts after the run summary is saved. */
  uploadTranscripts?: boolean;
  coverageBundle?: CoverageBundle;
  env?: AuthEnvironment;
  writeStderr: (value: string) => void;
};

export async function uploadRun(input: UploadRunInput): Promise<void> {
  const customUploadUrl = resolveCustomUploadUrl(input.env);
  const token =
    customUploadUrl === null
      ? resolveAuthToken(input.env === undefined ? {} : {env: input.env})
      : null;
  if (customUploadUrl === null && token === null) {
    input.writeStderr(
      'warning: run was not saved; no Dynobox token found. Run `dynobox login` or set DYNOBOX_TOKEN.\n',
    );
    return;
  }

  const git = await collectGitMetadata();
  const payload = buildRunUploadPayload({
    dynos: input.dynos,
    results: input.results,
    runFailed: input.runFailed,
    inputPath: input.inputPath,
    git,
  });
  const payloadResult = RunUploadV8.safeParse(payload);
  if (!payloadResult.success) {
    input.writeStderr(
      `warning: could not save run; generated payload failed validation (${payloadResult.error.issues[0]?.path.join('.') || 'payload'}).\n`,
    );
    return;
  }

  let body: unknown;
  try {
    const response = await fetch(
      customUploadUrl ?? `${resolveApiUrl(input.env)}/runs`,
      {
        body: JSON.stringify(payloadResult.data),
        headers: {
          ...(token === null ? {} : {authorization: `Bearer ${token}`}),
          'content-type': 'application/json',
        },
        method: 'POST',
        signal: AbortSignal.timeout(RUN_UPLOAD_TIMEOUT_MS),
      },
    );

    if (!response.ok) {
      const message = await readErrorMessage(response);
      input.writeStderr(
        `warning: could not save run; API returned HTTP ${response.status}${message === null ? '' : ` (${message})`}.\n`,
      );
      return;
    }

    body = await response.json().catch(() => null);
    const url = readResponseUrl(body);
    input.writeStderr(url === null ? 'Saved run.\n' : `Saved run: ${url}\n`);
  } catch {
    input.writeStderr('warning: could not save run; upload request failed.\n');
    return;
  }

  if (input.uploadTranscripts === true && token !== null) {
    await uploadJobTranscripts({
      apiUrl: resolveApiUrl(input.env),
      body,
      dynos: input.dynos,
      results: input.results,
      token,
      writeStderr: input.writeStderr,
    });
  }

  if (input.coverageBundle !== undefined && token !== null) {
    await uploadRunCoverage({
      apiUrl: resolveApiUrl(input.env),
      body,
      coverageBundle: input.coverageBundle,
      token,
      writeStderr: input.writeStderr,
    });
  }
}

export function buildRunUploadPayload(input: {
  dynos: readonly UploadRunDynoInput[];
  results: readonly LocalRunnerResult[];
  runFailed?: boolean;
  inputPath: string;
  git: RunUploadGitV6 | null;
}): RunUploadPayloadV8 {
  const allJobs = input.dynos.flatMap((dyno) => dyno.jobs);
  if (input.results.length !== allJobs.length) {
    throw new Error(
      `Expected ${allJobs.length} runner results for upload, but received ${input.results.length}.`,
    );
  }
  let offset = 0;
  const dynos = input.dynos.map((dyno) => {
    const results = input.results.slice(offset, offset + dyno.jobs.length);
    offset += dyno.jobs.length;
    return buildRunUploadDyno(dyno, results);
  });

  const failed = dynos.reduce((count, dyno) => count + dyno.totals.failed, 0);
  return {
    schemaVersion: RUN_UPLOAD_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    cliVersion: readPackageVersion(),
    gitHash: input.git?.commit ?? null,
    git: input.git,
    inputPath: truncate(input.inputPath, RUN_UPLOAD_LIMITS.inputPathLength),
    status: input.runFailed === true || failed > 0 ? 'failed' : 'passed',
    totals: {
      jobs: dynos.reduce((count, dyno) => count + dyno.totals.jobs, 0),
      passed: dynos.reduce((count, dyno) => count + dyno.totals.passed, 0),
      failed,
      warnings: dynos.reduce((count, dyno) => count + dyno.totals.warnings, 0),
      durationMs: dynos.reduce(
        (total, dyno) => total + dyno.totals.durationMs,
        0,
      ),
    },
    dynos,
  };
}

function buildRunUploadDyno(
  dyno: UploadRunDynoInput,
  results: readonly LocalRunnerResult[],
): RunUploadDynoV8 {
  const jobs = dyno.jobs.map((job, index) => {
    const result = results[index]!;
    return buildRunUploadJob(job, result);
  });
  const failed = jobs.filter((job) => !job.passed).length;

  return {
    dynoPath: truncate(dyno.dynoPath, RUN_UPLOAD_LIMITS.dynoPathLength),
    name:
      dyno.name === null
        ? null
        : truncate(dyno.name, RUN_UPLOAD_LIMITS.dynoNameLength),
    target: truncate(dyno.target, RUN_UPLOAD_LIMITS.targetLength),
    status: failed > 0 ? 'failed' : 'passed',
    totals: {
      jobs: jobs.length,
      passed: jobs.length - failed,
      failed,
      warnings: jobs.reduce((count, job) => count + job.warnings.length, 0),
      durationMs: durationMs(
        results.reduce((total, result) => total + result.timing.totalMs, 0),
      ),
    },
    jobs,
  };
}

export function resolveCustomUploadUrl(
  env: AuthEnvironment = process.env,
): string | null {
  const value = env.DYNOBOX_UPLOAD_URL?.trim();
  return value === undefined || value.length === 0 ? null : value;
}

export async function collectGitMetadata(
  cwd: string = process.cwd(),
): Promise<RunUploadGitV6 | null> {
  if (
    (await readGitValue(['rev-parse', '--is-inside-work-tree'], cwd)) !== 'true'
  ) {
    return null;
  }

  const [commit, branch, userName, userEmail, status, remote] =
    await Promise.all([
      readGitValue(['rev-parse', 'HEAD'], cwd),
      readGitValue(['branch', '--show-current'], cwd),
      readGitValue(['config', '--get', 'user.name'], cwd),
      readGitValue(['config', '--get', 'user.email'], cwd),
      readGitValue(['status', '--porcelain'], cwd, true),
      readGitValue(['remote', 'get-url', 'origin'], cwd),
    ]);

  return {
    commit: truncateNullable(commit, RUN_UPLOAD_LIMITS.gitHashLength),
    branch: truncateNullable(branch, RUN_UPLOAD_LIMITS.gitBranchLength),
    userName: truncateNullable(userName, RUN_UPLOAD_LIMITS.gitUserNameLength),
    userEmail: truncateNullable(
      userEmail,
      RUN_UPLOAD_LIMITS.gitUserEmailLength,
    ),
    dirty: status === null ? null : status.length > 0,
    repository: remote === null ? null : normalizeGitRemote(remote),
  };
}

/**
 * The `origin` remote as `host/owner/repo`, for example
 * `github.com/dynobox/dynobox`. The result never has the scheme, user name,
 * password or token, port, or `.git` suffix of the remote URL. Local paths
 * and URLs that do not parse give null.
 */
export function normalizeGitRemote(remote: string): string | null {
  const value = remote.trim();
  let host: string;
  let path: string;
  if (value.includes('://')) {
    try {
      const url = new URL(value);
      if (url.protocol === 'file:') return null;
      host = url.hostname;
      path = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
  } else {
    // scp-like syntax: `[user@]host:owner/repo.git`. A one-letter host is a
    // Windows drive, so a local path.
    const match = /^(?:[^@/]+@)?([^:/]{2,}):(.+)$/.exec(value);
    if (match === null) return null;
    host = match[1]!;
    path = match[2]!;
  }

  const segments = path
    .replace(/\.git\/?$/, '')
    .split('/')
    .filter((segment) => segment.length > 0);
  const repository = [host.toLowerCase(), ...segments].join('/');
  return segments.length >= 2 &&
    runUploadGitRepositorySchema.safeParse(repository).success
    ? repository
    : null;
}

async function readGitValue(
  args: string[],
  cwd: string,
  preserveEmpty = false,
): Promise<string | null> {
  try {
    const {stdout} = await execFileAsync('git', args, {cwd});
    const value = stdout.trim();
    return value.length === 0 && !preserveEmpty ? null : value;
  } catch {
    return null;
  }
}

function truncateNullable(
  value: string | null,
  maxLength: number,
): string | null {
  return value === null ? null : truncate(value, maxLength);
}

function buildRunUploadJob(
  job: LocalRunnerJob,
  result: LocalRunnerResult,
): RunUploadJobV8 {
  const assertionById = assertionByIdForJobs([job]);
  return {
    jobId: truncate(result.jobId, RUN_UPLOAD_LIMITS.scenarioIdLength),
    scenario: {
      id: truncate(job.scenario.id, RUN_UPLOAD_LIMITS.scenarioIdLength),
      name: truncate(job.scenario.name, RUN_UPLOAD_LIMITS.scenarioNameLength),
    },
    harness: {
      id: truncate(result.harness, RUN_UPLOAD_LIMITS.harnessIdLength),
      model:
        result.model === undefined
          ? null
          : truncate(result.model, RUN_UPLOAD_LIMITS.modelLength),
      version:
        result.harnessVersion === undefined || result.harnessVersion === null
          ? null
          : truncate(
              result.harnessVersion,
              RUN_UPLOAD_LIMITS.harnessVersionLength,
            ),
    },
    iteration: result.iteration + 1,
    status: result.status,
    passed: result.passed,
    durationMs: durationMs(result.timing.totalMs),
    assertions: result.assertionResults.map((assertion) => {
      const source = assertionById.get(assertion.assertionId);
      return compactAssertion({
        assertionId: assertion.assertionId,
        type: assertion.type,
        message: assertion.message,
        passed: assertion.passed,
        result,
        source,
      });
    }),
    diagnostics: result.diagnostics
      .map((diagnostic) => diagnostic.trim())
      .filter((diagnostic) => diagnostic.length > 0)
      .slice(0, RUN_UPLOAD_LIMITS.diagnosticsPerJob)
      .map((diagnostic) =>
        truncate(diagnostic, RUN_UPLOAD_LIMITS.diagnosticLength),
      ),
    warnings: result.warnings
      .slice(0, RUN_UPLOAD_LIMITS.warningsPerJob)
      .map((warning) =>
        truncate(warning.message, RUN_UPLOAD_LIMITS.warningLength),
      ),
    ...(result.mcp === undefined ? {} : {mcp: jobMcpSummary(result.mcp)}),
    ...(job.scenario.user === undefined
      ? {}
      : {conversation: jobConversationSummary(job.scenario.user, result)}),
    ...(job.scenario.httpMocks === undefined
      ? {}
      : {http: jobHttpSummary(job.scenario.httpMocks, result)}),
  };
}

/** Who played the user and each turn's duration; never the messages. */
function jobConversationSummary(
  user: NonNullable<LocalRunnerJob['scenario']['user']>,
  result: LocalRunnerResult,
): RunUploadJobConversationV7 {
  return {
    user:
      'replies' in user
        ? {kind: 'scripted'}
        : {
            kind: 'persona',
            harness: truncate(user.harness, RUN_UPLOAD_LIMITS.harnessIdLength),
            model:
              user.model === undefined
                ? null
                : truncate(user.model, RUN_UPLOAD_LIMITS.modelLength),
          },
    maxTurns: 'replies' in user ? user.replies.length + 1 : user.maxTurns,
    turns: (result.turns ?? [])
      .slice(0, RUN_UPLOAD_LIMITS.conversationTurns)
      .map((turn) => ({durationMs: durationMs(turn.durationMs)})),
  };
}

/** The requests that HTTP mocks answered: the path, never the query or body. */
function jobHttpSummary(
  httpMocks: NonNullable<LocalRunnerJob['scenario']['httpMocks']>,
  result: LocalRunnerResult,
): RunUploadJobHttpV8 {
  const calls = result.httpEvents.filter((event) => event.mocked === true);
  return {
    hosts: Object.keys(httpMocks)
      .slice(0, RUN_UPLOAD_LIMITS.httpHostsPerJob)
      .map((host) => truncate(host, RUN_UPLOAD_LIMITS.httpHostLength)),
    callCount: calls.length,
    calls: calls
      .slice(0, RUN_UPLOAD_LIMITS.httpCallsPerJob)
      .map((event, index) => ({
        sequence: index + 1,
        method: truncate(event.method, RUN_UPLOAD_LIMITS.httpMethodLength),
        host: truncate(event.host, RUN_UPLOAD_LIMITS.httpHostLength),
        path: truncate(
          new URL(event.url).pathname,
          RUN_UPLOAD_LIMITS.httpPathLength,
        ),
        status: event.status ?? null,
      })),
  };
}

function jobMcpSummary(
  mcp: NonNullable<LocalRunnerResult['mcp']>,
): RunUploadJobMcpV5 {
  return {
    ready: mcp.ready,
    finalized: mcp.finalized,
    failures: [...new Set(mcp.failures)]
      .slice(0, RUN_UPLOAD_LIMITS.mcpFailuresPerJob)
      .map((failure) => truncate(failure, RUN_UPLOAD_LIMITS.mcpCodeLength)),
    callCount: mcp.calls.length,
    calls: mcp.calls
      .slice(0, RUN_UPLOAD_LIMITS.mcpCallsPerJob)
      .map(({sequence, server, tool, category}) => ({
        sequence,
        server: truncate(server, RUN_UPLOAD_LIMITS.mcpNameLength),
        tool: truncate(tool, RUN_UPLOAD_LIMITS.mcpNameLength),
        category: truncate(category, RUN_UPLOAD_LIMITS.mcpCodeLength),
      })),
  };
}

function compactAssertion(input: {
  assertionId: string;
  type: string;
  message: string;
  passed: boolean;
  result: LocalRunnerResult;
  source: IrAssertion | undefined;
}): RunUploadAssertionV2 {
  return {
    assertionId: truncate(
      input.assertionId,
      RUN_UPLOAD_LIMITS.assertionIdLength,
    ),
    label: truncate(
      assertionLabel(input.source, input.type),
      RUN_UPLOAD_LIMITS.assertionLabelLength,
    ),
    type: truncate(input.type, RUN_UPLOAD_LIMITS.assertionTypeLength),
    passed: input.passed,
    message: truncate(input.message, RUN_UPLOAD_LIMITS.assertionMessageLength),
    ...(input.source === undefined
      ? {}
      : {
          definition: assertionDefinition(input.source),
          display: assertionDisplay(input.source, input.result, input.message),
        }),
    evidence: assertionEvidence(
      input.result,
      input.assertionId,
      input.source,
      input.passed,
    ),
  };
}

function assertionLabel(
  assertion: IrAssertion | undefined,
  fallbackType: string,
): string {
  if (assertion === undefined) return fallbackType;
  const description = describeAssertion(assertion);
  return assertion.label === undefined
    ? description
    : `${assertion.label}  ${description}`;
}

function assertionDefinition(
  assertion: IrAssertion,
): RunUploadAssertionDefinitionV2 {
  const base = {type: assertion.type};
  if (assertion.type === 'tool.called' || assertion.type === 'tool.notCalled') {
    return {
      ...base,
      tool: assertion.tool,
      ...matcherDefinition(assertion),
      ...pathDefinition(assertion),
    };
  }
  if (
    assertion.type === 'command.called' ||
    assertion.type === 'command.notCalled'
  ) {
    return {
      ...base,
      executable: assertion.executable,
      ...commandMatcherDefinition(assertion),
    };
  }
  if (assertion.type === 'sequence.inOrder') {
    return {
      ...base,
      steps: assertion.steps.map(sequenceStepDefinition),
    };
  }
  if (assertion.type === 'anyOf') {
    return {
      ...base,
      steps: assertion.steps.map(assertionNodeDefinition),
    };
  }
  if (assertion.type === 'http.called') {
    return {
      ...base,
      endpointId: assertion.endpointId,
      ...(assertion.status === undefined ? {} : {status: assertion.status}),
    };
  }
  if (assertion.type === 'http.notCalled') {
    return {...base, endpointId: assertion.endpointId};
  }
  if (assertion.type === 'mcp.called' || assertion.type === 'mcp.notCalled') {
    return {...base, server: assertion.server, tool: assertion.tool};
  }
  if (assertion.type === 'skill.referenced') {
    return {...base, skill: assertion.skill};
  }
  if (assertion.type === 'verify.command') {
    return {
      ...base,
      command: truncateDetail(assertion.command),
      ...(assertion.exitCode === undefined
        ? {}
        : {exitCode: assertion.exitCode}),
      ...(assertion.stdout === undefined
        ? {}
        : {stdout: textMatcherUploadValue(assertion.stdout)}),
      ...(assertion.stderr === undefined
        ? {}
        : {stderr: textMatcherUploadValue(assertion.stderr)}),
    };
  }
  if (
    assertion.type === 'artifact.exists' ||
    assertion.type === 'artifact.notExists' ||
    assertion.type === 'artifact.unchanged'
  ) {
    return {...base, path: truncateDetail(assertion.path)};
  }
  if (assertion.type === 'artifact.contains') {
    return {
      ...base,
      path: truncateDetail(assertion.path),
      text: truncateDetail(assertion.text),
    };
  }
  if (
    assertion.type === 'transcript.contains' ||
    assertion.type === 'finalMessage.contains'
  ) {
    return {...base, text: truncateDetail(assertion.text)};
  }
  if (assertion.type === 'transcript.notContains') {
    // Text is treated as a secret; omit it from uploaded assertion definitions.
    return base;
  }
  return base;
}

function assertionNodeDefinition(
  assertion: Extract<IrAssertion, {type: 'anyOf'}>['steps'][number],
): RunUploadAssertionDefinitionV2 {
  return assertionDefinition(assertionBranchWithId(assertion));
}

function sequenceStepDefinition(
  step: Extract<IrAssertion, {type: 'sequence.inOrder'}>['steps'][number],
): NonNullable<RunUploadAssertionDefinitionV2['steps']>[number] {
  return step.type === 'tool.called'
    ? {
        type: step.type,
        tool: step.tool,
        ...matcherDefinition(step),
        ...pathDefinition(step),
      }
    : {
        type: step.type,
        executable: step.executable,
        ...commandMatcherDefinition(step),
      };
}

function assertionDisplay(
  assertion: IrAssertion,
  result: LocalRunnerResult,
  fallbackObserved: string,
): RunUploadAssertionDisplayV2 {
  const evidence = assertionResultEvidence(
    result.assertionResults,
    assertion.id,
  );
  return {
    title: truncateDetail(assertionLabel(assertion, assertion.type)),
    expectation: truncateDetail(describeExpectation(assertion)),
    observed: truncateNullableDetail(
      observedAssertionSummary(assertion, result, fallbackObserved),
    ),
    children: assertionChildren(assertion, evidence),
  };
}

function assertionChildren(
  assertion: IrAssertion,
  evidence: unknown,
): RunUploadAssertionDisplayChildV2[] {
  if (assertion.type === 'sequence.inOrder') {
    return sequenceChildren(assertion, evidence);
  }
  if (assertion.type === 'anyOf') {
    return anyOfChildren(assertion, evidence);
  }
  return [];
}

function sequenceChildren(
  assertion: Extract<IrAssertion, {type: 'sequence.inOrder'}>,
  evidence: unknown,
): RunUploadAssertionDisplayChildV2[] {
  const matchedCount = Array.isArray(evidence) ? evidence.length : undefined;
  return assertion.steps.map((step, index) => {
    const passed =
      matchedCount === undefined
        ? null
        : index < matchedCount
          ? true
          : index === matchedCount
            ? false
            : null;
    return {
      index: index + 1,
      type: step.type,
      title: truncateDetail(describeToolStep(step)),
      expectation: truncateDetail(describeToolStepExpectation(step)),
      observed: null,
      passed,
    };
  });
}

function anyOfChildren(
  assertion: Extract<IrAssertion, {type: 'anyOf'}>,
  evidence: unknown,
): RunUploadAssertionDisplayChildV2[] {
  const branchResults = anyOfBranchResults(evidence);
  return assertion.steps.map((step, index) => {
    const branch = stepWithId(step);
    const result = branchResults?.[index];
    return {
      index: index + 1,
      type: branch.type,
      title: truncateDetail(describeAssertion(branch)),
      expectation: truncateDetail(describeExpectation(branch)),
      observed: truncateNullableDetail(result?.message ?? null),
      passed: result?.passed ?? null,
    };
  });
}

function assertionEvidence(
  result: LocalRunnerResult,
  assertionId: string,
  assertion: IrAssertion | undefined,
  passed: boolean,
): RunUploadAssertionEvidenceV2 {
  const evidence = assertionResultEvidence(
    result.assertionResults,
    assertionId,
  );
  const matches =
    assertion?.type === 'command.called' && !passed
      ? []
      : evidenceMatches(evidence);
  const matchedBranchIndex =
    passed && assertion?.type === 'anyOf'
      ? anyOfMatchedBranch(evidence)
      : undefined;
  return {
    /** Agent tool calls only; mock and HTTP records restate those calls. */
    observedCount: result.harnessResult?.toolEvents.length ?? 0,
    ...(matches.length === 0 ? {} : {matchedCount: matches.length}),
    ...(matchedBranchIndex === undefined ? {} : {matchedBranchIndex}),
    observedKinds: observedKinds(result),
    ...(matches.length === 0 ? {} : {matches}),
  };
}

function evidenceMatches(evidence: unknown): string[] {
  const values = Array.isArray(evidence) ? evidence : [evidence];
  return values.flatMap((value) => {
    if (isToolEvent(value)) return [uploadedToolEvent(value)];
    if (isHttpEvent(value)) return [truncateDetail(formatHttpEvent(value))];
    if (isObservedCommand(value)) {
      return [truncateDetail([value.executable, ...value.argv].join(' '))];
    }
    if (isVerifyCommandResult(value)) {
      return [truncateDetail(formatVerifyCommandResult(value))];
    }
    return [];
  });
}

function uploadedToolEvent(event: ToolEvent): string {
  if (!isShellToolEvent(event)) return truncateDetail(describeToolEvent(event));
  const command = event.command.replace(/\s+/g, ' ').trim();
  return truncateDetail(`${event.rawName}: ${command}`);
}

function observedKinds(result: LocalRunnerResult): string[] {
  return [
    ...new Set([
      ...(result.harnessResult?.toolEvents.map((event) => event.kind) ?? []),
      ...result.httpEvents.map((event) => `http:${event.method}`),
      ...(result.harnessCliMockCallCount > 0 ? ['cli-mock'] : []),
    ]),
  ]
    .slice(0, RUN_UPLOAD_LIMITS.evidenceItems)
    .map((kind) => truncate(kind, RUN_UPLOAD_LIMITS.assertionTypeLength));
}

function observedAssertionSummary(
  assertion: IrAssertion,
  result: LocalRunnerResult,
  fallback: string,
): string {
  if (assertion.type === 'command.called') {
    const evidence = assertionResultEvidence(
      result.assertionResults,
      assertion.id,
    );
    if (Array.isArray(evidence) && evidence.every(isObservedCommand)) {
      return evidence.length === 0
        ? 'no commands observed'
        : evidence
            .map((command, index) =>
              truncateDetail(
                `${index + 1}. ${[command.executable, ...command.argv].join(' ')}`,
              ),
            )
            .join('\n');
    }
  }

  if (assertion.type === 'sequence.inOrder') {
    const evidence = assertionResultEvidence(
      result.assertionResults,
      assertion.id,
    );
    if (Array.isArray(evidence)) {
      return `matched ${evidence.length} of ${assertion.steps.length} ordered steps`;
    }
  }

  if (assertion.type === 'anyOf') {
    const evidence = assertionResultEvidence(
      result.assertionResults,
      assertion.id,
    );
    const matchedBranch = anyOfMatchedBranch(evidence);
    if (matchedBranch !== undefined) return `matched branch #${matchedBranch}`;
    const branchResults = anyOfBranchResults(evidence);
    if (branchResults !== undefined) {
      return `0 of ${branchResults.length} branches matched`;
    }
  }

  if (assertion.type === 'verify.command') {
    const evidence = assertionResultEvidence(
      result.assertionResults,
      assertion.id,
    );
    if (isVerifyCommandResult(evidence)) {
      return formatVerifyCommandResult(evidence);
    }
  }
  return fallback;
}

function stepWithId(
  assertion: Extract<IrAssertion, {type: 'anyOf'}>['steps'][number],
): IrAssertion {
  return assertionBranchWithId(assertion);
}

function matcherDefinition(assertion: {
  command?: Extract<
    IrAssertion,
    {type: 'tool.called'} | {type: 'tool.notCalled'}
  >['command'];
}) {
  if (assertion.command === undefined) return {};
  if ('equals' in assertion.command) {
    return {command: {equals: truncateDetail(assertion.command.equals)}};
  }
  if ('includes' in assertion.command) {
    return {command: {includes: truncateDetail(assertion.command.includes)}};
  }
  if ('startsWith' in assertion.command) {
    return {
      command: {startsWith: truncateDetail(assertion.command.startsWith)},
    };
  }
  return {command: {matches: truncateDetail(assertion.command.matches)}};
}

function textMatcherUploadValue(matcher: TextMatcher) {
  if ('equals' in matcher) return {equals: truncateDetail(matcher.equals)};
  if ('includes' in matcher)
    return {includes: truncateDetail(matcher.includes)};
  if ('startsWith' in matcher) {
    return {startsWith: truncateDetail(matcher.startsWith)};
  }
  return {matches: truncateDetail(matcher.matches)};
}

function pathDefinition(assertion: {path?: string | undefined}) {
  return assertion.path === undefined
    ? {}
    : {path: truncateDetail(assertion.path)};
}

function commandMatcherDefinition(assertion: {
  command?: Extract<
    IrAssertion,
    {type: 'command.called'} | {type: 'command.notCalled'}
  >['command'];
}) {
  if (assertion.command === undefined) return {};
  return {
    command: {
      ...(assertion.command.args === undefined
        ? {}
        : {args: assertion.command.args.map(truncateDetail)}),
      ...(assertion.command.argsInOrder === undefined
        ? {}
        : {argsInOrder: assertion.command.argsInOrder.map(truncateDetail)}),
      ...(assertion.command.argsMatching === undefined
        ? {}
        : {
            argsMatching: assertion.command.argsMatching.map((pattern) => ({
              source: truncateDetail(pattern.source),
              flags: pattern.flags,
            })),
          }),
      ...(assertion.command.originalIncludes === undefined
        ? {}
        : {
            originalIncludes: truncateDetail(
              assertion.command.originalIncludes,
            ),
          }),
      ...(assertion.command.originalMatches === undefined
        ? {}
        : {
            originalMatches: {
              source: truncateDetail(assertion.command.originalMatches.source),
              flags: assertion.command.originalMatches.flags,
            },
          }),
    },
  };
}

function describeToolStep(
  step: Extract<IrAssertion, {type: 'sequence.inOrder'}>['steps'][number],
): string {
  if (step.type === 'command.called') {
    if (step.command === undefined) return `command.called(${step.executable})`;
    return `command.called(${step.executable}, ${describeCommandMatcher(step.command)})`;
  }
  if (step.path !== undefined) {
    return `tool.called(${step.tool}, path: ${step.path})`;
  }
  const webFetch = webFetchArgs(step);
  if (webFetch !== undefined) return `tool.called(${step.tool}, ${webFetch})`;
  if (step.command === undefined) return `tool.called(${step.tool})`;
  return `tool.called(${step.tool}, ${describeMatcher(step.command)})`;
}

function describeToolStepExpectation(
  step: Extract<IrAssertion, {type: 'sequence.inOrder'}>['steps'][number],
): string {
  if (step.type === 'command.called') {
    if (step.command === undefined) return `${step.executable} command`;
    return `${step.executable} command with ${describeCommandMatcher(step.command)}`;
  }
  if (step.path !== undefined) {
    return `${step.tool} tool call for path "${step.path}"`;
  }
  const webFetch = webFetchPhrase(step);
  if (webFetch !== undefined) return `${step.tool} tool call ${webFetch}`;
  if (step.command === undefined) return `${step.tool} tool call`;
  return describeMatcherExpectation(step.command);
}

function describeMatcher(
  matcher: Extract<IrAssertion, {type: 'tool.called'}>['command'],
): string {
  if (matcher === undefined) return '';
  return describeShellCommandMatcher(matcher, {style: 'compact'});
}

function describeMatcherExpectation(
  matcher: Extract<IrAssertion, {type: 'tool.called'}>['command'],
): string {
  if (matcher === undefined) return '';
  return describeShellCommandMatcher(matcher, {style: 'expectation'});
}

function describeCommandMatcher(
  matcher: NonNullable<
    Extract<IrAssertion, {type: 'command.called'}>['command']
  >,
): string {
  return describeCommandMatcherText(matcher, {style: 'compact'});
}

function truncateDetail(value: string): string {
  return truncate(value, RUN_UPLOAD_LIMITS.assertionDetailLength);
}

function truncateNullableDetail(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : truncateDetail(trimmed);
}

function durationMs(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value));
}

type TranscriptCandidate = {
  dynoPath: string;
  jobId: string;
  jobLabel: string;
  transcript: string;
};

type TranscriptUploadTask = {
  jobLabel: string;
  serverJobId: string;
  transcript: string;
};

type ServerJobRefLookup = string | 'duplicate';

async function uploadJobTranscripts(input: {
  apiUrl: string;
  body: unknown;
  dynos: readonly UploadRunDynoInput[];
  results: readonly LocalRunnerResult[];
  token: string;
  writeStderr: (value: string) => void;
}): Promise<void> {
  const candidates: TranscriptCandidate[] = [];
  const localKeyCounts = new Map<string, Map<string, number>>();
  let offset = 0;
  for (const dyno of input.dynos) {
    const dynoPath = truncate(dyno.dynoPath, RUN_UPLOAD_LIMITS.dynoPathLength);
    let countsForDyno = localKeyCounts.get(dynoPath);
    if (countsForDyno === undefined) {
      countsForDyno = new Map<string, number>();
      localKeyCounts.set(dynoPath, countsForDyno);
    }

    for (const job of dyno.jobs) {
      const result = input.results[offset]!;
      offset += 1;
      const jobId = truncate(result.jobId, RUN_UPLOAD_LIMITS.scenarioIdLength);
      countsForDyno.set(jobId, (countsForDyno.get(jobId) ?? 0) + 1);

      const transcript = uploadTranscript(result);
      if (transcript === undefined) {
        continue;
      }

      const jobLabel = `${job.scenario.name} (${result.harness}, iter ${result.iteration + 1})`;
      candidates.push({dynoPath, jobId, jobLabel, transcript});
    }
  }

  if (candidates.length === 0) {
    return;
  }

  const runId = readResponseId(input.body);
  const jobRefs = readResponseJobs(input.body);
  if (runId === null || jobRefs.length === 0) {
    input.writeStderr(
      'warning: could not upload transcripts; API did not return job IDs.\n',
    );
    return;
  }

  const serverJobIdsByDyno = indexServerJobIds(jobRefs);
  const tasks: TranscriptUploadTask[] = [];
  for (const candidate of candidates) {
    const localCount =
      localKeyCounts.get(candidate.dynoPath)?.get(candidate.jobId) ?? 0;
    const serverJobId = serverJobIdsByDyno
      .get(candidate.dynoPath)
      ?.get(candidate.jobId);
    if (localCount > 1 || serverJobId === 'duplicate') {
      input.writeStderr(
        `warning: skipped transcript for ${candidate.jobLabel}; duplicate local job ID in run.\n`,
      );
      continue;
    }
    if (serverJobId === undefined) {
      input.writeStderr(
        `warning: could not upload transcript for ${candidate.jobLabel}; API did not return a matching job ID.\n`,
      );
      continue;
    }

    tasks.push({
      jobLabel: candidate.jobLabel,
      serverJobId,
      transcript: candidate.transcript,
    });
  }

  const uploaded = await runWithConcurrency(
    tasks,
    TRANSCRIPT_UPLOAD_CONCURRENCY,
    (task) =>
      uploadSingleTranscript({
        apiUrl: input.apiUrl,
        runId,
        task,
        token: input.token,
        writeStderr: input.writeStderr,
      }),
  );

  const noun = candidates.length === 1 ? 'transcript' : 'transcripts';
  input.writeStderr(
    uploaded === candidates.length
      ? `Uploaded ${uploaded} ${noun}.\n`
      : `Uploaded ${uploaded} of ${candidates.length} ${noun}.\n`,
  );
}

function withTurnMarkers(turns: readonly TurnTranscript[]): string {
  return turns
    .map((turn, index) => {
      const marker = JSON.stringify({
        type: 'dynobox.turn',
        turn: index + 1,
        prompt: turn.prompt,
      });
      const output = turn.transcript.replace(/\r?\n$/, '');
      return output === '' ? `${marker}\n` : `${marker}\n${output}\n`;
    })
    .join('');
}

/**
 * The transcript to upload: each turn's raw output after a marker line with
 * its prompt, since most harness streams leave the prompt out. Results
 * without turns fall back to the joined transcript.
 */
function uploadTranscript(result: LocalRunnerResult): string | undefined {
  const turns = result.transcriptTurns;
  if (turns !== undefined && turns.some((turn) => turn.transcript !== '')) {
    return withTurnMarkers(turns);
  }
  const transcript =
    result.harnessResult?.transcript || result.harnessOutput?.stdout;
  return transcript === undefined || transcript.length === 0
    ? undefined
    : transcript;
}

async function uploadSingleTranscript(input: {
  apiUrl: string;
  runId: string;
  task: TranscriptUploadTask;
  token: string;
  writeStderr: (value: string) => void;
}): Promise<boolean> {
  const uncompressedBytes = Buffer.byteLength(input.task.transcript, 'utf8');
  if (uncompressedBytes > MAX_UNCOMPRESSED_TRANSCRIPT_BYTES) {
    input.writeStderr(
      `warning: skipped transcript for ${input.task.jobLabel}; transcript exceeds uncompressed size limit.\n`,
    );
    return false;
  }

  const url = `${input.apiUrl}/runs/${encodeURIComponent(input.runId)}/jobs/${encodeURIComponent(input.task.serverJobId)}/artifacts/raw_transcript`;
  try {
    const compressed = await gzipAsync(
      Buffer.from(input.task.transcript, 'utf8'),
    );
    if (compressed.byteLength > RUN_ARTIFACT_LIMITS.maxCompressedBytes) {
      input.writeStderr(
        `warning: skipped transcript for ${input.task.jobLabel}; compressed size exceeds limit.\n`,
      );
      return false;
    }

    const response = await fetch(url, {
      body: compressed,
      headers: {
        authorization: `Bearer ${input.token}`,
        'content-encoding': 'gzip',
        'content-type': 'application/x-ndjson',
      },
      method: 'PUT',
      signal: AbortSignal.timeout(ARTIFACT_UPLOAD_TIMEOUT_MS),
    });

    if (!response.ok) {
      const message = await readErrorMessage(response);
      input.writeStderr(
        `warning: could not upload transcript for ${input.task.jobLabel}; API returned HTTP ${response.status}${message === null ? '' : ` (${message})`}.\n`,
      );
      return false;
    }

    return true;
  } catch {
    input.writeStderr(
      `warning: could not upload transcript for ${input.task.jobLabel}; upload request failed.\n`,
    );
    return false;
  }
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<boolean>,
): Promise<number> {
  let nextIndex = 0;
  let succeeded = 0;
  const workerCount = Math.min(limit, items.length);

  await Promise.all(
    Array.from({length: workerCount}, async () => {
      for (;;) {
        const index = nextIndex;
        if (index >= items.length) return;
        nextIndex += 1;
        if (await worker(items[index]!)) {
          succeeded += 1;
        }
      }
    }),
  );

  return succeeded;
}

function indexServerJobIds(
  jobRefs: readonly RunUploadJobRef[],
): Map<string, Map<string, ServerJobRefLookup>> {
  const byDyno = new Map<string, Map<string, ServerJobRefLookup>>();
  for (const ref of jobRefs) {
    let byJobId = byDyno.get(ref.dynoPath);
    if (byJobId === undefined) {
      byJobId = new Map<string, ServerJobRefLookup>();
      byDyno.set(ref.dynoPath, byJobId);
    }
    byJobId.set(ref.jobId, byJobId.has(ref.jobId) ? 'duplicate' : ref.id);
  }
  return byDyno;
}

function readResponseId(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || !('id' in body)) {
    return null;
  }
  const id = body.id;
  return typeof id === 'string' && id.trim().length > 0 ? id : null;
}

function readResponseJobs(body: unknown): RunUploadJobRef[] {
  if (typeof body !== 'object' || body === null || !('jobs' in body)) {
    return [];
  }
  const jobs = body.jobs;
  if (!Array.isArray(jobs)) {
    return [];
  }
  const refs: RunUploadJobRef[] = [];
  for (const entry of jobs) {
    if (
      typeof entry === 'object' &&
      entry !== null &&
      'id' in entry &&
      'dynoPath' in entry &&
      'jobId' in entry &&
      typeof entry.id === 'string' &&
      typeof entry.dynoPath === 'string' &&
      typeof entry.jobId === 'string'
    ) {
      refs.push({
        dynoPath: entry.dynoPath,
        id: entry.id,
        jobId: entry.jobId,
      });
    }
  }
  return refs;
}

function readResponseUrl(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || !('url' in body)) {
    return null;
  }
  const url = body.url;
  return typeof url === 'string' && url.trim().length > 0 ? url : null;
}

async function readErrorMessage(response: Response): Promise<string | null> {
  const body = await response.json().catch(() => null);
  if (
    typeof body !== 'object' ||
    body === null ||
    !('error' in body) ||
    typeof body.error !== 'object' ||
    body.error === null
  ) {
    return null;
  }
  const error = body.error;
  if (
    typeof error !== 'object' ||
    error === null ||
    !('code' in error) ||
    !('message' in error)
  ) {
    return null;
  }
  const {code, message} = error;
  if (typeof code !== 'string' || typeof message !== 'string') return null;
  return `${code}: ${message}`;
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

async function uploadRunCoverage(input: {
  apiUrl: string;
  body: unknown;
  coverageBundle: CoverageBundle;
  token: string;
  writeStderr: (text: string) => void;
}): Promise<void> {
  const runId = readResponseId(input.body);
  if (runId === null) {
    input.writeStderr(
      'warning: could not upload coverage; run response did not include an id.\n',
    );
    return;
  }

  const url = `${input.apiUrl}/runs/${encodeURIComponent(runId)}/coverage`;
  try {
    const response = await fetch(url, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${input.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(input.coverageBundle),
      signal: AbortSignal.timeout(ARTIFACT_UPLOAD_TIMEOUT_MS),
    });

    if (!response.ok) {
      const message = await readErrorMessage(response);
      input.writeStderr(
        `warning: could not upload coverage; API returned HTTP ${response.status}${message === null ? '' : ` (${message})`}.\n`,
      );
      return;
    }

    input.writeStderr('Uploaded skill coverage.\n');
  } catch {
    input.writeStderr(
      'warning: could not upload coverage; upload request failed.\n',
    );
  }
}
