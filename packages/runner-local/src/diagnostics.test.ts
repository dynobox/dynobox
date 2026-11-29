import {describe, expect, it} from 'vitest';

import {
  formatTimeoutDuration,
  harnessExitDiagnostic,
  harnessTimeoutDiagnostic,
} from './diagnostics.js';

describe('harnessExitDiagnostic', () => {
  it('uses a structured harness error when stderr is empty', () => {
    expect(
      harnessExitDiagnostic(
        {
          exitCode: 1,
          durationMs: 10,
          transcript: '{"type":"error"}',
          finalMessage: undefined,
          toolEvents: [],
          errorMessage: 'Model fake/model was not found.',
        },
        {exitCode: 1, stdout: '', stderr: '', durationMs: 10},
      ),
    ).toBe('Harness exited with code 1: Model fake/model was not found.');
  });

  it('puts a structured harness error before stderr', () => {
    expect(
      harnessExitDiagnostic(
        {
          exitCode: 1,
          durationMs: 10,
          transcript: '',
          finalMessage: undefined,
          toolEvents: [],
          errorMessage: 'Structured error',
        },
        {exitCode: 1, stdout: '', stderr: 'Process error', durationMs: 10},
      ),
    ).toBe('Harness exited with code 1: Structured error\nProcess error');
  });

  it('uses stderr alone when there is no structured error', () => {
    expect(
      harnessExitDiagnostic(
        {
          exitCode: 1,
          durationMs: 10,
          transcript: '',
          finalMessage: undefined,
          toolEvents: [],
        },
        {exitCode: 1, stdout: '', stderr: 'Process error', durationMs: 10},
      ),
    ).toBe('Harness exited with code 1: Process error');
  });
});

describe('harnessTimeoutDiagnostic', () => {
  it.each([
    [500, '500ms'],
    [1500, '1500ms'],
    [45_000, '45s'],
    [90_000, '1m30s'],
    [180_000, '3m'],
    [3_600_000, '1h'],
  ])('formats %d ms as %s', (ms, expected) => {
    expect(formatTimeoutDuration(ms)).toBe(expected);
  });

  it('includes the formatted timeout duration when provided', () => {
    expect(harnessTimeoutDiagnostic('cursor', 300_000)).toBe(
      'Harness "cursor" timed out after 5m.',
    );
    expect(harnessTimeoutDiagnostic('cursor')).toBe(
      'Harness "cursor" timed out.',
    );
  });
});
