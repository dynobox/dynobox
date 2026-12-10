import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import type {CoverageBundle} from '@dynobox/run-schema';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {executeCli} from './execute.js';
import {uploadRun} from './uploadRun.js';

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, {recursive: true, force: true});
  }
});

function makeFixtureDir(): {root: string; dynoDir: string} {
  const root = mkdtempSync(join(tmpdir(), 'dynobox-upload-cov-'));
  tempDirs.push(root);
  mkdirSync(join(root, '.git'));
  const dynoDir = join(root, 'dyno');
  mkdirSync(dynoDir);
  writeFileSync(join(root, 'SKILL.md'), '# Demo\nCreate OUT.md.\n');
  writeFileSync(
    join(dynoDir, 'demo.dyno.mjs'),
    `export default {
  name: '[demo] upload',
  target: 'demo',
  scenarios: [{
    id: 'one',
    name: 'one',
    prompt: 'Create OUT.md',
    assertions: [{ type: 'artifact.exists', path: 'OUT.md' }],
  }],
};`,
  );
  return {root, dynoDir};
}

describe('--upload-coverage and --save-all flags', () => {
  it('rejects --upload-coverage without --save-run', async () => {
    const {dynoDir} = makeFixtureDir();
    const stderr: string[] = [];
    const result = await executeCli(['run', dynoDir, '--upload-coverage'], {
      writeStdout: () => {},
      writeStderr: (s) => stderr.push(s),
    });
    expect(result.exitCode).toBe(1);
    expect(stderr.join('')).toContain('--upload-coverage requires --save-run');
  });

  it('fails fast when --upload-coverage --save-run has no coverage.json', async () => {
    const {dynoDir} = makeFixtureDir();
    const stderr: string[] = [];
    const result = await executeCli(
      ['run', dynoDir, '--save-run', '--upload-coverage'],
      {
        writeStdout: () => {},
        writeStderr: (s) => stderr.push(s),
      },
    );
    expect(result.exitCode).toBe(1);
    expect(stderr.join('')).toContain('No coverage.json found');
  });

  it('warns and continues on --save-all when no coverage.json is present', async () => {
    const {root, dynoDir} = makeFixtureDir();
    const stderr: string[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({error: 'unauth'}), {status: 401}),
      );

    const result = await executeCli(['run', dynoDir, '--save-all'], {
      env: {
        HOME: root,
        DYNOBOX_TOKEN: 'tok_test',
        DYNOBOX_API_URL: 'https://api.example.test',
      },
      writeStdout: () => {},
      writeStderr: (s) => stderr.push(s),
    });

    // Fails at auth preflight (after warning about missing coverage.json), NOT at coverage check
    expect(result.exitCode).toBe(1);
    expect(stderr.join('')).toContain(
      'warning: no coverage.json found; skipping coverage upload.',
    );
    expect(fetchSpy).toHaveBeenCalled();
  });

  it('rejects --upload-coverage with DYNOBOX_UPLOAD_URL', async () => {
    const {root, dynoDir} = makeFixtureDir();
    const stderr: string[] = [];
    const result = await executeCli(
      ['run', dynoDir, '--save-run', '--upload-coverage'],
      {
        env: {
          HOME: root,
          DYNOBOX_UPLOAD_URL: 'https://custom.example.test/upload',
        },
        writeStdout: () => {},
        writeStderr: (s) => stderr.push(s),
      },
    );
    expect(result.exitCode).toBe(1);
    expect(stderr.join('')).toContain(
      '--upload-coverage cannot be used with DYNOBOX_UPLOAD_URL',
    );
  });

  it('fails fast on --save-all when coverage.json exists but is invalid', async () => {
    const {root, dynoDir} = makeFixtureDir();
    writeFileSync(join(dynoDir, 'coverage.json'), '{not valid json');
    const stderr: string[] = [];
    const result = await executeCli(['run', dynoDir, '--save-all'], {
      env: {
        HOME: root,
        DYNOBOX_TOKEN: 'tok_test',
        DYNOBOX_API_URL: 'https://api.example.test',
      },
      writeStdout: () => {},
      writeStderr: (s) => stderr.push(s),
    });
    expect(result.exitCode).toBe(1);
    expect(stderr.join('')).toContain('Invalid JSON in coverage manifest');
  });

  it('fails fast on --save-all --upload-coverage when coverage.json is missing', async () => {
    const {root, dynoDir} = makeFixtureDir();
    const stderr: string[] = [];
    const result = await executeCli(
      ['run', dynoDir, '--save-all', '--upload-coverage'],
      {
        env: {HOME: root},
        writeStdout: () => {},
        writeStderr: (s) => stderr.push(s),
      },
    );
    expect(result.exitCode).toBe(1);
    expect(stderr.join('')).toContain('No coverage.json found');
  });
});

const SAMPLE_BUNDLE: CoverageBundle = {
  version: 1,
  title: 'Demo Coverage',
  skillName: 'demo',
  docs: [
    {
      id: 'skill',
      label: 'SKILL.md',
      sha256: 'a'.repeat(64),
      lineCount: 2,
      content: '# Demo\nCreate OUT.md.\n',
    },
  ],
  mappings: [
    {
      file: 'demo.dyno.mjs',
      scenarioId: 'one',
      compiledAssertionId: 'demo.dyno.mjs::assertion.one.0',
      assertionIndex: 0,
      refs: [{doc: 'skill', start: 2, end: 2}],
    },
  ],
};

function makeMinimalUploadInput(
  root: string,
  stderr: string[],
  coverageBundle: CoverageBundle = SAMPLE_BUNDLE,
) {
  return {
    cliVersion: '0.23.0',
    coverageBundle,
    cwd: root,
    dynos: [],
    env: {
      HOME: root,
      DYNOBOX_TOKEN: 'tok_test',
      DYNOBOX_API_URL: 'https://api.example.test',
    },
    inputPath: root,
    results: [],
    runFailed: false,
    startedAtMs: Date.now() - 100,
    writeStderr: (s: string) => stderr.push(s),
  };
}

describe('uploadRun with coverageBundle', () => {
  it('uploads coverage via PUT /runs/:id/coverage after run upload succeeds', async () => {
    const {root} = makeFixtureDir();
    const stderr: string[] = [];
    const calls: Array<{url: string; init: RequestInit | undefined}> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({url, init});
      if (url.endsWith('/runs')) {
        return Response.json(
          {id: 'run-42', url: 'https://dash.example.test/runs/run-42'},
          {status: 201},
        );
      }
      return Response.json({coverage: {runId: 'run-42'}}, {status: 200});
    });

    await uploadRun(makeMinimalUploadInput(root, stderr));

    expect(calls).toHaveLength(2);
    expect(calls[1]!.url).toBe('https://api.example.test/runs/run-42/coverage');
    expect(calls[1]!.init?.method).toBe('PUT');
    expect(calls[1]!.init?.body).toBe(JSON.stringify(SAMPLE_BUNDLE));
    expect(stderr.join('')).toContain('Uploaded skill coverage.');
  });

  it('logs a warning and does not throw when coverage PUT fails or network errors', async () => {
    const {root} = makeFixtureDir();
    const stderr: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/runs')) {
        return Response.json({id: 'run-42'}, {status: 201});
      }
      return Response.json(
        {error: {code: 'invalid_request', message: 'Bad bundle'}},
        {status: 400},
      );
    });

    await uploadRun(makeMinimalUploadInput(root, stderr));
    expect(stderr.join('')).toContain(
      'API returned HTTP 400 (invalid_request: Bad bundle)',
    );

    const stderrNet: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/runs')) {
        return Response.json({id: 'run-42'}, {status: 201});
      }
      throw new Error('network down');
    });

    await uploadRun(makeMinimalUploadInput(root, stderrNet));
    expect(stderrNet.join('')).toContain('upload request failed');
  });

  it('warns when POST /runs returns no id and skips PUT when POST /runs fails', async () => {
    const {root} = makeFixtureDir();
    const stderrNoId: string[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({}, {status: 201}));

    await uploadRun(makeMinimalUploadInput(root, stderrNoId));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(stderrNoId.join('')).toContain('run response did not include an id');

    fetchSpy.mockClear();
    const stderrPostFail: string[] = [];
    fetchSpy.mockResolvedValue(
      Response.json({error: {code: 'err', message: 'nope'}}, {status: 500}),
    );

    await uploadRun(makeMinimalUploadInput(root, stderrPostFail));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
