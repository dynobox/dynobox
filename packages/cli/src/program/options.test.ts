import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {createFixtureSet, PassingHarness} from '../testUtils.js';
import {executeCli} from './execute.js';
import {configErrorExitCode} from './exitCodes.js';
import {
  buildRunJobOptions,
  DEFAULT_EXTRA_TURN_TIMEOUT_MS,
  DEFAULT_FIRST_TURN_TIMEOUT_MS,
  defaultJobTimeoutMs,
  resolveJobRunOptions,
  validateIterations,
  validateModelOverrides,
  validateScenarioFilters,
  validateTimeout,
} from './options.js';

const fixtures = createFixtureSet('options');

describe('--harness override validation', () => {
  beforeAll(fixtures.setup);
  afterAll(fixtures.teardown);

  it('registers all supported real harnesses by default', () => {
    expect(
      buildRunJobOptions({}).harnesses?.map((harness) => harness.id),
    ).toEqual([
      'claude-code',
      'codex',
      'opencode',
      'pi',
      'cursor',
      'antigravity',
    ]);
  });

  it('accepts a valid harness id and runs in quiet mode', async () => {
    const result = await executeCli(
      ['run', fixtures.validConfigPath, '--harness', 'opencode', '--quiet'],
      {harnesses: [new PassingHarness('opencode')]},
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      'dynobox  1 dyno · 1 scenario · harness: opencode',
    );
  });

  it('rejects an unknown harness id with the config-error exit code', async () => {
    const result = await executeCli([
      'run',
      fixtures.validConfigPath,
      '--harness',
      'nope',
    ]);

    expect(result.exitCode).toBe(configErrorExitCode);
    expect(result.stderr).toContain('Invalid harness "nope"');
  });

  it('accepts a permission mode override', async () => {
    const result = await executeCli(
      [
        'run',
        fixtures.validConfigPath,
        '--permission-mode',
        'dangerous',
        '--quiet',
      ],
      {harnesses: [new PassingHarness('claude-code')]},
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      '1 dyno · 1 scenario · harness: claude-code · mode: dangerous',
    );
  });

  it('rejects an unknown permission mode with the config-error exit code', async () => {
    const result = await executeCli([
      'run',
      fixtures.validConfigPath,
      '--permission-mode',
      'unsafe',
    ]);

    expect(result.exitCode).toBe(configErrorExitCode);
    expect(result.stderr).toContain('Invalid permission mode "unsafe"');
  });

  it('parses comma-separated model overrides positionally', () => {
    expect(
      validateModelOverrides(['sonnet,gpt-5.5'], ['claude-code', 'codex']),
    ).toEqual(['sonnet', 'gpt-5.5']);
  });

  it('requires --harness when --model is provided', () => {
    expect(() => validateModelOverrides(['gpt-5.5'], undefined)).toThrow(
      '--model requires --harness',
    );
  });

  it('requires one model per selected harness', () => {
    expect(() =>
      validateModelOverrides(['sonnet'], ['claude-code', 'codex']),
    ).toThrow('Expected one --model value per --harness value');
  });

  it('rejects an unknown reporter with the config-error exit code', async () => {
    const result = await executeCli([
      'run',
      fixtures.validConfigPath,
      '--reporter',
      'xml',
    ]);

    expect(result.exitCode).toBe(configErrorExitCode);
    expect(result.stderr).toContain('Invalid reporter "xml"');
  });

  it('parses repeated and comma-separated scenario filters', () => {
    expect(
      validateScenarioFilters(['lint*,deploy package', 'scenario.smoke']),
    ).toEqual(['lint*', 'deploy package', 'scenario.smoke']);
  });

  it('validates iteration counts', () => {
    expect(validateIterations(undefined)).toBe(1);
    expect(validateIterations('3')).toBe(3);
    expect(() => validateIterations('0')).toThrow(
      'Expected a positive integer',
    );
    expect(() => validateIterations('1.5')).toThrow(
      'Expected a positive integer',
    );
  });

  it('parses --timeout durations and disable values', () => {
    expect(validateTimeout(undefined)).toBeUndefined();
    expect(validateTimeout('500ms')).toBe(500);
    expect(validateTimeout('90s')).toBe(90_000);
    expect(validateTimeout('5m')).toBe(300_000);
    expect(validateTimeout('1m30s')).toBe(90_000);
    expect(validateTimeout('1h30m')).toBe(5_400_000);
    expect(validateTimeout('NONE')).toBeNull();
    expect(validateTimeout('0')).toBeNull();
    expect(() => validateTimeout('')).toThrow('Invalid timeout');
    expect(() => validateTimeout('30')).toThrow('Invalid timeout');
    expect(() => validateTimeout('0s')).toThrow('Invalid timeout');
    expect(() => validateTimeout('-5s')).toThrow('Invalid timeout');
    expect(() => validateTimeout('1000h')).toThrow('at most');
  });

  it('scales default job timeout by turn count', () => {
    expect(defaultJobTimeoutMs({})).toBe(DEFAULT_FIRST_TURN_TIMEOUT_MS);
    expect(defaultJobTimeoutMs({user: {replies: ['yes']}})).toBe(
      DEFAULT_FIRST_TURN_TIMEOUT_MS + DEFAULT_EXTRA_TURN_TIMEOUT_MS,
    );
    expect(
      defaultJobTimeoutMs({
        user: {persona: 'concise', harness: 'claude-code', maxTurns: 5},
      }),
    ).toBe(DEFAULT_FIRST_TURN_TIMEOUT_MS + 4 * DEFAULT_EXTRA_TURN_TIMEOUT_MS);
  });

  it('resolves effective job timeout precedence', () => {
    const singleTurn = {scenario: {}};
    const twoTurn = {scenario: {user: {replies: ['yes']}}};
    expect(resolveJobRunOptions({}, singleTurn, undefined).timeoutMs).toBe(
      DEFAULT_FIRST_TURN_TIMEOUT_MS,
    );
    expect(resolveJobRunOptions({}, twoTurn, undefined).timeoutMs).toBe(
      DEFAULT_FIRST_TURN_TIMEOUT_MS + DEFAULT_EXTRA_TURN_TIMEOUT_MS,
    );
    expect(
      resolveJobRunOptions({timeoutMs: 12_000}, singleTurn, undefined)
        .timeoutMs,
    ).toBe(12_000);
    expect(
      resolveJobRunOptions({timeoutMs: 12_000}, singleTurn, 45_000).timeoutMs,
    ).toBe(45_000);
    expect(
      resolveJobRunOptions({timeoutMs: 12_000}, singleTurn, null).timeoutMs,
    ).toBeUndefined();
  });

  it('rejects an invalid --timeout flag with the config-error exit code', async () => {
    const result = await executeCli([
      'run',
      fixtures.validConfigPath,
      '--timeout',
      '30',
    ]);

    expect(result.exitCode).toBe(configErrorExitCode);
    expect(result.stderr).toContain('Invalid timeout "30"');
  });
});
