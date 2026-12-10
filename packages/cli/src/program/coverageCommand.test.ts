import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterEach, describe, expect, it} from 'vitest';

import {coverageRenderAction} from './coverageCommand.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, {recursive: true, force: true});
  }
});

describe('coverageRenderAction', () => {
  it('renders coverage HTML to --out and invokes opener when --open is set', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dynobox-cov-cmd-'));
    tempDirs.push(root);
    mkdirSync(join(root, '.git'));
    const dynoDir = join(root, 'dyno');
    mkdirSync(dynoDir);
    writeFileSync(join(root, 'SKILL.md'), '# Skill\nCreate OUT.md.\n');
    writeFileSync(
      join(dynoDir, 'sample.dyno.mjs'),
      `export default {
  name: '[sample] test',
  target: 'sample',
  scenarios: [{
    id: 'one',
    name: 'creates OUT.md',
    prompt: 'Create OUT.md',
    assertions: [{ type: 'artifact.exists', path: 'OUT.md' }],
  }],
};`,
    );
    writeFileSync(
      join(dynoDir, 'dyno.coverage.json'),
      JSON.stringify({
        version: 1,
        title: 'Sample Coverage',
        skillName: 'sample',
        docs: [{id: 'skill', label: 'SKILL.md', path: '../SKILL.md'}],
        mappings: [
          {
            file: 'sample.dyno.mjs',
            scenarioId: 'one',
            assertionIndex: 0,
            refs: [{doc: 'skill', start: 2, end: 2}],
          },
        ],
      }),
    );

    const outPath = join(root, 'out', 'index.html');
    const stdout: string[] = [];
    const stderr: string[] = [];
    const opened: string[] = [];

    await coverageRenderAction({
      targetPath: dynoDir,
      commandFlags: {out: outPath, open: true},
      writeStdout: (s) => stdout.push(s),
      writeStderr: (s) => stderr.push(s),
      openFile: (p) => opened.push(p),
    });

    expect(stderr).toEqual([]);
    expect(stdout.join('')).toContain(outPath);
    expect(existsSync(outPath)).toBe(true);
    expect(readFileSync(outPath, 'utf8')).toContain('Sample Coverage');
    expect(opened).toEqual([outPath]);
  });

  it('fails cleanly when no dyno.coverage.json is found', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dynobox-cov-missing-'));
    tempDirs.push(root);
    writeFileSync(
      join(root, 'sample.dyno.mjs'),
      `export default {
  name: '[sample] test',
  target: 'sample',
  scenarios: [{ id: 'one', name: 'one', prompt: 'Do it.', assertions: [] }],
};`,
    );

    const stderr: string[] = [];
    await expect(
      coverageRenderAction({
        targetPath: root,
        commandFlags: {},
        writeStdout: () => {},
        writeStderr: (s) => stderr.push(s),
      }),
    ).rejects.toThrow(/No dyno\.coverage\.json found/);
    expect(stderr.join('')).toContain('No dyno.coverage.json found');
  });

  it('fails with config error when target path does not exist', async () => {
    const stderr: string[] = [];
    await expect(
      coverageRenderAction({
        targetPath: '/tmp/dynobox-nonexistent-coverage-path-12345',
        commandFlags: {},
        writeStdout: () => {},
        writeStderr: (s) => stderr.push(s),
      }),
    ).rejects.toThrow(/discovery failed/);
    expect(stderr.join('')).toContain('error:');
  });

  it('supports --coverage override, emits drift warnings, and reports invalid manifests', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dynobox-cov-override-'));
    tempDirs.push(root);
    mkdirSync(join(root, '.git'));
    const dynoDir = join(root, 'dyno');
    mkdirSync(dynoDir);
    writeFileSync(join(root, 'SKILL.md'), '# Skill\nCreate OUT.md.\n');
    writeFileSync(
      join(dynoDir, 'sample.dyno.mjs'),
      `export default {
  name: '[sample] test',
  target: 'sample',
  scenarios: [{
    id: 'one',
    name: 'one',
    prompt: 'Create OUT.md',
    assertions: [{ type: 'artifact.exists', path: 'OUT.md' }],
  }],
};`,
    );
    const customManifest = join(dynoDir, 'custom-coverage.json');
    writeFileSync(
      customManifest,
      JSON.stringify({
        version: 1,
        docs: [{id: 'skill', label: 'SKILL.md', path: '../SKILL.md'}],
        mappings: [
          {
            file: 'sample.dyno.mjs',
            scenarioId: 'one',
            assertionIndex: 0,
            refs: [{doc: 'skill', start: 2, end: 2, quote: 'old quote'}],
          },
        ],
      }),
    );

    const outPath = join(root, 'report.html');
    const stderr: string[] = [];
    await coverageRenderAction({
      targetPath: dynoDir,
      commandFlags: {coverage: customManifest, out: outPath},
      writeStdout: () => {},
      writeStderr: (s) => stderr.push(s),
    });
    expect(existsSync(outPath)).toBe(true);
    expect(stderr.join('')).toContain('Coverage drift');

    writeFileSync(customManifest, '{bad json');
    const errOut: string[] = [];
    await expect(
      coverageRenderAction({
        targetPath: dynoDir,
        commandFlags: {coverage: customManifest, out: outPath},
        writeStdout: () => {},
        writeStderr: (s) => errOut.push(s),
      }),
    ).rejects.toThrow(/Invalid JSON/);
    expect(errOut.join('')).toContain('Invalid JSON');
  });
});
