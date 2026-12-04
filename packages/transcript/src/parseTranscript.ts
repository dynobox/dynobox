import {parseAntigravity} from './parsers/antigravity.js';
import {parseClaudeCode} from './parsers/claudeCode.js';
import {parseCodex} from './parsers/codex.js';
import {parseCursor} from './parsers/cursor.js';
import {parseGeneric} from './parsers/generic.js';
import {parseOpencode} from './parsers/opencode.js';
import {parsePi} from './parsers/pi.js';
import {attachTurnPrompts, extractTurnMarkers} from './turnMarkers.js';
import type {
  Transcript,
  TranscriptHarnessId,
  TranscriptParser,
} from './types.js';

const PARSERS: Record<TranscriptHarnessId, TranscriptParser> = {
  'claude-code': parseClaudeCode,
  codex: parseCodex,
  opencode: parseOpencode,
  pi: parsePi,
  cursor: parseCursor,
  antigravity: parseAntigravity,
};

export function isTranscriptHarnessId(
  harness: string,
): harness is TranscriptHarnessId {
  return Object.hasOwn(PARSERS, harness);
}

/**
 * Parse a job's raw transcript. Never throws: unknown harnesses and lines a
 * parser does not understand come back as `raw` events. Turn markers the CLI
 * wrote (see `withTurnMarkers`) become each turn's prompt.
 */
export function parseTranscript(harness: string, raw: string): Transcript {
  const {text, markers} = extractTurnMarkers(raw);
  return attachTurnPrompts(parseHarnessOutput(harness, text), markers);
}

function parseHarnessOutput(harness: string, raw: string): Transcript {
  if (!isTranscriptHarnessId(harness)) return parseGeneric(harness, raw);
  try {
    return PARSERS[harness](raw);
  } catch (error) {
    const transcript = parseGeneric(harness, raw);
    const message = error instanceof Error ? error.message : String(error);
    transcript.warnings.push({line: 0, message: `Parser failed: ${message}`});
    return transcript;
  }
}
