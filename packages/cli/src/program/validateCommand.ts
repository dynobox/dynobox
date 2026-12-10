/** Action handler for `dynobox validate [path]`. */

import {resolve} from 'node:path';

import {CommanderError} from 'commander';

import {
  renderConfigErrorMessage,
  renderJsonValidateOutput,
  type ValidateCoverageResult,
} from '../render/index.js';
import {
  colorStatus,
  createRenderContext,
  type RenderContext,
  symbol,
} from '../terminal/index.js';
import {displayPath} from '../util/displayPath.js';
import {reportConfigError} from '../util/reportConfigError.js';
import {compileDynos, type CompileDynosResult} from './compileDynos.js';
import {
  CoverageValidationError,
  findCoverageManifests,
  loadAndValidateCoverage,
} from './coverage.js';
import {discoverDynos, DynoPathNotFoundError} from './discoverDynos.js';
import type {ExecuteCliOptions, OutputWriter} from './execute.js';
import {configErrorExitCode} from './exitCodes.js';
import {validateReporterFormat} from './options.js';

export type ValidateCommandFlags = {
  reporter?: string;
  config?: string;
  verbose?: boolean;
  debug?: boolean;
};

export type ValidateCommandActionInput = {
  /** Optional file/directory; falls back to the current working directory. */
  configPath: string | undefined;
  commandFlags: ValidateCommandFlags;
  options?: Pick<
    ExecuteCliOptions,
    'color' | 'mode' | 'terminalWidth' | 'usePlainSymbols'
  >;
  writeStdout: OutputWriter;
  writeStderr: OutputWriter;
};

export async function validateCommandAction(
  input: ValidateCommandActionInput,
): Promise<void> {
  const {configPath, commandFlags, options, writeStdout, writeStderr} = input;
  const inputLabel = configPath ?? '.';
  const resolvedInputPath = resolve(inputLabel);
  const reporter = validateReporter(
    commandFlags.reporter,
    inputLabel,
    writeStderr,
  );

  const {files: filePaths, configPath: appliedConfigPath} =
    await discoverForValidate({
      configPath,
      resolvedInputPath,
      ...(commandFlags.config === undefined
        ? {}
        : {configFilePath: commandFlags.config}),
      reporter,
      writeStdout,
      writeStderr,
    });
  const result = await compileDynos(filePaths);
  const coverageErrors: {filePath: string; message: string}[] = [];
  const coverageWarnings: string[] = [];
  if (result.errors.length === 0 && result.compiled.length > 0) {
    const manifestPaths = findCoverageManifests(filePaths);
    for (const manifestPath of manifestPaths) {
      try {
        const loaded = loadAndValidateCoverage(manifestPath, result.compiled);
        coverageWarnings.push(...loaded.warnings);
      } catch (error) {
        if (error instanceof CoverageValidationError) {
          coverageErrors.push({
            filePath: error.filePath,
            message: error.message,
          });
        } else {
          throw error;
        }
      }
    }
  }
  const coverage: ValidateCoverageResult = {
    errors: coverageErrors,
    warnings: coverageWarnings,
  };

  if (reporter === 'json') {
    writeStdout(renderJsonValidateOutput(result, filePaths, coverage));
  } else {
    for (const warning of coverage.warnings) {
      writeStderr(`warning: ${warning}\n`);
    }
    for (const error of [...result.errors, ...coverage.errors]) {
      writeStderr(
        renderConfigErrorMessage('validate', error.filePath, error.message),
      );
    }
    const ctx = createRenderContext(options, commandFlags);
    if (
      appliedConfigPath !== undefined &&
      (ctx.mode === 'verbose' || ctx.mode === 'debug')
    ) {
      writeStdout(
        renderVerboseValidateMetadata(resolvedInputPath, appliedConfigPath),
      );
    } else if (ctx.mode === 'verbose' || ctx.mode === 'debug') {
      writeStdout(renderVerboseValidateMetadata(resolvedInputPath, undefined));
    }
    writeStdout(renderTextValidateOutput(result, filePaths, coverage, ctx));
  }

  if (result.errors.length > 0 || coverage.errors.length > 0) {
    throw new CommanderError(
      configErrorExitCode,
      'dynobox.config',
      'validation failed',
    );
  }
}

type DiscoverForValidateInput = {
  configPath: string | undefined;
  resolvedInputPath: string;
  configFilePath?: string;
  reporter: ReturnType<typeof validateReporterFormat>;
  writeStdout: OutputWriter;
  writeStderr: OutputWriter;
};

async function discoverForValidate(
  input: DiscoverForValidateInput,
): Promise<{files: readonly string[]; configPath?: string}> {
  const {configPath, resolvedInputPath, reporter, writeStdout, writeStderr} =
    input;
  try {
    const result = await discoverDynos(configPath, {
      ...(input.configFilePath === undefined
        ? {}
        : {configPath: input.configFilePath}),
    });
    return result;
  } catch (error) {
    const label = configPath ?? resolvedInputPath;
    const message = discoveryErrorMessage(error);
    if (reporter === 'json') {
      writeStdout(
        renderJsonValidateOutput(
          {compiled: [], errors: [{filePath: label, message}]},
          [label],
        ),
      );
    } else {
      writeStderr(renderConfigErrorMessage('validate', label, message));
    }
    throw new CommanderError(
      configErrorExitCode,
      'dynobox.config',
      'discovery failed',
    );
  }
}

function renderVerboseValidateMetadata(
  searchPath: string,
  configPath: string | undefined,
): string {
  return `path: ${searchPath}\nconfig: ${configPath ?? 'none'}\n`;
}

function validateReporter(
  rawReporter: string | undefined,
  inputLabel: string,
  writeStderr: OutputWriter,
) {
  return reportConfigError(
    inputLabel,
    writeStderr,
    (label, message) => renderConfigErrorMessage('validate', label, message),
    () => validateReporterFormat(rawReporter),
  );
}

function discoveryErrorMessage(error: unknown): string {
  if (error instanceof DynoPathNotFoundError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function renderTextValidateOutput(
  result: CompileDynosResult,
  filePaths: readonly string[],
  coverage: ValidateCoverageResult,
  ctx: RenderContext,
): string {
  const valid = result.compiled.length;
  const failures = [
    ...(result.errors.length > 0 ? [`${result.errors.length} failed`] : []),
    ...(coverage.errors.length > 0
      ? [`${coverage.errors.length} coverage manifest(s) failed`]
      : []),
  ];
  const summary =
    failures.length === 0
      ? `Validated ${valid} dyno file(s).\n`
      : `Validated ${valid} dyno file(s); ${failures.join('; ')}.\n`;
  if (filePaths.length === 0) return summary;

  const compiledByPath = new Map(
    result.compiled.map((entry) => [entry.filePath, entry]),
  );
  const row = (status: 'pass' | 'fail', filePath: string, detail: string) =>
    `  ${colorStatus(ctx, symbol(ctx, status), status)}  ${displayPath(filePath)}   ${detail}\n`;
  const rows = [
    ...filePaths.map((filePath) => {
      const compiled = compiledByPath.get(filePath);
      return compiled === undefined
        ? row('fail', filePath, 'invalid')
        : row('pass', filePath, `${compiled.ir.scenarios.length} scenario(s)`);
    }),
    ...coverage.errors.map((error) => row('fail', error.filePath, 'invalid')),
  ];

  return `${rows.join('')}\n${summary}`;
}
