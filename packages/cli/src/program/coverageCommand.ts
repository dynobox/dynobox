/** Action handler for `dynobox coverage render [path]`. */

import {spawn} from 'node:child_process';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

import {CommanderError} from 'commander';

import {renderCoverageHtml} from '../render/coverageHtml.js';
import {renderConfigErrorMessage} from '../render/index.js';
import {compileDynos} from './compileDynos.js';
import {
  COVERAGE_MANIFEST_FILENAME,
  CoverageValidationError,
  findCoverageManifest,
  loadAndValidateCoverage,
} from './coverage.js';
import {discoverDynos} from './discoverDynos.js';
import type {OutputWriter} from './execute.js';
import {configErrorExitCode} from './exitCodes.js';

export type CoverageRenderFlags = {
  coverage?: string;
  out?: string;
  open?: boolean;
  config?: string;
};

export type CoverageRenderActionInput = {
  targetPath: string | undefined;
  commandFlags: CoverageRenderFlags;
  writeStdout: OutputWriter;
  writeStderr: OutputWriter;
  openFile?: (filePath: string) => void;
};

export async function coverageRenderAction(
  input: CoverageRenderActionInput,
): Promise<void> {
  const {targetPath, commandFlags, writeStdout, writeStderr} = input;
  const inputLabel = targetPath ?? '.';

  let discovered;
  try {
    discovered = await discoverDynos(targetPath, {
      ...(commandFlags.config === undefined
        ? {}
        : {configPath: commandFlags.config}),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    writeStderr(renderConfigErrorMessage('coverage', inputLabel, msg));
    throw new CommanderError(
      configErrorExitCode,
      'dynobox.config',
      'discovery failed',
    );
  }
  const compiledResult = await compileDynos(discovered.files);
  if (compiledResult.errors.length > 0) {
    for (const error of compiledResult.errors) {
      writeStderr(
        renderConfigErrorMessage('coverage', error.filePath, error.message),
      );
    }
    throw new CommanderError(
      configErrorExitCode,
      'dynobox.config',
      'dyno compilation failed',
    );
  }

  const manifestPath = findCoverageManifest(
    discovered.files,
    commandFlags.coverage,
  );
  if (manifestPath === undefined) {
    const msg = `No ${COVERAGE_MANIFEST_FILENAME} found next to the dyno files in "${inputLabel}".`;
    writeStderr(renderConfigErrorMessage('coverage', inputLabel, msg));
    throw new CommanderError(configErrorExitCode, 'dynobox.coverage', msg);
  }

  let loaded;
  try {
    loaded = loadAndValidateCoverage(manifestPath, compiledResult.compiled);
  } catch (error) {
    if (error instanceof CoverageValidationError) {
      writeStderr(
        renderConfigErrorMessage('coverage', error.filePath, error.message),
      );
      throw new CommanderError(
        configErrorExitCode,
        'dynobox.coverage',
        error.message,
      );
    }
    throw error;
  }

  for (const warning of loaded.warnings) {
    writeStderr(`warning: ${warning}\n`);
  }

  const html = renderCoverageHtml({
    manifestPath: loaded.manifestPath,
    bundle: loaded.bundle,
    compiled: compiledResult.compiled,
  });

  const outPath = resolveOutputPath(commandFlags.out, commandFlags.open);
  mkdirSync(dirname(outPath), {recursive: true});
  writeFileSync(outPath, html, 'utf8');
  writeStdout(`Wrote coverage report to ${outPath}\n`);

  if (commandFlags.open === true) {
    const opener =
      input.openFile ??
      ((filePath: string) => openInBrowser(filePath, writeStderr));
    opener(outPath);
  }
}

function resolveOutputPath(
  explicitOut: string | undefined,
  shouldOpen: boolean | undefined,
): string {
  if (explicitOut !== undefined) return resolve(explicitOut);
  if (shouldOpen === true) {
    const dir = mkdtempSync(join(tmpdir(), 'dynobox-coverage-'));
    return join(dir, 'coverage.html');
  }
  return resolve('coverage.html');
}

function openInBrowser(filePath: string, writeStderr: OutputWriter): void {
  const cmd =
    process.platform === 'darwin'
      ? 'open'
      : process.platform === 'win32'
        ? 'rundll32'
        : 'xdg-open';
  const args =
    process.platform === 'win32'
      ? ['url.dll,FileProtocolHandler', pathToFileURL(filePath).href]
      : [filePath];
  const child = spawn(cmd, args, {detached: true, stdio: 'ignore'});
  child.on('error', (error) => {
    writeStderr(
      `warning: Failed to open coverage report in browser: ${error.message}\n`,
    );
  });
  child.unref();
}
