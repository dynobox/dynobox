/**
 * Discover, validate, and hydrate `coverage.json` skill coverage manifests
 * against compiled dyno IR.
 */

import {createHash} from 'node:crypto';
import {existsSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {dirname, isAbsolute, relative, resolve, sep} from 'node:path';

import {
  COVERAGE_LIMITS,
  type CoverageBundle,
  type CoverageDocSnapshot,
  type CoverageMappingUpload,
  parseCoverageBundle,
  parseCoverageManifest,
} from '@dynobox/run-schema';

import type {DynoCompileSuccess} from './compileDynos.js';

export const COVERAGE_MANIFEST_FILENAME = 'coverage.json';

export class CoverageValidationError extends Error {
  readonly filePath: string;

  constructor(filePath: string, message: string) {
    super(message);
    this.name = 'CoverageValidationError';
    this.filePath = filePath;
  }
}

export type LoadedCoverage = {
  manifestPath: string;
  bundle: CoverageBundle;
  warnings: string[];
};

export type LoadCoverageOptions = {
  /** Override containment boundary for `docs[].path` (defaults to repo root). */
  rootDir?: string;
};

/**
 * Locate all unique `coverage.json` files for `inputPath` and `compiledFiles`.
 *
 * When `explicitPath` is provided, it is returned as a single-element list
 * (even if missing, so callers report a clear not-found error).
 */
export function findCoverageManifests(
  inputPath: string,
  compiledFiles: readonly string[],
  explicitPath?: string,
): string[] {
  if (explicitPath !== undefined) {
    return [resolve(explicitPath)];
  }

  const candidates = new Set<string>();
  const resolvedInput = resolve(inputPath);
  if (existsSync(resolvedInput)) {
    const stat = statSync(resolvedInput);
    const dir = stat.isDirectory() ? resolvedInput : dirname(resolvedInput);
    candidates.add(resolve(dir, COVERAGE_MANIFEST_FILENAME));
  }
  for (const filePath of compiledFiles) {
    candidates.add(resolve(dirname(filePath), COVERAGE_MANIFEST_FILENAME));
  }

  const found: string[] = [];
  const seenReal = new Set<string>();
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      const realCandidate = realpathSync(candidate);
      if (!seenReal.has(realCandidate)) {
        seenReal.add(realCandidate);
        found.push(candidate);
      }
    }
  }
  return found;
}

/**
 * Locate the first `coverage.json` file for `inputPath`.
 *
 * When `explicitPath` is provided, it is returned directly (even if missing,
 * so callers report a clear not-found error). Otherwise, checks for a
 * `coverage.json` next to the target dyno(s).
 */
export function findCoverageManifest(
  inputPath: string,
  compiledFiles: readonly string[],
  explicitPath?: string,
): string | undefined {
  return findCoverageManifests(inputPath, compiledFiles, explicitPath)[0];
}

/**
 * Load and validate a `coverage.json` manifest against compiled dynos,
 * returning a `CoverageBundle` ready for local rendering or dashboard upload.
 */
export function loadAndValidateCoverage(
  manifestPath: string,
  compiled: readonly DynoCompileSuccess[],
  options: LoadCoverageOptions = {},
): LoadedCoverage {
  const resolvedManifest = resolve(manifestPath);
  const manifestDir = dirname(resolvedManifest);

  let rawText: string;
  try {
    rawText = readFileSync(resolvedManifest, 'utf8');
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new CoverageValidationError(
      resolvedManifest,
      `Failed to read coverage manifest: ${msg}`,
    );
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new CoverageValidationError(
      resolvedManifest,
      `Invalid JSON in coverage manifest: ${msg}`,
    );
  }

  let manifest;
  try {
    manifest = parseCoverageManifest(rawJson);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new CoverageValidationError(
      resolvedManifest,
      `Invalid coverage manifest: ${msg}`,
    );
  }

  const rootDir = resolveContainmentRoot(manifestDir, options.rootDir);
  const realRoot = realpathSync(rootDir);

  const docs: CoverageDocSnapshot[] = [];
  const docLinesById = new Map<string, readonly string[]>();
  let totalBytes = 0;

  for (const doc of manifest.docs) {
    if (isAbsolute(doc.path)) {
      throw new CoverageValidationError(
        resolvedManifest,
        `Doc "${doc.id}" path must be relative to coverage.json: "${doc.path}".`,
      );
    }

    const candidatePath = resolve(manifestDir, doc.path);
    let realDocPath: string;
    let docStat;
    try {
      docStat = statSync(candidatePath);
      if (!docStat.isFile()) {
        throw new CoverageValidationError(
          resolvedManifest,
          `Doc "${doc.id}" not found at "${doc.path}".`,
        );
      }
      realDocPath = realpathSync(candidatePath);
    } catch (error) {
      if (error instanceof CoverageValidationError) throw error;
      throw new CoverageValidationError(
        resolvedManifest,
        `Doc "${doc.id}" not found at "${doc.path}".`,
      );
    }

    if (escapesRoot(realRoot, realDocPath)) {
      throw new CoverageValidationError(
        resolvedManifest,
        `Doc "${doc.id}" escapes the repository root: "${doc.path}".`,
      );
    }

    if (docStat.size === 0) {
      throw new CoverageValidationError(
        resolvedManifest,
        `Doc "${doc.id}" is empty; coverage documents must contain at least one line.`,
      );
    }
    if (docStat.size > COVERAGE_LIMITS.maxDocBytes) {
      throw new CoverageValidationError(
        resolvedManifest,
        `Doc "${doc.id}" exceeds ${COVERAGE_LIMITS.maxDocBytes} bytes.`,
      );
    }

    let rawBytes: Buffer;
    try {
      rawBytes = readFileSync(realDocPath);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new CoverageValidationError(
        resolvedManifest,
        `Failed to read doc "${doc.id}" at "${doc.path}": ${msg}`,
      );
    }
    if (rawBytes.includes(0)) {
      throw new CoverageValidationError(
        resolvedManifest,
        `Doc "${doc.id}" appears to be binary; only UTF-8 text files are allowed.`,
      );
    }
    if (rawBytes.byteLength === 0) {
      throw new CoverageValidationError(
        resolvedManifest,
        `Doc "${doc.id}" is empty; coverage documents must contain at least one line.`,
      );
    }
    if (rawBytes.byteLength > COVERAGE_LIMITS.maxDocBytes) {
      throw new CoverageValidationError(
        resolvedManifest,
        `Doc "${doc.id}" exceeds ${COVERAGE_LIMITS.maxDocBytes} bytes.`,
      );
    }
    totalBytes += rawBytes.byteLength;
    if (totalBytes > COVERAGE_LIMITS.maxTotalBytes) {
      throw new CoverageValidationError(
        resolvedManifest,
        `Total coverage docs exceed ${COVERAGE_LIMITS.maxTotalBytes} bytes.`,
      );
    }

    let content: string;
    try {
      content = new TextDecoder('utf-8', {fatal: true}).decode(rawBytes);
    } catch {
      throw new CoverageValidationError(
        resolvedManifest,
        `Doc "${doc.id}" is not valid UTF-8 text.`,
      );
    }
    const lines = splitDocumentLines(content);
    const sha256 = createHash('sha256').update(rawBytes).digest('hex');

    docLinesById.set(doc.id, lines);
    docs.push({
      id: doc.id,
      label: doc.label ?? doc.id,
      ...(doc.subtitle === undefined ? {} : {subtitle: doc.subtitle}),
      sha256,
      lineCount: lines.length,
      content,
    });
  }

  const compiledByPath = new Map(
    compiled.map((entry) => [safeRealpath(entry.filePath), entry]),
  );

  const warnings: string[] = [];
  const mappings: CoverageMappingUpload[] = [];

  for (let i = 0; i < manifest.mappings.length; i++) {
    const mapping = manifest.mappings[i]!;
    if (isAbsolute(mapping.file)) {
      throw new CoverageValidationError(
        resolvedManifest,
        `Mapping #${i} file path must be relative to coverage.json: "${mapping.file}".`,
      );
    }

    const targetFilePath = resolve(manifestDir, mapping.file);
    let realTargetPath: string;
    try {
      const targetStat = statSync(targetFilePath);
      if (!targetStat.isFile()) {
        throw new CoverageValidationError(
          resolvedManifest,
          `Mapping #${i} references unknown dyno file "${mapping.file}".`,
        );
      }
      realTargetPath = realpathSync(targetFilePath);
    } catch (error) {
      if (error instanceof CoverageValidationError) throw error;
      throw new CoverageValidationError(
        resolvedManifest,
        `Mapping #${i} references unknown dyno file "${mapping.file}".`,
      );
    }

    if (escapesRoot(realRoot, realTargetPath)) {
      throw new CoverageValidationError(
        resolvedManifest,
        `Mapping #${i} dyno file escapes the repository root: "${mapping.file}".`,
      );
    }

    const dyno = compiledByPath.get(realTargetPath);
    if (dyno === undefined) {
      // Allow single-file / subset runs when the sibling dyno exists on disk,
      // while still failing on typos, non-dyno files, or deleted dyno files.
      if (isDynoFilePath(realTargetPath)) {
        continue;
      }
      throw new CoverageValidationError(
        resolvedManifest,
        `Mapping #${i} references non-dyno file "${mapping.file}".`,
      );
    }

    const matchingScenarios = dyno.ir.scenarios.filter((s) =>
      matchesScenarioId(s.id, mapping.scenarioId),
    );
    if (matchingScenarios.length === 0) {
      throw new CoverageValidationError(
        resolvedManifest,
        `Mapping #${i} references unknown scenario "${mapping.scenarioId}" in "${mapping.file}".`,
      );
    }
    if (matchingScenarios.length > 1) {
      throw new CoverageValidationError(
        resolvedManifest,
        `Mapping #${i} scenarioId "${mapping.scenarioId}" is ambiguous in "${mapping.file}".`,
      );
    }
    const scenario = matchingScenarios[0]!;

    let assertionIndex: number;
    let compiledAssertionId: string;

    if (mapping.assertionId !== undefined) {
      const matchingIndices: number[] = [];
      for (let aIdx = 0; aIdx < scenario.assertions.length; aIdx++) {
        if (
          matchesAssertionId(
            scenario.assertions[aIdx]!.id,
            scenario.id,
            mapping.assertionId,
          )
        ) {
          matchingIndices.push(aIdx);
        }
      }
      if (matchingIndices.length === 0) {
        throw new CoverageValidationError(
          resolvedManifest,
          `Mapping #${i} references unknown assertionId "${mapping.assertionId}" in scenario "${mapping.scenarioId}".`,
        );
      }
      if (matchingIndices.length > 1) {
        throw new CoverageValidationError(
          resolvedManifest,
          `Mapping #${i} assertionId "${mapping.assertionId}" is ambiguous in scenario "${mapping.scenarioId}".`,
        );
      }
      const idx = matchingIndices[0]!;
      if (
        mapping.assertionIndex !== undefined &&
        mapping.assertionIndex !== idx
      ) {
        throw new CoverageValidationError(
          resolvedManifest,
          `Mapping #${i} assertionId "${mapping.assertionId}" (index ${idx}) disagrees with assertionIndex ${mapping.assertionIndex} in scenario "${mapping.scenarioId}".`,
        );
      }
      assertionIndex = idx;
      compiledAssertionId = scenario.assertions[idx]!.id;
    } else {
      const idx = mapping.assertionIndex!;
      const assertion = scenario.assertions[idx];
      if (assertion === undefined) {
        throw new CoverageValidationError(
          resolvedManifest,
          `Mapping #${i} assertionIndex ${idx} out of bounds for scenario "${mapping.scenarioId}" (${scenario.assertions.length} assertion(s)).`,
        );
      }
      assertionIndex = idx;
      compiledAssertionId = assertion.id;
    }

    for (const ref of mapping.refs) {
      const lines = docLinesById.get(ref.doc);
      if (lines === undefined) {
        throw new CoverageValidationError(
          resolvedManifest,
          `Mapping #${i} references unknown doc "${ref.doc}".`,
        );
      }
      if (ref.end > lines.length) {
        throw new CoverageValidationError(
          resolvedManifest,
          `Mapping #${i} ref ${ref.doc}:${ref.start}-${ref.end} exceeds line count (${lines.length}).`,
        );
      }
      if (ref.quote !== undefined) {
        const snippet = lines.slice(ref.start - 1, ref.end).join('\n');
        const normalizedQuote = ref.quote.replace(/\r\n?/g, '\n');
        if (!snippet.includes(normalizedQuote)) {
          warnings.push(
            `Coverage drift: quote "${ref.quote}" not found in ${ref.doc}:${ref.start}-${ref.end} (${mapping.file} / ${mapping.scenarioId}).`,
          );
        }
      }
    }

    mappings.push({
      file: mapping.file,
      scenarioId: scenario.id,
      compiledAssertionId,
      assertionIndex,
      ...(mapping.note === undefined ? {} : {note: mapping.note}),
      refs: mapping.refs,
    });
  }

  const skillName = manifest.skillName ?? compiled[0]?.ir.target ?? 'skill';
  const title = manifest.title ?? `${skillName} coverage`;

  let bundle: CoverageBundle;
  try {
    bundle = parseCoverageBundle({
      version: manifest.version,
      title,
      skillName,
      docs,
      mappings,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new CoverageValidationError(
      resolvedManifest,
      `Invalid coverage bundle: ${msg}`,
    );
  }

  return {manifestPath: resolvedManifest, bundle, warnings};
}

const DYNO_FILE_EXT_RE = /\.dyno\.(?:[cm]?[jt]s|ya?ml)$/i;

function isDynoFilePath(filePath: string): boolean {
  return DYNO_FILE_EXT_RE.test(filePath);
}

function escapesRoot(realRoot: string, realPath: string): boolean {
  const rel = relative(realRoot, realPath);
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

function safeRealpath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
}

function splitDocumentLines(content: string): string[] {
  const normalized = content.replace(/\r\n?/g, '\n');
  const trimmed = normalized.endsWith('\n')
    ? normalized.slice(0, -1)
    : normalized;
  return trimmed.split('\n');
}

function stripSourcePrefix(id: string): string {
  const sep = id.indexOf('::');
  return sep === -1 ? id : id.slice(sep + 2);
}

function matchesAssertionId(
  compiledId: string,
  compiledScenarioId: string,
  authoredId: string,
): boolean {
  const unprefixed = stripSourcePrefix(compiledId);
  const scenarioSlug = stripSourcePrefix(compiledScenarioId).replace(
    /^scenario\./,
    '',
  );
  return (
    compiledId === authoredId ||
    unprefixed === authoredId ||
    unprefixed === `assertion.${scenarioSlug}.${authoredId}`
  );
}

function matchesScenarioId(compiledId: string, authoredId: string): boolean {
  const unprefixed = stripSourcePrefix(compiledId);
  return (
    compiledId === authoredId ||
    unprefixed === authoredId ||
    unprefixed === `scenario.${authoredId}`
  );
}

function resolveContainmentRoot(
  startDir: string,
  explicitRoot: string | undefined,
): string {
  if (explicitRoot !== undefined) return resolve(explicitRoot);
  let cur = resolve(startDir);
  while (true) {
    if (existsSync(resolve(cur, '.git'))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return resolve(startDir, '..');
    cur = parent;
  }
}
