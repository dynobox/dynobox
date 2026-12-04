import {turnLines} from './internal/builder.js';
import {isRecord} from './internal/jsonl.js';
import type {Transcript, TranscriptEvent, TranscriptTurn} from './types.js';

/**
 * Type of the line the Dynobox CLI writes before each turn of an uploaded
 * transcript. Most harnesses do not echo the prompt in their output, so the
 * marker carries it.
 */
export const TURN_MARKER_TYPE = 'dynobox.turn';

/** One harness invocation: the prompt sent and the raw output it produced. */
export type TurnTranscript = {
  prompt: string;
  transcript: string;
};

export type TurnMarker = {
  /** 1-based line of the marker in the raw transcript. */
  line: number;
  /** 1-based turn number the CLI wrote. */
  turn: number;
  prompt: string;
};

/**
 * Join turns into one transcript with a marker line before each turn's
 * output. One newline separates lines; a turn's own blank lines are kept.
 */
export function withTurnMarkers(turns: readonly TurnTranscript[]): string {
  return turns
    .map((turn, index) => {
      const marker = JSON.stringify({
        type: TURN_MARKER_TYPE,
        turn: index + 1,
        prompt: turn.prompt,
      });
      const output = turn.transcript.replace(/\r?\n$/, '');
      return output === '' ? `${marker}\n` : `${marker}\n${output}\n`;
    })
    .join('');
}

/**
 * Take marker lines out of a raw transcript. Each marker line becomes an
 * empty line, so every other line keeps its line number.
 */
export function extractTurnMarkers(raw: string): {
  text: string;
  markers: TurnMarker[];
} {
  if (!raw.includes(TURN_MARKER_TYPE)) return {text: raw, markers: []};
  const lines = raw.split('\n');
  const markers: TurnMarker[] = [];
  for (const [index, line] of lines.entries()) {
    const marker = parseMarker(line.trim());
    if (marker === undefined) continue;
    markers.push({
      line: index + 1,
      turn: marker.turn ?? markers.length + 1,
      prompt: marker.prompt,
    });
    lines[index] = '';
  }
  return markers.length === 0
    ? {text: raw, markers}
    : {text: lines.join('\n'), markers};
}

function parseMarker(
  line: string,
): {turn?: number; prompt: string} | undefined {
  if (!line.startsWith('{') || !line.includes(TURN_MARKER_TYPE)) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (
    !isRecord(value) ||
    value.type !== TURN_MARKER_TYPE ||
    typeof value.prompt !== 'string'
  ) {
    return undefined;
  }
  return typeof value.turn === 'number'
    ? {turn: value.turn, prompt: value.prompt}
    : {prompt: value.prompt};
}

/**
 * Give each turn the prompt of the marker before it. Markers are the true
 * invocation boundaries, so a parsed turn whose events cross a marker is
 * split there, and a marker with no output becomes a turn with only its
 * prompt. A harness that already streams the prompt (Cursor, Pi) keeps its
 * own user message. Turn indexes and event ids are renumbered.
 */
export function attachTurnPrompts(
  transcript: Transcript,
  markers: readonly TurnMarker[],
): Transcript {
  if (markers.length === 0) return transcript;

  const parts: {segment: number; turn: TranscriptTurn}[] = [];
  for (const turn of transcript.turns) {
    if (turn.events.length === 0) {
      const line = turnLines.get(turn);
      const segment =
        line !== undefined
          ? segmentOf(markers, line)
          : (parts.at(-1)?.segment ?? -1);
      parts.push({segment, turn});
      continue;
    }
    const groups = new Map<number, TranscriptEvent[]>();
    for (const event of turn.events) {
      const segment = segmentOf(markers, event.line);
      const group = groups.get(segment);
      if (group === undefined) groups.set(segment, [event]);
      else group.push(event);
    }
    const segments = [...groups.keys()];
    segments.forEach((segment, index) => {
      parts.push({
        segment,
        turn:
          segments.length === 1
            ? turn
            : splitTurn(turn, groups.get(segment)!, {
                last: index === segments.length - 1,
              }),
      });
    });
  }

  const turns: TranscriptTurn[] = [];
  let next = 0;
  for (const part of parts) {
    while (next <= part.segment) {
      const marker = markers[next]!;
      if (next === part.segment) addPrompt(part.turn, marker);
      else turns.push(promptOnlyTurn(marker));
      next += 1;
    }
    turns.push(part.turn);
  }
  for (; next < markers.length; next += 1) {
    turns.push(promptOnlyTurn(markers[next]!));
  }

  turns.forEach((turn, turnIndex) => {
    turn.index = turnIndex;
    turn.events.forEach((event, eventIndex) => {
      event.id = `${turnIndex}:${eventIndex}`;
    });
  });
  transcript.turns = turns;
  return transcript;
}

/** Index of the last marker before `line`, or -1 before the first marker. */
function segmentOf(markers: readonly TurnMarker[], line: number): number {
  let segment = -1;
  for (const [index, marker] of markers.entries()) {
    if (marker.line >= line) break;
    segment = index;
  }
  return segment;
}

/**
 * Part of a turn that crossed a marker. Session and model go to every part;
 * the outcome (status, error, duration, usage) belongs to the last part.
 */
function splitTurn(
  turn: TranscriptTurn,
  events: TranscriptEvent[],
  {last}: {last: boolean},
): TranscriptTurn {
  const part: TranscriptTurn = {index: turn.index, events};
  if (turn.sessionId !== undefined) part.sessionId = turn.sessionId;
  if (turn.model !== undefined) part.model = turn.model;
  if (!last) return part;
  if (turn.status !== undefined) part.status = turn.status;
  if (turn.error !== undefined) part.error = turn.error;
  if (turn.durationMs !== undefined) part.durationMs = turn.durationMs;
  if (turn.usage !== undefined) part.usage = turn.usage;
  return part;
}

function addPrompt(turn: TranscriptTurn, marker: TurnMarker): void {
  const prompt = marker.prompt.trim();
  const streamed = turn.events.some(
    (event) => event.type === 'user_message' && event.text.trim() === prompt,
  );
  if (!streamed) turn.events.unshift(promptEvent(marker));
}

function promptOnlyTurn(marker: TurnMarker): TranscriptTurn {
  return {index: 0, events: [promptEvent(marker)]};
}

function promptEvent(marker: TurnMarker): TranscriptEvent {
  return {
    type: 'user_message',
    id: '',
    line: marker.line,
    text: marker.prompt,
  };
}
