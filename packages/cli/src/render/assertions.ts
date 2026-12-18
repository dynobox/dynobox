/**
 * Per-assertion detail block, plus auxiliary observed-evidence lists shown
 * when relevant assertions fail (or in verbose/debug mode).
 */

import {
  type ArtifactInspection,
  type ArtifactUnchangedEvidence,
  extractObservedCommands,
  extractSkillFiles,
  formatRedactedTextLength,
  httpEventMatchesEndpoint,
  inspectArtifact,
  stringsFromUnknown,
  toolEventMatchesUrl,
} from '@dynobox/evaluators';
import type {
  HttpEvent,
  LocalRunnerResult,
  ToolEvent,
} from '@dynobox/runner-local';
import type {IrAssertion} from '@dynobox/sdk/ir';

import {
  colorStatus,
  dim,
  type RenderContext,
  symbol,
} from '../terminal/index.js';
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
import {
  describeAssertion,
  describeExpectation,
  isObservedCommand,
  isShellToolEvent,
  type ObservedCommandEvidence,
  webFetchPhrase,
} from './describe.js';

type SequenceEvidence = ToolEvent | ObservedCommandEvidence;

export type AssertionDetailsOptions = {
  /** Only render failed assertions (grouped default-mode rows). */
  failedOnly?: boolean;
  /** Prefix for each assertion line, e.g. `iter 2 ` in multi-iteration rows. */
  linePrefix?: string;
};

/**
 * Render the per-assertion checklist for a job. Failed assertions also show
 * `expected …` / `observed …` lines, and (when relevant) lists of shell
 * commands and skill instruction files the harness actually observed.
 */
export function renderAssertionDetails(
  result: LocalRunnerResult,
  assertionById: Map<string, IrAssertion>,
  ctx: RenderContext,
  options: AssertionDetailsOptions = {},
): string {
  if (result.assertionResults.length === 0) return '';

  const lines: string[] = [];
  const assertionResults =
    options.failedOnly === true
      ? result.assertionResults.filter(
          (assertionResult) => !assertionResult.passed,
        )
      : result.assertionResults;
  const linePrefix = options.linePrefix ?? '';
  for (const assertionResult of assertionResults) {
    const assertion = assertionById.get(assertionResult.assertionId);
    const status = assertionResult.passed ? 'pass' : 'fail';
    const label =
      assertion === undefined
        ? assertionResult.type
        : describeAssertionLabel(assertion);
    lines.push(
      `        ${linePrefix}${colorStatus(ctx, symbol(ctx, status), status)} ${label}\n`,
    );

    if (!assertionResult.passed && assertion !== undefined) {
      lines.push(`           expected  ${describeExpectation(assertion)}\n`);
      lines.push(
        `           observed  ${describeObservedFailure(
          assertion,
          result,
          assertionResult.message,
        )}\n`,
      );
    }
  }

  if (shouldShowObservedCommandSegments(result, assertionById, ctx)) {
    lines.push('\n        observed parsed commands during this run:\n');
    const commands = observedCommandSegments(
      result.harnessResult?.toolEvents ?? [],
    );
    if (commands.length === 0) {
      lines.push(`           ${dim(ctx, '(none)')}\n`);
    } else {
      for (const [index, command] of commands.entries()) {
        lines.push(
          `           ${index + 1}. ${dim(ctx, formatObservedCommand(command))}\n`,
        );
      }
    }
  }

  if (shouldShowObservedShellCommands(result, assertionById, ctx)) {
    lines.push('\n        observed shell commands during this run:\n');
    const shellCommands = observedShellCommands(
      result.harnessResult?.toolEvents ?? [],
    );
    if (shellCommands.length === 0) {
      lines.push(`           ${dim(ctx, '(none)')}\n`);
    } else {
      for (const [index, command] of shellCommands.entries()) {
        lines.push(`           ${index + 1}. ${dim(ctx, command)}\n`);
      }
    }
  }

  if (shouldShowObservedSkillFiles(result, assertionById, ctx)) {
    lines.push('\n        observed skill files during this run:\n');
    const skillFiles = observedSkillFiles(
      result.harnessResult?.toolEvents ?? [],
    );
    if (skillFiles.length === 0) {
      lines.push(`           ${dim(ctx, '(none)')}\n`);
    } else {
      for (const [index, skillFile] of skillFiles.entries()) {
        lines.push(`           ${index + 1}. ${dim(ctx, skillFile)}\n`);
      }
    }
  }

  return lines.join('');
}

function describeAssertionLabel(assertion: IrAssertion): string {
  const description = describeAssertion(assertion);
  return assertion.label === undefined
    ? description
    : `${assertion.label}  ${description}`;
}

function describeObservedFailure(
  assertion: IrAssertion,
  result: LocalRunnerResult,
  fallback: string,
): string {
  if (assertion.type === 'tool.called') {
    const events = result.harnessResult?.toolEvents ?? [];
    const sameKind = events.filter((event) => event.kind === assertion.tool);
    if (sameKind.length === 0)
      return `no ${assertion.tool} tool calls observed`;
    if (assertion.command !== undefined) {
      return `${formatCount(sameKind.length, `${assertion.tool} tool call`)} observed, none matching`;
    }
    if (assertion.path !== undefined) {
      return `${formatCount(sameKind.length, `${assertion.tool} tool call`)} observed, none for path "${assertion.path}"`;
    }
    const webFetch = webFetchPhrase(assertion);
    if (webFetch !== undefined) {
      const relevant =
        assertion.url === undefined
          ? sameKind
          : sameKind.filter((event) =>
              toolEventMatchesUrl(event, assertion.url!),
            );
      const statuses =
        assertion.status === undefined || relevant.length === 0
          ? ''
          : ` (observed statuses: ${[
              ...new Set(relevant.map((event) => event.status ?? 'unknown')),
            ].join(', ')})`;
      return `${formatCount(sameKind.length, `${assertion.tool} tool call`)} observed, none ${webFetch}${statuses}`;
    }
    return fallback;
  }

  if (assertion.type === 'tool.notCalled') {
    const evidence = toolEventEvidence(result, assertion.id);
    return evidence === undefined
      ? fallback
      : `matching ${formatToolEvent(evidence)}`;
  }

  if (assertion.type === 'command.called') {
    const observed = observedCommandArrayEvidence(result, assertion.id);
    if (observed === undefined || observed.length === 0) return fallback;
    return formatCommandCalledFailure(observed.length);
  }

  if (assertion.type === 'command.notCalled') {
    const evidence = assertionResultEvidence(
      result.assertionResults,
      assertion.id,
    );
    return isObservedCommand(evidence)
      ? `matching command: ${formatObservedCommand(evidence)}`
      : fallback;
  }

  if (assertion.type === 'sequence.inOrder') {
    const matched = sequenceEvidence(result, assertion.id);
    if (matched === undefined) return fallback;
    const last = matched.at(-1);
    const suffix =
      last === undefined
        ? ''
        : `; last matched ${formatSequenceEvidence(last)}`;
    return `matched ${matched.length} of ${assertion.steps.length} ordered steps${suffix}`;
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
      return formatAnyOfFailure(
        branchResults,
        assertion.steps,
        result.httpEvents,
      );
    }
  }

  if (assertion.type === 'skill.referenced') {
    return `no matching SKILL.md reference observed`;
  }

  if (assertion.type === 'verify.command') {
    const evidence = assertionResultEvidence(
      result.assertionResults,
      assertion.id,
    );
    return isVerifyCommandResult(evidence)
      ? formatVerifyCommandResult(evidence, formatTextExcerpt)
      : fallback;
  }

  if (assertion.type === 'http.called' || assertion.type === 'http.notCalled') {
    return describeHttpFailure(
      assertion,
      result.httpEvents,
      assertionResultEvidence(result.assertionResults, assertion.id),
      fallback,
    );
  }

  if (assertion.type === 'artifact.exists') {
    const artifact =
      artifactInspectionEvidence(result, assertion.id) ??
      inspectArtifact(assertion.path, result.workDir);
    return formatArtifactExists(artifact);
  }

  if (assertion.type === 'artifact.notExists') {
    const artifact =
      artifactInspectionEvidence(result, assertion.id) ??
      inspectArtifact(assertion.path, result.workDir);
    return formatArtifactNotExists(artifact);
  }

  if (assertion.type === 'artifact.contains') {
    const artifact =
      artifactInspectionEvidence(result, assertion.id) ??
      inspectArtifact(assertion.path, result.workDir);
    return formatArtifactContains(artifact);
  }

  if (assertion.type === 'artifact.unchanged') {
    const evidence = assertionResultEvidence(
      result.assertionResults,
      assertion.id,
    );
    return isArtifactUnchangedEvidence(evidence)
      ? formatArtifactUnchanged(evidence)
      : fallback;
  }

  if (assertion.type === 'finalMessage.contains') {
    const finalMessage = result.harnessResult?.finalMessage;
    return finalMessage === undefined
      ? fallback
      : `final message: ${formatTextExcerpt(finalMessage)}`;
  }

  if (assertion.type === 'transcript.contains') {
    const transcript = result.harnessResult?.transcript;
    return transcript === undefined
      ? fallback
      : `transcript: ${formatTextExcerpt(transcript)}`;
  }

  if (assertion.type === 'transcript.notContains') {
    const transcript = result.harnessResult?.transcript;
    return transcript === undefined || transcript.trim().length === 0
      ? 'transcript text is unavailable'
      : `transcript contained forbidden text (${formatRedactedTextLength(assertion.text)})`;
  }

  return fallback;
}

function formatCount(count: number, singular: string): string {
  return `${count} ${count === 1 ? singular : `${singular}s`}`;
}

function formatCommandCalledFailure(observedCount: number): string {
  return `0/${observedCount} observed command segments matched`;
}

// Show that a query affected URL matching without exposing credentials or parameters.
function describeRoute(value: string): string {
  const url = URL.parse(value);
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    return '(unknown URL)';
  }
  const hasQuery =
    url.search !== '' || url.href.split('#', 1)[0]!.includes('?');
  return `${url.origin}${url.pathname}${hasQuery ? ' (with query)' : ''}`;
}

function describeRequest(event: HttpEvent): string {
  return formatHttpEvent({...event, url: describeRoute(event.url)});
}

function describeHttpFailure(
  assertion: Extract<IrAssertion, {type: 'http.called' | 'http.notCalled'}>,
  events: readonly HttpEvent[],
  evidence: unknown,
  fallback: string,
): string {
  if (assertion.type === 'http.notCalled') {
    return isHttpEvent(evidence)
      ? `matching request: ${describeRequest(evidence)}`
      : fallback;
  }

  if (events.length === 0) return 'no HTTP requests observed';
  const matches = events.filter((event) =>
    httpEventMatchesEndpoint(event, assertion.endpointId),
  );
  if (matches.length === 0) {
    const others = [...new Set(events.map(describeRequest))];
    const more = others.length > 3 ? ` (+${others.length - 3} more)` : '';
    return `no request matched this endpoint. Observed ${others.slice(0, 3).join(', ')}${more}`;
  }

  const statusMatches = matches.filter(
    (event) =>
      assertion.status === undefined || event.status === assertion.status,
  );
  if (statusMatches.length === 0) {
    const statuses = new Set(
      matches.map((event) => event.status ?? 'no recorded status'),
    );
    return `expected status ${assertion.status}, received ${[...statuses].join(', ')}`;
  }

  if (assertion.json === undefined && assertion.bodyIncludes === undefined) {
    return fallback;
  }
  const status =
    assertion.status === undefined ? '' : ` with status ${assertion.status}`;
  return `${formatCount(statusMatches.length, 'request')}${status}, request body did not match`;
}

function formatAnyOfFailure(
  branchResults: readonly {
    message: string;
    type?: string;
    evidence?: unknown;
  }[],
  steps: Extract<IrAssertion, {type: 'anyOf'}>['steps'],
  events: readonly HttpEvent[],
): string {
  const summaries = branchResults.map((branch, index) => {
    const step = steps[index];
    const assertion = step && assertionBranchWithId(step);
    if (
      assertion?.type === 'http.called' ||
      assertion?.type === 'http.notCalled'
    ) {
      const reason = describeHttpFailure(
        assertion,
        events,
        branch.evidence,
        branch.message,
      );
      return `#${index + 1} ${formatTextExcerpt(reason, 160)}`;
    }
    const verifyDetail =
      branch.type === 'verify.command' && isVerifyCommandResult(branch.evidence)
        ? formatVerifyCommandResult(branch.evidence, formatTextExcerpt)
        : undefined;
    const detail = formatTextExcerpt(verifyDetail ?? branch.message, 96);
    return `#${index + 1} ${detail}`;
  });
  return `0/${branchResults.length} branches matched (${summaries.join('; ')})`;
}

function formatTextExcerpt(text: string, maxLength = 160): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length === 0) return '(empty)';
  const excerpt =
    compact.length > maxLength
      ? `${compact.slice(0, Math.max(0, maxLength - 3))}...`
      : compact;
  return `"${excerpt.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function artifactInspectionEvidence(
  result: LocalRunnerResult,
  assertionId: string,
): ArtifactInspection | undefined {
  const evidence = assertionResultEvidence(
    result.assertionResults,
    assertionId,
  );
  return isArtifactInspection(evidence) ? evidence : undefined;
}

function formatArtifactExists(artifact: ArtifactInspection): string {
  if (artifact.kind === 'exists') return `artifact exists at ${artifact.path}`;
  if (artifact.kind === 'missing')
    return `artifact missing at ${artifact.path}`;
  return artifact.message;
}

function formatArtifactNotExists(artifact: ArtifactInspection): string {
  if (artifact.kind === 'missing') return `artifact absent at ${artifact.path}`;
  if (artifact.kind === 'exists')
    return `artifact still exists at ${artifact.path}`;
  return artifact.message;
}

function formatArtifactContains(artifact: ArtifactInspection): string {
  if (artifact.kind === 'exists') {
    return artifact.contents === undefined
      ? `artifact exists at ${artifact.path}, but could not be read as UTF-8`
      : `artifact: ${formatTextExcerpt(artifact.contents)}`;
  }
  if (artifact.kind === 'missing')
    return `artifact missing at ${artifact.path}`;
  return artifact.message;
}

function formatArtifactUnchanged(evidence: ArtifactUnchangedEvidence): string {
  const parts: string[] = [];
  if (evidence.baseline !== undefined) {
    parts.push(`baseline ${formatPathState(evidence.baseline)}`);
  }
  if (evidence.final !== undefined) {
    parts.push(`final ${formatPathState(evidence.final)}`);
  }
  if (parts.length === 0) return `artifact "${evidence.path}" baseline missing`;
  return parts.join('; ');
}

function formatPathState(
  state: NonNullable<ArtifactUnchangedEvidence['baseline']>,
): string {
  if (state.kind === 'file') {
    return `file at ${state.path} (${state.size} bytes)`;
  }
  if (state.kind === 'missing') return `missing at ${state.path}`;
  if (state.kind === 'not-file') {
    return `${state.fileType} at ${state.path}`;
  }
  if (state.kind === 'unreadable') {
    return `unreadable at ${state.path}: ${state.message}`;
  }
  return state.message;
}

function isArtifactInspection(value: unknown): value is ArtifactInspection {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<ArtifactInspection>;
  if (candidate.kind === 'exists' || candidate.kind === 'missing') {
    return typeof candidate.path === 'string';
  }
  return candidate.kind === 'invalid' && typeof candidate.message === 'string';
}

function isArtifactUnchangedEvidence(
  value: unknown,
): value is ArtifactUnchangedEvidence {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    value.kind === 'unchanged' &&
    'path' in value &&
    typeof value.path === 'string'
  );
}

function toolEventEvidence(
  result: LocalRunnerResult,
  assertionId: string,
): ToolEvent | undefined {
  const evidence = assertionResultEvidence(
    result.assertionResults,
    assertionId,
  );
  return isToolEvent(evidence) ? evidence : undefined;
}

function sequenceEvidence(
  result: LocalRunnerResult,
  assertionId: string,
): SequenceEvidence[] | undefined {
  const evidence = assertionResultEvidence(
    result.assertionResults,
    assertionId,
  );
  return Array.isArray(evidence) && evidence.every(isSequenceEvidence)
    ? evidence
    : undefined;
}

function observedCommandArrayEvidence(
  result: LocalRunnerResult,
  assertionId: string,
): ObservedCommandEvidence[] | undefined {
  const evidence = assertionResultEvidence(
    result.assertionResults,
    assertionId,
  );
  return Array.isArray(evidence) && evidence.every(isObservedCommand)
    ? evidence
    : undefined;
}

function isSequenceEvidence(value: unknown): value is SequenceEvidence {
  return isToolEvent(value) || isObservedCommand(value);
}

function formatToolEvent(event: ToolEvent): string {
  if (isShellToolEvent(event))
    return `shell command ${formatTextExcerpt(event.command)}`;
  const input = inputPreview(event.input);
  return input === undefined
    ? `${event.rawName} tool call`
    : `${event.rawName} tool call ${input}`;
}

function formatObservedCommand(command: {
  executable: string;
  argv: readonly string[];
}): string {
  return formatTextExcerpt([command.executable, ...command.argv].join(' '));
}

function formatSequenceEvidence(evidence: SequenceEvidence): string {
  return isToolEvent(evidence)
    ? formatToolEvent(evidence)
    : `command ${formatObservedCommand(evidence)}`;
}

function inputPreview(input: unknown): string | undefined {
  if (input === undefined) return undefined;
  try {
    return formatTextExcerpt(JSON.stringify(input), 100);
  } catch {
    return undefined;
  }
}

function shouldShowObservedShellCommands(
  result: LocalRunnerResult,
  assertionById: Map<string, IrAssertion>,
  ctx: RenderContext,
): boolean {
  if (ctx.mode === 'verbose' || ctx.mode === 'debug') {
    return (
      observedShellCommands(result.harnessResult?.toolEvents ?? []).length > 0
    );
  }

  return result.assertionResults.some((assertionResult) => {
    if (assertionResult.passed) return false;
    const assertion = assertionById.get(assertionResult.assertionId);
    return assertionMentionsShell(assertion);
  });
}

function shouldShowObservedCommandSegments(
  result: LocalRunnerResult,
  assertionById: Map<string, IrAssertion>,
  ctx: RenderContext,
): boolean {
  if (ctx.mode !== 'verbose' && ctx.mode !== 'debug') return false;
  if (![...assertionById.values()].some(assertionMentionsCommand)) return false;
  return (
    observedCommandSegments(result.harnessResult?.toolEvents ?? []).length > 0
  );
}

function shouldShowObservedSkillFiles(
  result: LocalRunnerResult,
  assertionById: Map<string, IrAssertion>,
  ctx: RenderContext,
): boolean {
  if (ctx.mode === 'verbose' || ctx.mode === 'debug') {
    return (
      observedSkillFiles(result.harnessResult?.toolEvents ?? []).length > 0
    );
  }

  return result.assertionResults.some((assertionResult) => {
    if (assertionResult.passed) return false;
    const assertion = assertionById.get(assertionResult.assertionId);
    return assertion?.type === 'skill.referenced';
  });
}

function assertionMentionsShell(assertion: IrAssertion | undefined): boolean {
  if (assertion === undefined) return false;
  if (
    (assertion.type === 'tool.called' || assertion.type === 'tool.notCalled') &&
    assertion.tool === 'shell'
  ) {
    return true;
  }
  return (
    (assertion.type === 'sequence.inOrder' &&
      assertion.steps.some(sequenceStepMentionsShell)) ||
    (assertion.type === 'anyOf' &&
      assertion.steps.some(assertionNodeMentionsShell))
  );
}

function assertionMentionsCommand(assertion: IrAssertion): boolean {
  if (
    assertion.type === 'command.called' ||
    assertion.type === 'command.notCalled'
  ) {
    return true;
  }
  return (
    (assertion.type === 'sequence.inOrder' &&
      assertion.steps.some(sequenceStepMentionsCommand)) ||
    (assertion.type === 'anyOf' &&
      assertion.steps.some(assertionNodeMentionsCommand))
  );
}

function assertionNodeMentionsShell(
  assertion: Extract<IrAssertion, {type: 'anyOf'}>['steps'][number],
): boolean {
  return assertionMentionsShell(assertionBranchWithId(assertion));
}

function assertionNodeMentionsCommand(
  assertion: Extract<IrAssertion, {type: 'anyOf'}>['steps'][number],
): boolean {
  return assertionMentionsCommand(assertionBranchWithId(assertion));
}

function sequenceStepMentionsShell(
  step: Extract<IrAssertion, {type: 'sequence.inOrder'}>['steps'][number],
): boolean {
  return step.type === 'tool.called' && step.tool === 'shell';
}

function sequenceStepMentionsCommand(
  step: Extract<IrAssertion, {type: 'sequence.inOrder'}>['steps'][number],
): boolean {
  return step.type === 'command.called';
}

function observedShellCommands(toolEvents: readonly ToolEvent[]): string[] {
  return toolEvents.flatMap((event) =>
    isShellToolEvent(event) ? [event.command] : [],
  );
}

function observedCommandSegments(
  toolEvents: readonly ToolEvent[],
): ObservedCommandEvidence[] {
  return extractObservedCommands(toolEvents);
}

function observedSkillFiles(toolEvents: readonly ToolEvent[]): string[] {
  const files = new Set<string>();
  for (const event of toolEvents) {
    for (const value of stringsFromUnknown(event)) {
      for (const skillFile of extractSkillFiles(value)) {
        files.add(skillFile);
      }
    }
  }
  return [...files];
}
