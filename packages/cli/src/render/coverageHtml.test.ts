import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterEach, describe, expect, it} from 'vitest';

import {compileDynos} from '../program/compileDynos.js';
import {loadAndValidateCoverage} from '../program/coverage.js';
import {renderCoverageHtml} from './coverageHtml.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, {recursive: true, force: true});
  }
});

describe('renderCoverageHtml', () => {
  it('renders self-contained HTML with escaped JSON and hydrated assertions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dynobox-cov-html-'));
    tempDirs.push(root);
    mkdirSync(join(root, '.git'));
    const dynoDir = join(root, 'dyno');
    mkdirSync(dynoDir);
    writeFileSync(
      join(root, 'SKILL.md'),
      '# Demo\r\n<!-- comment --><script>Always run </script> safely.\r\n',
    );
    const dynoPath = join(dynoDir, 'demo.dyno.mjs');
    writeFileSync(
      dynoPath,
      `export default {
  name: '[demo] html',
  target: 'demo',
  scenarios: [{
    id: 'check',
    name: 'checks artifact',
    prompt: 'Check it.',
    assertions: [
      { type: 'artifact.exists', path: 'OUT.md' },
      { type: 'command.called', executable: 'rex' },
    ],
  }],
};`,
    );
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
            scenarioId: 'check',
            assertionIndex: 0,
            note: 'Verifies OUT.md.',
            refs: [{doc: 'skill', start: 2, end: 2}],
          },
          {
            file: 'demo.dyno.mjs',
            scenarioId: 'check',
            assertionIndex: 1,
            note: 'Runs rex.',
            refs: [{doc: 'skill', start: 1, end: 1}],
          },
          {
            file: 'demo.dyno.mjs',
            scenarioId: 'check',
            assertionIndex: 1,
            note: 'Also covers line 2.',
            refs: [{doc: 'skill', start: 2, end: 2}],
          },
        ],
      }),
    );

    const {compiled} = await compileDynos([dynoPath], {cwd: root});
    const loaded = loadAndValidateCoverage(manifestPath, compiled, {
      rootDir: root,
    });
    const html = renderCoverageHtml({
      manifestPath,
      bundle: loaded.bundle,
      compiled,
    });

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('Demo Coverage');
    expect(html).toContain('artifact.exists');
    expect(html).toContain('command.called(\\"rex\\")');
    expect(html).toContain('Runs rex. · Also covers line 2.');
    expect(html).toContain('\\u003c/script\\u003e');
    expect(html).not.toContain('<!-- comment --><script>');
    expect(html).not.toContain('Always run </script>');

    // Verify embedded JS parses with zero syntax errors.
    const scriptMatch = /<script>([\s\S]*)<\/script>/.exec(html);
    expect(scriptMatch).not.toBeNull();
    expect(() => new Function(scriptMatch![1]!)).not.toThrow();
  });

  it('scopes scenario IDs per file when multiple dyno files share a scenario id', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dynobox-cov-multi-'));
    tempDirs.push(root);
    mkdirSync(join(root, '.git'));
    const dynoDir = join(root, 'dyno');
    mkdirSync(dynoDir);
    writeFileSync(join(root, 'SKILL.md'), '# Multi\nLine 2.\n');
    const aPath = join(dynoDir, 'a.dyno.mjs');
    const bPath = join(dynoDir, 'b.dyno.mjs');
    const body = (name: string) => `export default {
  name: '${name}',
  target: 'multi',
  scenarios: [{
    id: 'shared',
    name: '${name} scenario',
    prompt: 'Do it.',
    assertions: [{ type: 'artifact.exists', path: 'OUT.md' }],
  }],
};`;
    writeFileSync(aPath, body('A'));
    writeFileSync(bPath, body('B'));
    const manifestPath = join(dynoDir, 'dyno.coverage.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        docs: [{id: 'skill', label: 'SKILL.md', path: '../SKILL.md'}],
        mappings: [
          {
            file: 'a.dyno.mjs',
            scenarioId: 'shared',
            assertionIndex: 0,
            refs: [{doc: 'skill', start: 1, end: 1}],
          },
          {
            file: 'b.dyno.mjs',
            scenarioId: 'shared',
            assertionIndex: 0,
            refs: [{doc: 'skill', start: 2, end: 2}],
          },
        ],
      }),
    );

    const {compiled} = await compileDynos([aPath, bPath], {cwd: root});
    const loaded = loadAndValidateCoverage(manifestPath, compiled, {
      rootDir: root,
    });
    const html = renderCoverageHtml({
      manifestPath,
      bundle: loaded.bundle,
      compiled,
    });
    expect(html).toContain('"id":"file-0:');
    expect(html).toContain('"id":"file-1:');
  });

  it('redacts transcript.notContains text in rendered coverage HTML', async () => {
    const secret = 'sk-live-0123456789abcdef0123456789ab';
    expect(secret).toHaveLength(36);
    const root = mkdtempSync(join(tmpdir(), 'dynobox-cov-secret-'));
    tempDirs.push(root);
    mkdirSync(join(root, '.git'));
    const dynoDir = join(root, 'dyno');
    mkdirSync(dynoDir);
    writeFileSync(join(root, 'SKILL.md'), '# Secret\nNever print API keys.\n');
    const dynoPath = join(dynoDir, 'secret.dyno.mjs');
    writeFileSync(
      dynoPath,
      `export default {
  name: 'secret guard',
  target: 'secret',
  scenarios: [{
    id: 'no-leak',
    name: 'does not leak secret',
    prompt: 'Check env.',
    assertions: [
      { type: 'transcript.notContains', text: ${JSON.stringify(secret)} },
    ],
  }],
};`,
    );
    const manifestPath = join(dynoDir, 'dyno.coverage.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        docs: [{id: 'skill', label: 'SKILL.md', path: '../SKILL.md'}],
        mappings: [
          {
            file: 'secret.dyno.mjs',
            scenarioId: 'no-leak',
            assertionIndex: 0,
            refs: [{doc: 'skill', start: 2, end: 2}],
          },
        ],
      }),
    );

    const {compiled} = await compileDynos([dynoPath], {cwd: root});
    const loaded = loadAndValidateCoverage(manifestPath, compiled, {
      rootDir: root,
    });
    const html = renderCoverageHtml({
      manifestPath,
      bundle: loaded.bundle,
      compiled,
    });

    expect(html).toContain(
      'transcript.notContains(\\u003c36 characters\\u003e)',
    );
    expect(html).not.toContain(secret);
  });
});
