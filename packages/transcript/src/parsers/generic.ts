import {TranscriptBuilder} from '../internal/builder.js';
import {readJsonl} from '../internal/jsonl.js';
import type {Transcript} from '../types.js';

/**
 * Fallback for harnesses without a parser: every line becomes a `raw` event in
 * one turn, so a viewer can still show the transcript.
 */
export function parseGeneric(harness: string, raw: string): Transcript {
  const builder = new TranscriptBuilder(harness);
  for (const entry of readJsonl(raw)) {
    builder.raw(entry.line, entry.kind === 'json' ? entry.value : entry.text);
  }
  return builder.finish();
}
