import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterEach, describe, expect, it} from 'vitest';

import {compileDynos} from './compileDynos.js';
import {
  CoverageValidationError,
  findCoverageManifest,
  findCoverageManifests,
  loadAndValidateCoverage,
} from './coverage.js';
import {validateCommandAction} from './validateCommand.js';

const tempDirs: string[] = [];

function makeTempSkillDir(): {
  root: string;
  dynoDir: string;
  dynoPath: string;
  skillPath: string;
} {
  const root = mkdtempSync(join(tmpdir(), 'dynobox-cov-'));
  tempDirs.push(root);
  mkdirSync(join(root, '.git'));
  const skillDir = join(root, 'skills', 'demo');
  const dynoDir = join(skillDir, 'dyno');
  mkdirSync(dynoDir, {recursive: true});

  const skillPath = join(skillDir, 'SKILL.md');
  writeFileSync(
    skillPath,
    [
      '---',
      'name: demo',
      'description: Demo skill.',
      '---',
      '1. Run npm test.',
      '2. Never run git push.',
    ].join('\n'),
  );

  const dynoPath = join(dynoDir, 'demo.dyno.mjs');
  writeFileSync(
    dynoPath,
    `export default {
  name: '[demo] basic',
  target: 'demo',
  scenarios: [
    {
      id: 'happy',
      name: 'runs tests without pushing',
      prompt: 'Test it.',
      assertions: [
        { type: 'artifact.exists', path: 'README.md' },
        { id: 'no-push', type: 'artifact.notExists', path: 'PUSHED' },
      ],
    },
  ],
};`,
  );

  return {root, dynoDir, dynoPath, skillPath};
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, {recursive: true, force: true});
  }
});

describe('coverage loader and validator', () => {
  it('discovers, validates, and hydrates a valid dyno.coverage.json manifest', async () => {
    const {root, dynoDir, dynoPath} = makeTempSkillDir();
    const manifestPath = join(dynoDir, 'dyno.coverage.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        title: 'Demo Coverage',
        skillName: 'demo',
        docs: [{id: 'skill', label: 'SKILL.md', path: '../SKILL.md'}],
        mappings: [
          {
            file: 'demo.dyno.mjs',
            scenarioId: 'happy',
            assertionIndex: 0,
            note: 'Checks npm test.',
            refs: [{doc: 'skill', start: 5, end: 5, quote: 'npm test'}],
          },
          {
            file: 'demo.dyno.mjs',
            scenarioId: 'happy',
            assertionId: 'no-push',
            note: 'Forbids git push.',
            refs: [{doc: 'skill', start: 6, end: 6}],
          },
        ],
      }),
    );

    const {compiled} = await compileDynos([dynoPath], {cwd: root});
    expect(findCoverageManifest([dynoPath])).toBe(manifestPath);

    const loaded = loadAndValidateCoverage(manifestPath, compiled, {
      rootDir: root,
    });
    expect(loaded.warnings).toEqual([]);
    expect(loaded.bundle.docs).toHaveLength(1);
    expect(loaded.bundle.docs[0]!.lineCount).toBe(6);
    expect(loaded.bundle.docs[0]!.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(loaded.bundle.mappings).toHaveLength(2);
    expect(loaded.bundle.mappings[1]!.assertionIndex).toBe(1);
  });

  it('ignores a plain coverage.json written by other tools', () => {
    const {dynoDir, dynoPath} = makeTempSkillDir();
    // e.g. coverage.py `coverage json` output
    writeFileSync(
      join(dynoDir, 'coverage.json'),
      JSON.stringify({meta: {format: 3}, files: {}, totals: {}}),
    );
    expect(findCoverageManifests([dynoPath])).toEqual([]);
  });

  it('rejects paths escaping the repository root', async () => {
    const {root, dynoDir, dynoPath} = makeTempSkillDir();
    const outsidePath = join(tmpdir(), 'outside-doc.md');
    writeFileSync(outsidePath, 'secret');
    const manifestPath = join(dynoDir, 'dyno.coverage.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        docs: [{id: 'bad', path: '../../../../outside-doc.md'}],
        mappings: [],
      }),
    );

    const {compiled} = await compileDynos([dynoPath], {cwd: root});
    expect(() =>
      loadAndValidateCoverage(manifestPath, compiled, {rootDir: root}),
    ).toThrow(CoverageValidationError);
  });

  it('rejects out-of-bounds line ranges and unknown assertion targets', async () => {
    const {root, dynoDir, dynoPath} = makeTempSkillDir();
    const manifestPath = join(dynoDir, 'dyno.coverage.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        docs: [{id: 'skill', path: '../SKILL.md'}],
        mappings: [
          {
            file: 'demo.dyno.mjs',
            scenarioId: 'happy',
            assertionIndex: 0,
            refs: [{doc: 'skill', start: 1, end: 99}],
          },
        ],
      }),
    );

    const {compiled} = await compileDynos([dynoPath], {cwd: root});
    expect(() =>
      loadAndValidateCoverage(manifestPath, compiled, {rootDir: root}),
    ).toThrow(/exceeds line count/);

    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        docs: [{id: 'skill', path: '../SKILL.md'}],
        mappings: [
          {
            file: 'demo.dyno.mjs',
            scenarioId: 'happy',
            assertionId: 'does-not-exist',
            refs: [{doc: 'skill', start: 1, end: 1}],
          },
        ],
      }),
    );
    expect(() =>
      loadAndValidateCoverage(manifestPath, compiled, {rootDir: root}),
    ).toThrow(/unknown assertionId/);
  });

  it('emits a drift warning when a ref quote does not match the lines', async () => {
    const {root, dynoDir, dynoPath} = makeTempSkillDir();
    const manifestPath = join(dynoDir, 'dyno.coverage.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        docs: [{id: 'skill', path: '../SKILL.md'}],
        mappings: [
          {
            file: 'demo.dyno.mjs',
            scenarioId: 'happy',
            assertionIndex: 0,
            refs: [{doc: 'skill', start: 5, end: 5, quote: 'old phrase'}],
          },
        ],
      }),
    );

    const {compiled} = await compileDynos([dynoPath], {cwd: root});
    const loaded = loadAndValidateCoverage(manifestPath, compiled, {
      rootDir: root,
    });
    expect(loaded.warnings).toHaveLength(1);
    expect(loaded.warnings[0]).toContain('Coverage drift');
  });

  it('filters mappings to the compiled subset when sibling dyno files exist on disk', async () => {
    const {root, dynoDir, dynoPath} = makeTempSkillDir();
    writeFileSync(
      join(dynoDir, 'other.dyno.mjs'),
      `export default { name: '[demo] other', target: 'demo', scenarios: [] };`,
    );
    const manifestPath = join(dynoDir, 'dyno.coverage.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        docs: [{id: 'skill', path: '../SKILL.md'}],
        mappings: [
          {
            file: 'demo.dyno.mjs',
            scenarioId: 'happy',
            assertionIndex: 0,
            refs: [{doc: 'skill', start: 5, end: 5}],
          },
          {
            file: 'other.dyno.mjs',
            scenarioId: 'other-scen',
            assertionIndex: 0,
            refs: [{doc: 'skill', start: 6, end: 6}],
          },
        ],
      }),
    );

    // Compile only demo.dyno.mjs (simulating a single-file run)
    const {compiled} = await compileDynos([dynoPath], {cwd: root});
    const loaded = loadAndValidateCoverage(manifestPath, compiled, {
      rootDir: root,
    });
    expect(loaded.bundle.mappings).toHaveLength(1);
    expect(loaded.bundle.mappings[0]!.file).toBe('demo.dyno.mjs');
  });

  it('normalizes trailing newlines and CRLF line endings for line counts and quote checks', async () => {
    const {root, dynoDir, dynoPath, skillPath} = makeTempSkillDir();
    writeFileSync(skillPath, 'line 1\r\nline 2\r\n');
    const manifestPath = join(dynoDir, 'dyno.coverage.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        docs: [{id: 'skill', path: '../SKILL.md'}],
        mappings: [
          {
            file: 'demo.dyno.mjs',
            scenarioId: 'happy',
            assertionIndex: 0,
            refs: [{doc: 'skill', start: 1, end: 2, quote: 'line 1\nline 2'}],
          },
        ],
      }),
    );

    const {compiled} = await compileDynos([dynoPath], {cwd: root});
    const loaded = loadAndValidateCoverage(manifestPath, compiled, {
      rootDir: root,
    });
    expect(loaded.bundle.docs[0]!.lineCount).toBe(2);
    expect(loaded.warnings).toEqual([]);

    // Ref to nonexistent line 3 (phantom trailing newline) must fail.
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        docs: [{id: 'skill', path: '../SKILL.md'}],
        mappings: [
          {
            file: 'demo.dyno.mjs',
            scenarioId: 'happy',
            assertionIndex: 0,
            refs: [{doc: 'skill', start: 1, end: 3}],
          },
        ],
      }),
    );
    expect(() =>
      loadAndValidateCoverage(manifestPath, compiled, {rootDir: root}),
    ).toThrow(/exceeds line count \(2\)/);
  });

  it('rejects non-dyno mapping.file, escaping mapping.file, and mismatched assertionId/assertionIndex', async () => {
    const {root, dynoDir, dynoPath} = makeTempSkillDir();
    const manifestPath = join(dynoDir, 'dyno.coverage.json');
    const {compiled} = await compileDynos([dynoPath], {cwd: root});

    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        docs: [{id: 'skill', path: '../SKILL.md'}],
        mappings: [
          {
            file: '../SKILL.md',
            scenarioId: 'happy',
            assertionIndex: 0,
            refs: [{doc: 'skill', start: 1, end: 1}],
          },
        ],
      }),
    );
    expect(() =>
      loadAndValidateCoverage(manifestPath, compiled, {rootDir: root}),
    ).toThrow(/non-dyno file/);

    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        docs: [{id: 'skill', path: '../SKILL.md'}],
        mappings: [
          {
            file: 'demo.dyno.mjs',
            scenarioId: 'happy',
            assertionId: 'no-push',
            assertionIndex: 0,
            refs: [{doc: 'skill', start: 1, end: 1}],
          },
        ],
      }),
    );
    expect(() =>
      loadAndValidateCoverage(manifestPath, compiled, {rootDir: root}),
    ).toThrow(/disagrees with assertionIndex/);

    // Escaping mapping.file via symlink outside rootDir
    const outsideDyno = join(tmpdir(), `outside-${Date.now()}.dyno.mjs`);
    writeFileSync(outsideDyno, 'export default {};');
    const escapeLink = join(dynoDir, 'escape.dyno.mjs');
    symlinkSync(outsideDyno, escapeLink);
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        docs: [{id: 'skill', path: '../SKILL.md'}],
        mappings: [
          {
            file: 'escape.dyno.mjs',
            scenarioId: 'happy',
            assertionIndex: 0,
            refs: [{doc: 'skill', start: 1, end: 1}],
          },
        ],
      }),
    );
    try {
      expect(() =>
        loadAndValidateCoverage(manifestPath, compiled, {rootDir: root}),
      ).toThrow(/escapes the repository root/);
    } finally {
      rmSync(outsideDyno, {force: true});
    }

    // Invalid UTF-8 bytes without NUL are rejected
    writeFileSync(
      join(root, 'skills', 'demo', 'BAD.md'),
      Buffer.from([0xff, 0xfe, 0x41]),
    );
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        docs: [{id: 'bad', path: '../BAD.md'}],
        mappings: [],
      }),
    );
    expect(() =>
      loadAndValidateCoverage(manifestPath, compiled, {rootDir: root}),
    ).toThrow(/not valid UTF-8/);
  });

  it('reports coverage errors apart from dyno files in validate output', async () => {
    const {dynoDir, dynoPath} = makeTempSkillDir();
    const manifestPath = join(dynoDir, 'dyno.coverage.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        docs: [{id: 'skill', path: '../SKILL.md'}],
        mappings: [
          {
            file: 'demo.dyno.mjs',
            scenarioId: 'happy',
            assertionIndex: 99,
            refs: [{doc: 'skill', start: 1, end: 1}],
          },
        ],
      }),
    );

    expect(findCoverageManifests([dynoPath])).toEqual([manifestPath]);

    let stdout = '';
    await expect(
      validateCommandAction({
        configPath: dynoDir,
        commandFlags: {reporter: 'json'},
        writeStdout: (chunk) => {
          stdout += chunk;
        },
        writeStderr: () => {},
      }),
    ).rejects.toThrow();

    const records = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const covRecord = records.find((r) => r['filePath'] === manifestPath);
    expect(covRecord).toBeDefined();
    expect(covRecord!['type']).toBe('coverage');
    expect(covRecord!['status']).toBe('invalid');
    expect((covRecord!['error'] as {message: string}).message).toContain(
      'out of bounds',
    );
    expect(records.filter((r) => r['type'] === 'file')).toEqual([
      expect.objectContaining({filePath: dynoPath, status: 'valid'}),
    ]);
    expect(records.find((r) => r['type'] === 'summary')).toMatchObject({
      status: 'failed',
      totals: {files: 1, valid: 1, invalid: 0},
      coverage: {invalid: 1},
    });

    let textStdout = '';
    await expect(
      validateCommandAction({
        configPath: dynoDir,
        commandFlags: {},
        writeStdout: (chunk) => {
          textStdout += chunk;
        },
        writeStderr: () => {},
      }),
    ).rejects.toThrow('validation failed');
    expect(textStdout).toContain(
      'Validated 1 dyno file(s); 1 coverage manifest(s) failed.',
    );

    // Drift warning surfaced in JSON summary
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        docs: [{id: 'skill', path: '../SKILL.md'}],
        mappings: [
          {
            file: 'demo.dyno.mjs',
            scenarioId: 'happy',
            assertionIndex: 0,
            refs: [{doc: 'skill', start: 5, end: 5, quote: 'drifted text'}],
          },
        ],
      }),
    );
    let warnStdout = '';
    await validateCommandAction({
      configPath: dynoDir,
      commandFlags: {reporter: 'json'},
      writeStdout: (chunk) => {
        warnStdout += chunk;
      },
      writeStderr: () => {},
    });
    const warnRecords = warnStdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const summary = warnRecords.find((r) => r['type'] === 'summary');
    expect(summary?.['warnings']).toEqual([
      expect.stringContaining('Coverage drift'),
    ]);
  });

  it('checks only manifests next to dyno files, whichever path is validated', async () => {
    const {root, dynoDir} = makeTempSkillDir();
    const skillDir = join(root, 'skills', 'demo');
    const badManifest = JSON.stringify({
      version: 1,
      docs: [{id: 'skill', path: 'SKILL.md'}],
      mappings: [
        {
          file: 'dyno/demo.dyno.mjs',
          scenarioId: 'happy',
          assertionId: 'typo',
          refs: [{doc: 'skill', start: 1, end: 1}],
        },
      ],
    });
    const validate = (configPath: string) =>
      validateCommandAction({
        configPath,
        commandFlags: {},
        writeStdout: () => {},
        writeStderr: () => {},
      });

    // Not next to a dyno file: ignored even when its directory is the input.
    writeFileSync(join(skillDir, 'dyno.coverage.json'), badManifest);
    for (const configPath of [root, skillDir]) {
      await expect(validate(configPath)).resolves.toBeUndefined();
    }

    // Next to the dyno file: checked for every input path.
    rmSync(join(skillDir, 'dyno.coverage.json'));
    writeFileSync(
      join(dynoDir, 'dyno.coverage.json'),
      badManifest
        .replace('"SKILL.md"', '"../SKILL.md"')
        .replace('"dyno/demo.dyno.mjs"', '"demo.dyno.mjs"'),
    );
    for (const configPath of [root, skillDir, dynoDir]) {
      await expect(validate(configPath)).rejects.toThrow('validation failed');
    }
  });
});
