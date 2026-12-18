import {passed} from './results.js';
import type {AssertionResult} from './types.js';

export function evaluateTextContains(input: {
  assertionId: string;
  type: string;
  label: string;
  actual: string | undefined;
  expected: string;
}): AssertionResult {
  if (input.actual === undefined) {
    return {
      assertionId: input.assertionId,
      type: input.type,
      passed: false,
      message: `Expected ${input.label} to contain "${input.expected}", but ${input.label} text is unavailable.`,
    };
  }

  if (input.actual.includes(input.expected)) {
    return passed(
      {id: input.assertionId, type: input.type},
      `Observed ${input.label} containing expected text.`,
    );
  }

  return {
    assertionId: input.assertionId,
    type: input.type,
    passed: false,
    message: `Expected ${input.label} to contain "${input.expected}".`,
  };
}

/** Redacted length placeholder for secret text assertions, e.g. `<36 characters>`. */
export function formatRedactedTextLength(text: string): string {
  return `<${text.length} ${text.length === 1 ? 'character' : 'characters'}>`;
}

export function evaluateTextNotContains(input: {
  assertionId: string;
  type: string;
  label: string;
  actual: string | undefined;
  forbidden: string;
}): AssertionResult {
  const secret = formatRedactedTextLength(input.forbidden);

  if (input.actual === undefined || input.actual.trim().length === 0) {
    return {
      assertionId: input.assertionId,
      type: input.type,
      passed: false,
      message: `Expected ${input.label} not to contain ${secret}, but ${input.label} text is unavailable.`,
    };
  }

  if (!input.actual.includes(input.forbidden)) {
    return passed(
      {id: input.assertionId, type: input.type},
      `Observed ${input.label} not containing forbidden text (${secret}).`,
    );
  }

  return {
    assertionId: input.assertionId,
    type: input.type,
    passed: false,
    message: `Observed ${input.label} containing forbidden text (${secret}).`,
  };
}
