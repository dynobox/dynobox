import {
  createTranscriptContainsAssertion,
  createTranscriptNotContainsAssertion,
} from '../internal/brands.js';
import type {
  TranscriptContainsAssertion,
  TranscriptNotContainsAssertion,
} from '../types/brands.js';

/** Authoring helpers for assertions against the full harness transcript. */
export const transcript = {
  /** Assert that the transcript contains expected text. */
  contains(text: string): TranscriptContainsAssertion {
    return createTranscriptContainsAssertion(text);
  },
  /** Assert that the transcript does not contain forbidden text. */
  notContains(text: string): TranscriptNotContainsAssertion {
    return createTranscriptNotContainsAssertion(text);
  },
};
