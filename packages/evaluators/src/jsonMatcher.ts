import type {JsonValue} from '@dynobox/sdk';

/** Objects are deep-partial; arrays require the same length and order. */
export function matchesPartialJson(
  actual: JsonValue,
  expected: JsonValue,
): boolean {
  if (expected === null || typeof expected !== 'object')
    return actual === expected;
  if (actual === null || typeof actual !== 'object') return false;
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((value, index) =>
        matchesPartialJson(actual[index]!, value),
      )
    );
  }
  if (Array.isArray(actual)) return false;
  return Object.entries(expected).every(
    ([key, value]) =>
      Object.hasOwn(actual, key) && matchesPartialJson(actual[key]!, value),
  );
}
