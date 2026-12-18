import type {IrAssertion} from '@dynobox/sdk/ir';
import {expect, it} from 'vitest';

import {
  describeAssertion,
  describeExpectation,
  describeToolEvent,
} from './describe.js';

it('describes MCP identities and matcher presence without exposing input values', () => {
  const assertion: IrAssertion = {
    id: 'a',
    type: 'mcp.notCalled',
    server: 'linear',
    tool: 'save',
    input: {id: 'SECRET_INPUT'},
  };
  expect(describeAssertion(assertion)).toBe(
    'mcp.notCalled(linear, save, with input matcher)',
  );
  expect(describeExpectation(assertion)).toBe(
    'no linear.save mock call matching the expected input',
  );
  const {id: _id, ...branch} = assertion;
  expect(
    describeExpectation({id: 'b', type: 'anyOf', steps: [branch]}),
  ).not.toContain('SECRET_INPUT');
});

it('describes a shell tool event that has no command', () => {
  expect(describeToolEvent({kind: 'shell', rawName: 'Bash', input: {}})).toBe(
    'Bash',
  );
});

it('shows the text that contains assertions look for', () => {
  expect(
    describeAssertion({id: 'a', type: 'transcript.contains', text: 'not ok'}),
  ).toBe('transcript.contains("not ok")');
  expect(
    describeAssertion({
      id: 'b',
      type: 'finalMessage.contains',
      text: 'say "hi"\nthen stop',
    }),
  ).toBe('finalMessage.contains("say \\"hi\\"\\nthen stop")');
  expect(
    describeAssertion({
      id: 'c',
      type: 'artifact.contains',
      path: '.env',
      text: 'PAST_API_KEY=',
    }),
  ).toBe('artifact.contains(.env, "PAST_API_KEY=")');
});

it('redacts transcript.notContains text to its character length', () => {
  const secret = 'sk-live-0123456789abcdef0123456789ab';
  expect(secret).toHaveLength(36);
  const assertion: IrAssertion = {
    id: 't1',
    type: 'transcript.notContains',
    text: secret,
  };

  expect(describeAssertion(assertion)).toBe(
    'transcript.notContains(<36 characters>)',
  );
  expect(describeExpectation(assertion)).toBe(
    'transcript not containing <36 characters>',
  );
  expect(
    describeAssertion({id: 't2', type: 'transcript.notContains', text: 'x'}),
  ).toBe('transcript.notContains(<1 character>)');

  const {id: _id, ...branch} = assertion;
  const anyOfExpectation = describeExpectation({
    id: 't3',
    type: 'anyOf',
    steps: [branch, {type: 'transcript.contains', text: 'redacted'}],
  });
  expect(anyOfExpectation).toBe(
    'transcript not containing <36 characters> or transcript containing "redacted"',
  );
  expect(anyOfExpectation).not.toContain(secret);
});

it('describes HTTP body matchers', () => {
  expect(
    describeAssertion({
      id: 'h1',
      type: 'http.called',
      endpointId: 'endpoint.recall',
      status: 200,
      json: {identity: 'sam@example.com'},
    }),
  ).toBe(
    'http.called(endpoint.recall, status: 200, json: {"identity":"sam@example.com"})',
  );
  expect(
    describeAssertion({
      id: 'h2',
      type: 'http.notCalled',
      endpointId: 'endpoint.ingest',
      bodyIncludes: 'secret',
    }),
  ).toBe('http.notCalled(endpoint.ingest, bodyIncludes: "secret")');
});

it('describes web_fetch url matchers', () => {
  expect(
    describeAssertion({
      id: 'w1',
      type: 'tool.called',
      tool: 'web_fetch',
      url: 'https://past.dev/SKILL.md',
    }),
  ).toBe('tool.called(web_fetch, url: https://past.dev/SKILL.md)');
  expect(
    describeExpectation({
      id: 'w1',
      type: 'tool.called',
      tool: 'web_fetch',
      url: 'https://past.dev/SKILL.md',
    }),
  ).toBe('web_fetch tool call for url "https://past.dev/SKILL.md"');
});

it('describes web_fetch status matchers', () => {
  const withUrl = {
    id: 'w2',
    type: 'tool.called' as const,
    tool: 'web_fetch' as const,
    url: 'https://past.dev/SKILL.md',
    status: 'success' as const,
  };
  expect(describeAssertion(withUrl)).toBe(
    'tool.called(web_fetch, url: https://past.dev/SKILL.md, status: success)',
  );
  expect(describeExpectation(withUrl)).toBe(
    'web_fetch tool call for url "https://past.dev/SKILL.md" with status "success"',
  );

  const statusOnly = {
    id: 'w3',
    type: 'tool.notCalled' as const,
    tool: 'web_fetch' as const,
    status: 'failure' as const,
  };
  expect(describeAssertion(statusOnly)).toBe(
    'tool.notCalled(web_fetch, status: failure)',
  );
  expect(describeExpectation(statusOnly)).toBe(
    'no web_fetch tool call with status "failure"',
  );
});
