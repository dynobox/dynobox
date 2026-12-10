import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterEach, describe, expect, it, vi} from 'vitest';

import {executeCli} from './execute.js';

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
    const {dynoDir} = makeFixtureDir();
    const stderr: string[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({error: 'unauth'}), {status: 401}),
      );

    const result = await executeCli(['run', dynoDir, '--save-all'], {
      env: {
        DYNOBOX_API_TOKEN: 'tok_test',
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
});
