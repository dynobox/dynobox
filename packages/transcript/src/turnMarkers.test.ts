import {readFileSync} from 'node:fs';

import {describe, expect, it} from 'vitest';

import {parseTranscript} from './parseTranscript.js';
import {
  extractTurnMarkers,
  TURN_MARKER_TYPE,
  withTurnMarkers,
} from './turnMarkers.js';
import type {Transcript} from './types.js';

function fixture(harness: string, name: string): string {
  return readFileSync(
    new URL(`./parsers/fixtures/${harness}/${name}`, import.meta.url),
    'utf8',
  );
}

/** Split a real multi-turn capture where each invocation starts. */
function splitTurns(raw: string, startsTurn: (line: string) => boolean) {
  const turns: string[][] = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    if (startsTurn(line) || turns.length === 0) turns.push([]);
    turns.at(-1)!.push(line);
  }
  return turns.map((lines) => lines.join('\n'));
}

function userMessages(transcript: Transcript, turn: number): string[] {
  return (transcript.turns[turn]?.events ?? []).flatMap((event) =>
    event.type === 'user_message' ? [event.text] : [],
  );
}

describe('withTurnMarkers', () => {
  it('writes a marker line before each turn, one newline apart', () => {
    const text = withTurnMarkers([
      {prompt: 'first', transcript: '{"a":1}\n\n{"a":2}\n'},
      {prompt: 'second', transcript: ''},
      {prompt: 'third', transcript: '{"a":3}'},
    ]);

    expect(text.split('\n')).toEqual([
      `{"type":"${TURN_MARKER_TYPE}","turn":1,"prompt":"first"}`,
      '{"a":1}',
      '',
      '{"a":2}',
      `{"type":"${TURN_MARKER_TYPE}","turn":2,"prompt":"second"}`,
      `{"type":"${TURN_MARKER_TYPE}","turn":3,"prompt":"third"}`,
      '{"a":3}',
      '',
    ]);
  });
});

describe('extractTurnMarkers', () => {
  it('blanks marker lines and keeps every other line number', () => {
    const raw = withTurnMarkers([
      {prompt: 'Say "hi"\non two lines', transcript: '{"a":1}\n{"a":2}'},
    ]);
    const {text, markers} = extractTurnMarkers(raw);

    expect(markers).toEqual([
      {line: 1, turn: 1, prompt: 'Say "hi"\non two lines'},
    ]);
    expect(text.split('\n')).toEqual(['', '{"a":1}', '{"a":2}', '']);
  });

  it('leaves look-alike lines alone', () => {
    const raw = [
      `{"type":"${TURN_MARKER_TYPE}"}`,
      `{"type":"${TURN_MARKER_TYPE}","prompt":`,
      `{"text":"type ${TURN_MARKER_TYPE}","prompt":"x"}`,
    ].join('\n');

    expect(extractTurnMarkers(raw)).toEqual({text: raw, markers: []});
  });
});

describe('parseTranscript with turn markers', () => {
  it('adds each prompt to its Codex turn without changing usage', () => {
    const raw = fixture('codex', 'multi-turn-mcp.jsonl');
    const turns = splitTurns(raw, (line) => line.includes('thread.started'));
    const prompts = ['Look up DYNO-7.', 'Close it. What was my bird?'];
    const plain = parseTranscript('codex', raw);
    const marked = parseTranscript(
      'codex',
      withTurnMarkers(
        turns.map((transcript, index) => ({
          prompt: prompts[index]!,
          transcript,
        })),
      ),
    );

    expect(turns).toHaveLength(2);
    expect(marked.turns).toHaveLength(2);
    expect(userMessages(marked, 0)).toEqual([prompts[0]]);
    expect(userMessages(marked, 1)).toEqual([prompts[1]]);
    expect(marked.turns[0]?.events[0]).toMatchObject({
      type: 'user_message',
      id: '0:0',
      line: 1,
    });
    expect(marked.turns.map((turn) => turn.usage)).toEqual(
      plain.turns.map((turn) => turn.usage),
    );
    expect(marked.turns.map((turn) => turn.sessionId)).toEqual(
      plain.turns.map((turn) => turn.sessionId),
    );
  });

  it('points events at their line in the marked transcript', () => {
    const raw = fixture('codex', 'multi-turn-mcp.jsonl');
    const turns = splitTurns(raw, (line) => line.includes('thread.started'));
    const text = withTurnMarkers(
      turns.map((transcript) => ({prompt: 'go', transcript})),
    );
    const lines = text.split('\n');
    const marked = parseTranscript('codex', text);

    for (const turn of marked.turns) {
      for (const event of turn.events) {
        if (event.type !== 'tool_call' || event.callId === undefined) continue;
        expect(lines[event.line - 1]).toContain(event.callId);
      }
    }
  });

  it('keeps the prompt Cursor already streams instead of adding it again', () => {
    const raw = fixture('cursor', 'multi-turn-mcp.jsonl');
    const plain = parseTranscript('cursor', raw);
    const turns = splitTurns(
      raw,
      (line) => line.includes('"type":"system"') && line.includes('"init"'),
    );
    const marked = parseTranscript(
      'cursor',
      withTurnMarkers(
        turns.map((transcript, index) => ({
          prompt: userMessages(plain, index)[0] ?? '',
          transcript,
        })),
      ),
    );

    expect(turns).toHaveLength(plain.turns.length);
    expect(marked.turns.map((_, index) => userMessages(marked, index))).toEqual(
      plain.turns.map((_, index) => userMessages(plain, index)),
    );
  });

  it('splits an unknown harness into one turn per marker', () => {
    const marked = parseTranscript(
      'future-harness',
      withTurnMarkers([
        {prompt: 'one', transcript: '{"step":1}\n{"step":2}'},
        {prompt: 'two', transcript: '{"step":3}'},
      ]),
    );

    expect(
      marked.turns.map((turn) =>
        turn.events.map((event) =>
          event.type === 'user_message' ? event.text : event.type,
        ),
      ),
    ).toEqual([
      ['one', 'raw', 'raw'],
      ['two', 'raw'],
    ]);
    expect(marked.turns.map((turn) => turn.index)).toEqual([0, 1]);
  });

  it('keeps a prompt whose turn produced no output', () => {
    const marked = parseTranscript(
      'codex',
      withTurnMarkers([
        {prompt: 'nothing came back', transcript: ''},
        {
          prompt: 'second try',
          transcript:
            '{"type":"thread.started","thread_id":"t1"}\n{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Done."}}',
        },
      ]),
    );

    expect(marked.turns).toHaveLength(2);
    expect(marked.turns[0]?.events).toEqual([
      {type: 'user_message', id: '0:0', line: 1, text: 'nothing came back'},
    ]);
    expect(userMessages(marked, 1)).toEqual(['second try']);
    expect(marked.turns[1]?.sessionId).toBe('t1');
  });

  it('keeps an empty turn attached to its own marker', () => {
    const marked = parseTranscript(
      'codex',
      withTurnMarkers([
        {
          prompt: 'first',
          transcript:
            '{"type":"thread.started","thread_id":"t1"}\n{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Done."}}',
        },
        {
          prompt: 'second',
          transcript:
            '{"type":"thread.started","thread_id":"t2"}\n{"type":"turn.started"}\n{"type":"turn.completed"}',
        },
      ]),
    );

    expect(marked.turns).toHaveLength(2);
    expect(userMessages(marked, 1)).toEqual(['second']);
    expect(marked.turns[1]?.sessionId).toBe('t2');
    expect(marked.turns[1]?.status).toBe('success');
  });

  it('parses a transcript without markers as before', () => {
    const raw = fixture('codex', 'multi-turn-mcp.jsonl');
    const {text, markers} = extractTurnMarkers(raw);

    expect(markers).toEqual([]);
    expect(text).toBe(raw);
  });
});
