/** Machine-readable validation output for `dynobox validate --reporter json`. */

import type {CompileDynosResult} from '../program/compileDynos.js';

const VALIDATE_SCHEMA = 'dynobox.validate.v1';

/** Coverage manifest results, kept apart from the dyno file counts. */
export type ValidateCoverageResult = {
  errors: readonly {filePath: string; message: string}[];
  warnings: readonly string[];
};

const NO_COVERAGE: ValidateCoverageResult = {errors: [], warnings: []};

export function renderJsonValidateOutput(
  result: CompileDynosResult,
  filePaths: readonly string[],
  coverage: ValidateCoverageResult = NO_COVERAGE,
): string {
  const compiledByPath = new Map(
    result.compiled.map((entry) => [entry.filePath, entry]),
  );
  const errorsByPath = new Map(
    result.errors.map((error) => [error.filePath, error]),
  );

  const fileRecords = filePaths.map((filePath) => {
    const compiled = compiledByPath.get(filePath);
    if (compiled !== undefined) {
      return {
        schema: VALIDATE_SCHEMA,
        type: 'file',
        filePath,
        status: 'valid',
        name: compiled.ir.name ?? null,
        scenarios: compiled.ir.scenarios.length,
      };
    }
    return {
      schema: VALIDATE_SCHEMA,
      type: 'file',
      filePath,
      status: 'invalid',
      error: {message: errorsByPath.get(filePath)?.message ?? 'invalid'},
    };
  });

  const coverageRecords = coverage.errors.map((error) => ({
    schema: VALIDATE_SCHEMA,
    type: 'coverage',
    filePath: error.filePath,
    status: 'invalid',
    error: {message: error.message},
  }));

  const records = [
    ...fileRecords,
    ...coverageRecords,
    summaryRecord(result, coverage),
  ];
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

function summaryRecord(
  result: CompileDynosResult,
  coverage: ValidateCoverageResult,
) {
  const valid = result.compiled.length;
  const invalid = result.errors.length;
  const coverageInvalid = coverage.errors.length;
  return {
    schema: VALIDATE_SCHEMA,
    type: 'summary',
    status: invalid === 0 && coverageInvalid === 0 ? 'passed' : 'failed',
    totals: {
      files: valid + invalid,
      valid,
      invalid,
    },
    ...(coverageInvalid > 0 ? {coverage: {invalid: coverageInvalid}} : {}),
    ...(coverage.warnings.length > 0 ? {warnings: [...coverage.warnings]} : {}),
  };
}
