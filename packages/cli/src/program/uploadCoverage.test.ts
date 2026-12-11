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

function mockAuthEnv(root: string): Record<string, string> {
  return {
    HOME: root,
    DYNOBOX_TOKEN: 'tok_test',
    DYNOBOX_API_URL: 'https://api.example.test',
  };
}

async function runCli(args: string[], env: Record<string, string>) {
  const stderr: string[] = [];
  const result = await executeCli(args, {
    env,
    writeStdout: () => {},
    writeStderr: (s) => stderr.push(s),
  });
  return {exitCode: result.exitCode, stderr: stderr.join('')};
}

describe('--upload-coverage and --save-all flags', () => {
  it('rejects --upload-coverage without --save-run', async () => {
    const {root, dynoDir} = makeFixtureDir();
    const {exitCode, stderr} = await runCli(
      ['run', dynoDir, '--upload-coverage'],
      {HOME: root},
    );
    expect(exitCode).toBe(1);
    expect(stderr).toContain('--upload-coverage requires --save-run');
  });

  it('fails fast when --upload-coverage --save-run has no dyno.coverage.json', async () => {
    const {root, dynoDir} = makeFixtureDir();
    const {exitCode, stderr} = await runCli(
      ['run', dynoDir, '--save-run', '--upload-coverage'],
      {HOME: root},
    );
    expect(exitCode).toBe(1);
    expect(stderr).toContain('No dyno.coverage.json found');
  });

  it('warns and continues on --save-all when no dyno.coverage.json is present', async () => {
    const {root, dynoDir} = makeFixtureDir();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({error: 'unauth'}), {status: 401}),
      );

    const {exitCode, stderr} = await runCli(
      ['run', dynoDir, '--save-all'],
      mockAuthEnv(root),
    );

    // Fails at auth preflight (after warning about missing dyno.coverage.json), NOT at coverage check
    expect(exitCode).toBe(1);
    expect(stderr).toContain(
      'warning: no dyno.coverage.json found; skipping coverage upload.',
    );
    expect(fetchSpy).toHaveBeenCalled();
  });

  it('rejects --upload-coverage with DYNOBOX_UPLOAD_URL', async () => {
    const {root, dynoDir} = makeFixtureDir();
    const {exitCode, stderr} = await runCli(
      ['run', dynoDir, '--save-run', '--upload-coverage'],
      {
        HOME: root,
        DYNOBOX_UPLOAD_URL: 'https://custom.example.test/upload',
      },
    );
    expect(exitCode).toBe(1);
    expect(stderr).toContain(
      '--upload-coverage cannot be used with DYNOBOX_UPLOAD_URL',
    );
  });

  it('fails fast on --save-all when dyno.coverage.json exists but is invalid', async () => {
    const {root, dynoDir} = makeFixtureDir();
    writeFileSync(join(dynoDir, 'dyno.coverage.json'), '{not valid json');
    const {exitCode, stderr} = await runCli(
      ['run', dynoDir, '--save-all'],
      mockAuthEnv(root),
    );
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Invalid JSON in coverage manifest');
  });

  it('fails fast on --save-all --upload-coverage when dyno.coverage.json is missing', async () => {
    const {root, dynoDir} = makeFixtureDir();
    const {exitCode, stderr} = await runCli(
      ['run', dynoDir, '--save-all', '--upload-coverage'],
      {HOME: root},
    );
    expect(exitCode).toBe(1);
    expect(stderr).toContain('No dyno.coverage.json found');
  });

  it('rejects --save-all with DYNOBOX_UPLOAD_URL using the --save-all flag name', async () => {
    const {root, dynoDir} = makeFixtureDir();
    const {exitCode, stderr} = await runCli(['run', dynoDir, '--save-all'], {
      HOME: root,
      DYNOBOX_UPLOAD_URL: 'https://custom.example.test/upload',
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain(
      '--save-all cannot be used with DYNOBOX_UPLOAD_URL',
    );
  });

  it('handles multiple dyno.coverage.json manifests and emits drift warnings on valid manifests', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dynobox-multi-cov-'));
    tempDirs.push(root);
    mkdirSync(join(root, '.git'));

    for (const skill of ['alpha', 'beta']) {
      const sDir = join(root, skill);
      const dDir = join(sDir, 'dyno');
      mkdirSync(dDir, {recursive: true});
      writeFileSync(join(sDir, 'SKILL.md'), `# ${skill}\nRule line.\n`);
      writeFileSync(
        join(dDir, `${skill}.dyno.mjs`),
        `export default {
  name: '[${skill}] test',
  target: '${skill}',
  scenarios: [{
    id: 'one',
    name: 'one',
    prompt: 'Do it',
    assertions: [{ type: 'artifact.exists', path: 'OUT.md' }],
  }],
};`,
      );
      writeFileSync(
        join(dDir, 'dyno.coverage.json'),
        JSON.stringify({
          version: 1,
          docs: [{id: 'skill', path: '../SKILL.md'}],
          mappings: [
            {
              file: `${skill}.dyno.mjs`,
              scenarioId: 'one',
              assertionIndex: 0,
              refs: [{doc: 'skill', start: 2, end: 2, quote: 'stale quote'}],
            },
          ],
        }),
      );
    }

    const explicitRes = await runCli(
      ['run', root, '--save-run', '--upload-coverage'],
      {HOME: root},
    );
    expect(explicitRes.exitCode).toBe(1);
    expect(explicitRes.stderr).toContain('Found 2 dyno.coverage.json files');

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({error: 'unauth'}), {status: 401}),
      );
    const saveAllRes = await runCli(
      ['run', root, '--save-all'],
      mockAuthEnv(root),
    );
    expect(saveAllRes.stderr).toContain('Skipping coverage upload');
    expect(fetchSpy).toHaveBeenCalled();

    fetchSpy.mockClear();
    const singleRes = await runCli(
      ['run', join(root, 'alpha', 'dyno'), '--save-all'],
      mockAuthEnv(root),
    );
    expect(singleRes.stderr).toContain('Coverage drift');
    expect(fetchSpy).toHaveBeenCalled();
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
    env: mockAuthEnv(root),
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
