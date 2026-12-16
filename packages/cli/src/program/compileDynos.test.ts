import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {evaluateAssertions} from '@dynobox/evaluators';
import {expect, it} from 'vitest';

import {compileDynos} from './compileDynos.js';

it('matches the same HTTP events inside and outside anyOf', async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), 'dynobox-anyof-'));
  onTestFinished(() => rmSync(root, {recursive: true, force: true}));
  const path = join(root, 'contacts.dyno.mjs');
  writeFileSync(
    path,
    `import {anyOf, defineDyno, http} from '@dynobox/sdk';
    export default defineDyno({
      name: 'contacts',
      target: 'contacts',
      harnesses: [{id: 'codex'}],
      endpoints: {
        update: http.endpoint({method: 'PUT', url: 'https://example.test/update'}),
        create: http.endpoint({method: 'POST', url: 'https://example.test/create'}),
      },
      scenarios: [{
        id: 'sync', name: 'sync', prompt: 'Sync the contact.',
        assertions: [
          http.called('update'),
          {...anyOf([http.called('create'), http.called('update')]), label: 'syncs the contact'},
          http.notCalled('update'),
          anyOf([http.notCalled('update'), http.called('create')]),
        ],
      }],
    });`,
  );

  const {compiled, errors} = await compileDynos([path], {cwd: root});
  expect(errors).toEqual([]);
  const {assertions, endpoints} = compiled[0]!.ir.scenarios[0]!;
  expect(assertions[1]).toMatchObject({
    type: 'anyOf',
    label: 'syncs the contact',
  });
  const update = endpoints.find((endpoint) => endpoint.method === 'PUT')!;
  const results = evaluateAssertions({
    assertions,
    toolEvents: [],
    httpEvents: [
      {
        endpointId: update.id,
        method: update.method,
        url: update.url,
        host: 'example.test',
        status: 200,
        timestamp: '2026-05-22T00:00:00.000Z',
      },
    ],
  });

  expect(results.map((result) => result.passed)).toEqual([
    true,
    true,
    false,
    false,
  ]);
});
