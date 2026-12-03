export type JsonObject = Record<string, unknown>;

export type JsonlLine =
  | {kind: 'json'; line: number; value: JsonObject}
  | {kind: 'text'; line: number; text: string};

/**
 * Split raw harness output into non-empty lines. Lines that parse as a JSON
 * object come back as `json`; anything else (banners, stderr noise, a
 * truncated last line) comes back as `text` so parsers can keep it.
 */
export function* readJsonl(raw: string): Generator<JsonlLine> {
  const lines = raw.split(/\r?\n/);
  for (const [index, rawLine] of lines.entries()) {
    const text = rawLine.trim();
    if (text.length === 0) continue;
    const line = index + 1;
    const value = parseJsonObject(text);
    yield value === undefined
      ? {kind: 'text', line, text}
      : {kind: 'json', line, value};
  }
}

function parseJsonObject(text: string): JsonObject | undefined {
  if (!text.startsWith('{')) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
