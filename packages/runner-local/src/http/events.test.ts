import {evaluateAssertions} from '@dynobox/evaluators';
import type {IrScenario} from '@dynobox/sdk/ir';
import {describe, expect, it} from 'vitest';

import {
  buildHttpRoutes,
  createHttpEvent,
  matchHttpEndpointId,
  scenarioNeedsHttpCapture,
} from './events.js';

const scenario: IrScenario = {
  id: 'scenario.http',
  name: 'http',
  prompt: 'Fetch the user endpoint',
  harnesses: [{id: 'claude-code'}],
  setup: [],
  fixtures: [],
  cliMocks: {},
  endpoints: [
    {
      id: 'endpoint.http.getUser',
      key: 'getUser',
      method: 'GET',
      url: 'https://api.example.test/user',
    },
    {
      id: 'endpoint.http.deleteUser',
      key: 'deleteUser',
      method: 'DELETE',
      url: 'https://api.example.test/user',
    },
  ],
  assertions: [
    {
      id: 'assertion.http.0',
      type: 'http.called',
      endpointId: 'endpoint.http.getUser',
      status: 200,
    },
  ],
};

describe('HTTP event helpers', () => {
  it('detects scenarios that need HTTP capture', () => {
    expect(scenarioNeedsHttpCapture(scenario)).toBe(true);
    expect(
      scenarioNeedsHttpCapture({
        ...scenario,
        assertions: [
          {id: 'assertion.http.0', type: 'tool.called', tool: 'shell'},
        ],
      }),
    ).toBe(false);
    expect(
      scenarioNeedsHttpCapture({
        ...scenario,
        assertions: [],
        httpMocks: {'api.example.test': {response: {status: 200}}},
      }),
    ).toBe(true);
  });

  it('captures both HTTP branches when only anyOf references the endpoints', () => {
    const nested: IrScenario = {
      ...scenario,
      assertions: [
        {
          id: 'assertion.http.0',
          type: 'anyOf',
          steps: [
            {type: 'http.called', endpointId: 'endpoint.http.getUser'},
            {type: 'http.notCalled', endpointId: 'endpoint.http.deleteUser'},
          ],
        },
      ],
    };

    expect(scenarioNeedsHttpCapture(nested)).toBe(true);
    expect(buildHttpRoutes(nested).map((route) => route.endpointId)).toEqual([
      'endpoint.http.getUser',
      'endpoint.http.deleteUser',
    ]);
  });

  it.each(['lookup', 'remove'])(
    'checks both GraphQL operations when %s is declared first',
    (first) => {
      const url = 'https://api.example.test/graphql';
      const keys =
        first === 'lookup' ? ['lookup', 'remove'] : ['remove', 'lookup'];
      const shared: IrScenario = {
        ...scenario,
        endpoints: keys.map((key) => ({id: key, key, method: 'POST', url})),
        assertions: [
          {
            id: 'read',
            type: 'anyOf',
            steps: [
              {
                type: 'http.called',
                endpointId: 'lookup',
                json: {operationName: 'Lookup'},
              },
              {type: 'transcript.contains', text: 'cache hit'},
            ],
          },
          {
            id: 'no-delete',
            type: 'http.notCalled',
            endpointId: 'remove',
            json: {operationName: 'Delete'},
          },
        ],
      };
      const routes = buildHttpRoutes(shared);
      function evaluate(operationName: string, transcript: string) {
        const event = createHttpEvent({
          routes,
          method: 'POST',
          url,
          requestBody: JSON.stringify({operationName}),
        });
        return evaluateAssertions({
          assertions: shared.assertions,
          toolEvents: [],
          transcript,
          httpEvents: [event],
        }).map((result) => result.passed);
      }

      expect(evaluate('Delete', 'cache hit')).toEqual([true, false]);
      expect(evaluate('Lookup', '')).toEqual([true, true]);
    },
  );

  it('builds routes only for asserted endpoints', () => {
    expect(buildHttpRoutes(scenario)).toEqual([
      {
        endpointId: 'endpoint.http.getUser',
        method: 'GET',
        url: 'https://api.example.test/user',
        host: 'api.example.test',
      },
    ]);
  });

  it('matches endpoint ids by exact method and URL', () => {
    const routes = buildHttpRoutes(scenario);

    expect(
      matchHttpEndpointId(routes, 'GET', 'https://api.example.test/user'),
    ).toBe('endpoint.http.getUser');
    expect(
      matchHttpEndpointId(routes, 'POST', 'https://api.example.test/user'),
    ).toBeNull();
  });

  it('creates HTTP events with endpoint ids and status', () => {
    const event = createHttpEvent({
      routes: buildHttpRoutes(scenario),
      method: 'get',
      url: 'https://api.example.test/user',
      status: 200,
      timestamp: '2026-01-01T00:00:00.000Z',
    });

    expect(event).toEqual({
      endpointId: 'endpoint.http.getUser',
      method: 'GET',
      url: 'https://api.example.test/user',
      host: 'api.example.test',
      status: 200,
      timestamp: '2026-01-01T00:00:00.000Z',
    });
  });

  it('marks events that a mock answered', () => {
    const input = {
      routes: [],
      method: 'POST',
      url: 'https://api.example.test/user',
    };

    expect(createHttpEvent({...input, mocked: true}).mocked).toBe(true);
    expect(createHttpEvent({...input, mocked: false})).not.toHaveProperty(
      'mocked',
    );
  });
});
