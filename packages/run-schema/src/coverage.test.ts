import {describe, expect, it} from 'vitest';

import {
  COVERAGE_LIMITS,
  COVERAGE_MANIFEST_VERSION,
  parseCoverageBundle,
  parseCoverageManifest,
} from './coverage.js';

describe('coverage schema', () => {
  const validManifest = {
    version: COVERAGE_MANIFEST_VERSION,
    title: 'Rex Skill Coverage',
    skillName: 'rex',
    docs: [{id: 'skill', label: 'SKILL.md', path: '../SKILL.md'}],
    mappings: [
      {
        file: 'rex.dyno.mjs',
        scenarioId: 'basic',
        assertionIndex: 0,
        note: 'Consults SKILL.md.',
        refs: [{doc: 'skill', start: 1, end: 3}],
      },
    ],
  };

  it('parses a valid coverage manifest', () => {
    expect(parseCoverageManifest(validManifest)).toEqual(validManifest);
  });

  it('rejects duplicate doc ids and unknown ref doc ids', () => {
    expect(() =>
      parseCoverageManifest({
        ...validManifest,
        docs: [
          {id: 'skill', path: '../SKILL.md'},
          {id: 'skill', path: './guide.md'},
        ],
      }),
    ).toThrow(/Duplicate doc id/);

    expect(() =>
      parseCoverageManifest({
        ...validManifest,
        mappings: [
          {
            file: 'rex.dyno.mjs',
            scenarioId: 'basic',
            assertionIndex: 0,
            refs: [{doc: 'missing', start: 1, end: 1}],
          },
        ],
      }),
    ).toThrow(/Unknown doc id/);
  });

  it('rejects reversed line ranges and missing assertion target', () => {
    expect(() =>
      parseCoverageManifest({
        ...validManifest,
        mappings: [
          {
            file: 'rex.dyno.mjs',
            scenarioId: 'basic',
            assertionIndex: 0,
            refs: [{doc: 'skill', start: 5, end: 2}],
          },
        ],
      }),
    ).toThrow(/greater than or equal/);

    expect(() =>
      parseCoverageManifest({
        ...validManifest,
        mappings: [
          {
            file: 'rex.dyno.mjs',
            scenarioId: 'basic',
            refs: [{doc: 'skill', start: 1, end: 2}],
          },
        ],
      }),
    ).toThrow(/assertionId or assertionIndex/);
  });

  it('parses a valid coverage bundle and enforces line bounds and byte limits', () => {
    const validBundle = {
      version: COVERAGE_MANIFEST_VERSION,
      title: 'Rex Skill Coverage',
      skillName: 'rex',
      docs: [
        {
          id: 'skill',
          label: 'SKILL.md',
          sha256: 'a'.repeat(64),
          lineCount: 3,
          content: 'line 1\nline 2\nline 3',
        },
      ],
      mappings: [
        {
          file: 'rex.dyno.mjs',
          scenarioId: 'basic',
          compiledAssertionId: 'rex.dyno.mjs::assertion.0',
          assertionIndex: 0,
          refs: [{doc: 'skill', start: 1, end: 3}],
        },
      ],
    };

    expect(parseCoverageBundle(validBundle)).toEqual(validBundle);

    expect(() =>
      parseCoverageBundle({
        ...validBundle,
        mappings: [
          {
            ...validBundle.mappings[0]!,
            refs: [{doc: 'skill', start: 1, end: 4}],
          },
        ],
      }),
    ).toThrow(/exceeds doc .*skill.* line count/);

    expect(() =>
      parseCoverageBundle({
        ...validBundle,
        docs: [
          {
            ...validBundle.docs[0]!,
            content: 'x'.repeat(COVERAGE_LIMITS.maxDocBytes + 1),
          },
        ],
      }),
    ).toThrow(/exceeds/);
  });
});
