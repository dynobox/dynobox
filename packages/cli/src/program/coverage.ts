/**
 * Discover, validate, and hydrate `coverage.json` skill coverage manifests
 * against compiled dyno IR.
 */

import {createHash} from 'node:crypto';
import {existsSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {dirname, isAbsolute, relative, resolve} from 'node:path';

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
 * Locate a `coverage.json` file for `inputPath`.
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
  if (explicitPath !== undefined) {
    return resolve(explicitPath);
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

  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return undefined;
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
    if (!existsSync(candidatePath) || !statSync(candidatePath).isFile()) {
      throw new CoverageValidationError(
        resolvedManifest,
        `Doc "${doc.id}" not found at "${doc.path}".`,
      );
    }

    const realDocPath = realpathSync(candidatePath);
    const relToRoot = relative(realRoot, realDocPath);
    if (relToRoot.startsWith('..') || isAbsolute(relToRoot)) {
      throw new CoverageValidationError(
        resolvedManifest,
        `Doc "${doc.id}" escapes the repository root: "${doc.path}".`,
      );
    }

    const rawBytes = readFileSync(realDocPath);
    if (rawBytes.includes(0)) {
      throw new CoverageValidationError(
        resolvedManifest,
        `Doc "${doc.id}" appears to be binary; only UTF-8 text files are allowed.`,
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

    const content = rawBytes.toString('utf8');
    const lines = content.split('\n');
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
    compiled.map((entry) => [resolve(entry.filePath), entry]),
  );

  const warnings: string[] = [];
  const mappings: CoverageMappingUpload[] = [];

  for (let i = 0; i < manifest.mappings.length; i++) {
    const mapping = manifest.mappings[i]!;
    const targetFilePath = resolve(manifestDir, mapping.file);
    const dyno = compiledByPath.get(targetFilePath);
    if (dyno === undefined) {
      // Allow single-file / subset runs when the sibling dyno exists on disk,
      // while still failing on typos or deleted dyno files.
      if (existsSync(targetFilePath) && statSync(targetFilePath).isFile()) {
        continue;
      }
      throw new CoverageValidationError(
        resolvedManifest,
        `Mapping #${i} references unknown dyno file "${mapping.file}".`,
      );
    }

    const scenario = dyno.ir.scenarios.find((s) =>
      matchesScenarioId(s.id, mapping.scenarioId),
    );
    if (scenario === undefined) {
      throw new CoverageValidationError(
        resolvedManifest,
        `Mapping #${i} references unknown scenario "${mapping.scenarioId}" in "${mapping.file}".`,
      );
    }

    let assertionIndex: number;
    let compiledAssertionId: string;

    if (mapping.assertionId !== undefined) {
      const idx = scenario.assertions.findIndex((a) =>
        matchesAssertionId(a.id, scenario.id, mapping.assertionId!),
      );
      if (idx === -1) {
        throw new CoverageValidationError(
          resolvedManifest,
          `Mapping #${i} references unknown assertionId "${mapping.assertionId}" in scenario "${mapping.scenarioId}".`,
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
        if (!snippet.includes(ref.quote)) {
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

  const bundle = parseCoverageBundle({
    version: manifest.version,
    title,
    skillName,
    docs,
    mappings,
  });

  return {manifestPath: resolvedManifest, bundle, warnings};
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
