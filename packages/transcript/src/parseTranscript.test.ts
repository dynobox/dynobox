import {HARNESS_IDS, type ToolKind} from '@dynobox/sdk';
import {describe, expect, expectTypeOf, it} from 'vitest';

import {isTranscriptHarnessId, parseTranscript} from './parseTranscript.js';
import {TRANSCRIPT_HARNESS_IDS, type TranscriptToolKind} from './types.js';

describe('parseTranscript', () => {
  it('keeps every line of an unknown harness as raw events', () => {
    const transcript = parseTranscript(
      'future-harness',
      '{"type":"hello"}\n\nnot json\n',
    );

    expect(transcript.harness).toBe('future-harness');
    expect(transcript.turns).toHaveLength(1);
    expect(transcript.turns[0]?.events).toEqual([
      {type: 'raw', line: 1, value: {type: 'hello'}, id: '0:0'},
      {type: 'raw', line: 3, value: 'not json', id: '0:1'},
    ]);
  });

  it('returns no turns for empty output', () => {
    expect(parseTranscript('codex', '').turns).toEqual([]);
  });

  it('recognizes the harnesses with a parser', () => {
    expect(isTranscriptHarnessId('claude-code')).toBe(true);
    expect(isTranscriptHarnessId('toString')).toBe(false);
  });
});

describe('model parity with @dynobox/sdk', () => {
  it('covers every SDK harness id', () => {
    expect([...TRANSCRIPT_HARNESS_IDS].sort()).toEqual([...HARNESS_IDS].sort());
  });

  it('uses the SDK tool kinds', () => {
    // Checked by `pnpm typecheck`; the SDK exports the type, not the list.
    expectTypeOf<TranscriptToolKind>().toEqualTypeOf<ToolKind>();
  });
});
