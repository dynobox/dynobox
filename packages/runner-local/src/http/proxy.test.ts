import {mkdtemp, rm} from 'node:fs/promises';
import {request as httpRequest} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import type {HttpMockResponse} from '@dynobox/sdk';
import type {IrScenario} from '@dynobox/sdk/ir';
import {execa} from 'execa';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

import {type HttpCapture, startHttpCapture} from './proxy.js';

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => home,
}));

const requests: unknown[] = [];

const scenario: IrScenario = {
  id: 'scenario.http-mocks',
  name: 'http mocks',
  prompt: 'Call the API',
  harnesses: [{id: 'claude-code'}],
  setup: [],
  fixtures: [],
  cliMocks: {},
  endpoints: [],
  assertions: [],
  httpMocks: {
    'api.example.test': {
      handler: (request) => {
        requests.push(request);
        if (request.path === '/throws') throw new Error('boom');
        if (request.path === '/invalid')
          return {statusCode: 200} as unknown as {status: number};
        return {status: 201, json: {path: request.path, got: request.body}};
      },
    },
    'static.example.test': {
      response: {status: 418, headers: {'x-mock': 'yes'}, body: 'teapot'},
    },
  },
};

let home: string;
let capture: HttpCapture;

// curl sends CONNECT through the proxy, so the .test hosts never need DNS.
async function curlVia(env: Record<string, string>, ...args: string[]) {
  const result = await execa(
    'curl',
    ['-sS', '-i', '--max-time', '2', '--proxy', env.HTTPS_PROXY!, ...args],
    {env: {CURL_CA_BUNDLE: env.CURL_CA_BUNDLE!}, reject: false},
  );
  return result.stdout;
}

async function curl(...args: string[]) {
  return curlVia(capture.env, ...args);
}

describe('startHttpCapture with HTTP mocks', () => {
  beforeAll(async () => {
    // ensureDynoboxCA writes to ~/.dynobox; keep the test CA out of the real home.
    home = await mkdtemp(join(tmpdir(), 'dynobox-http-mocks-'));
    capture = (await startHttpCapture(scenario, '/work/dir'))!;
  });

  afterAll(async () => {
    await capture?.stop();
    await rm(home, {recursive: true, force: true});
  });

  it('sets the proxy env, with Node fetch opted in and a full CA bundle', () => {
    expect(capture.env).toMatchObject({
      HTTPS_PROXY: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
      NODE_USE_ENV_PROXY: '1',
      NODE_EXTRA_CA_CERTS: join(home, '.dynobox', 'ca.pem'),
      SSL_CERT_FILE: join(home, '.dynobox', 'ca-bundle.pem'),
      CURL_CA_BUNDLE: join(home, '.dynobox', 'ca-bundle.pem'),
    });
  });

  it('answers HTTPS requests from the handler, with the job workDir', async () => {
    const output = await curl(
      '-X',
      'POST',
      '--data',
      'hello',
      'https://api.example.test/v1/recall?limit=2',
    );

    expect(output).toContain('HTTP/1.1 201');
    expect(output).toContain('{"path":"/v1/recall","got":"hello"}');
    expect(requests.at(-1)).toMatchObject({
      method: 'POST',
      url: 'https://api.example.test/v1/recall?limit=2',
      path: '/v1/recall',
      body: 'hello',
      workDir: '/work/dir',
    });
    expect(capture.events.at(-1)).toMatchObject({
      method: 'POST',
      host: 'api.example.test',
      status: 201,
      mocked: true,
    });
    expect(capture.events.at(-1)).not.toHaveProperty('requestBody');
  });

  it('records requestBody only for requests matching an asserted endpoint', async () => {
    const assertedScenario: IrScenario = {
      ...scenario,
      endpoints: [
        {
          id: 'endpoint.http-mocks.recall',
          key: 'recall',
          method: 'POST',
          url: 'https://api.example.test/v1/recall',
        },
      ],
      assertions: [
        {
          id: 'assertion.http-mocks.0',
          type: 'http.called',
          endpointId: 'endpoint.http-mocks.recall',
        },
      ],
    };
    const isolated = (await startHttpCapture(assertedScenario, '/work/dir'))!;
    try {
      await curlVia(
        isolated.env,
        '-X',
        'POST',
        '--data',
        '{"identity":"sam@example.com"}',
        'https://api.example.test/v1/recall',
      );
      await curlVia(
        isolated.env,
        '-X',
        'POST',
        '--data',
        'unasserted-payload',
        'https://api.example.test/v1/other',
      );
    } finally {
      await isolated.stop();
    }

    expect(isolated.events).toHaveLength(2);
    expect(isolated.events[0]).toMatchObject({
      endpointId: 'endpoint.http-mocks.recall',
      requestBody: '{"identity":"sam@example.com"}',
    });
    expect(isolated.events[1]).toMatchObject({
      endpointId: null,
    });
    expect(isolated.events[1]).not.toHaveProperty('requestBody');
  });

  it('answers plain HTTP requests from a static response', async () => {
    const output = await curl('http://static.example.test/anything');

    expect(output).toContain('HTTP/1.1 418');
    expect(output.toLowerCase()).toContain('x-mock: yes');
    expect(output).toContain('teapot');
  });

  it.each(['API.EXAMPLE.TEST', 'Api.Example.Test'])(
    'records requests to %s as mocked with a normalized hostname',
    async (hostname) => {
      const status = await new Promise<number | undefined>(
        (resolve, reject) => {
          const request = httpRequest(
            capture.env.HTTP_PROXY!,
            {path: `http://${hostname}/case-check`},
            (response) => {
              response.resume();
              response.on('end', () => resolve(response.statusCode));
              response.on('error', reject);
            },
          );
          request.setTimeout(2_000, () =>
            request.destroy(new Error('timed out')),
          );
          request.on('error', reject);
          request.end();
        },
      );

      expect(status).toBe(201);
      expect(capture.events.at(-1)).toMatchObject({
        host: 'api.example.test',
        url: 'http://api.example.test/case-check',
        status: 201,
        mocked: true,
      });
    },
  );

  it('records handler errors and invalid responses as failures', async () => {
    const output = await curl(
      'https://api.example.test/throws?token=TOP_SECRET',
    );
    expect(output).toContain('HTTP/1.1 500');
    expect(output).not.toContain('TOP_SECRET');
    expect(await curl('https://api.example.test/invalid')).toContain(
      'HTTP/1.1 500',
    );
    expect(capture.failures).toEqual([
      'HTTP mock for api.example.test failed on GET https://api.example.test/throws: boom',
      expect.stringMatching(
        /^HTTP mock for api\.example\.test failed on GET https:\/\/api\.example\.test\/invalid: invalid response:/,
      ),
    ]);
    expect(JSON.stringify(capture.failures)).not.toContain('TOP_SECRET');
  });

  // One case per check in mockResponse: JSON.stringify throws, JSON.stringify
  // returns undefined, and each header validation.
  const invalidResponses: [string, () => HttpMockResponse][] = [
    [
      'circular JSON',
      () => {
        const json: {self?: unknown} = {};
        json.self = json;
        return {status: 200, json};
      },
    ],
    ['function JSON', () => ({status: 200, json: () => 'not JSON'})],
    [
      'an invalid header name',
      () => ({status: 200, headers: {'bad header': 'value'}}),
    ],
    [
      'an invalid header value',
      () => ({status: 200, headers: {'x-bad': 'line\r\nbreak'}}),
    ],
  ];

  it.each(invalidResponses)(
    'answers 500 and records a failure when a mock returns %s',
    async (_label, response) => {
      const isolated = (await startHttpCapture(
        {...scenario, httpMocks: {'api.example.test': {handler: response}}},
        '/work/dir',
      ))!;
      try {
        const output = await curlVia(isolated.env, 'http://api.example.test/');
        expect(output).toContain('HTTP/1.1 500');
        expect(isolated.failures).toEqual([
          expect.stringMatching(
            /^HTTP mock for api\.example\.test failed on GET http:\/\/api\.example\.test\/:/,
          ),
        ]);
        expect(isolated.events[0]?.status).toBe(500);
      } finally {
        await isolated.stop();
      }
    },
  );

  it('serializes JSON once and keeps the JSON content type', async () => {
    const toJSON = vi.fn(() => ({ok: true}));
    const isolated = (await startHttpCapture(
      {
        ...scenario,
        httpMocks: {
          'api.example.test': {
            response: {
              status: 200,
              headers: {'Content-Type': 'text/plain'},
              json: {toJSON},
            },
          },
        },
      },
      '/work/dir',
    ))!;
    try {
      const output = await curlVia(isolated.env, 'http://api.example.test/');
      expect(output.toLowerCase()).toContain('content-type: application/json');
      expect(output).toContain('{"ok":true}');
      expect(toJSON).toHaveBeenCalledOnce();
      expect(isolated.failures).toEqual([]);
    } finally {
      await isolated.stop();
    }
  });

  it('retires the harness proxy before verification can use the shared handler', async () => {
    const paths: string[] = [];
    const isolated = (await startHttpCapture(
      {
        ...scenario,
        httpMocks: {
          'api.example.test': {
            handler: ({path}) => {
              paths.push(path);
              return {status: 200, body: paths.join(',')};
            },
          },
        },
      },
      '/work/dir',
    ))!;
    const harnessEnv = {...isolated.env};
    const url = 'https://api.example.test';
    try {
      await curlVia(harnessEnv, url + '/agent');
      await Promise.all([
        isolated.beginVerification(),
        isolated.beginVerification(),
      ]);
      const late = await curlVia(harnessEnv, url + '/late');
      expect(late).toBe('');
      expect(isolated.env.HTTPS_PROXY).not.toBe(harnessEnv.HTTPS_PROXY);
      expect(await curlVia(isolated.env, url + '/verify')).toContain(
        '/agent,/verify',
      );
      expect(paths).toEqual(['/agent', '/verify']);
      expect(isolated.events.map((event) => event.url)).toEqual([
        url + '/agent',
      ]);
      expect(isolated.verificationEvents.map((event) => event.url)).toEqual([
        url + '/verify',
      ]);
      expect(isolated.failures).toEqual([]);
      expect(isolated.verificationFailures).toEqual([]);
    } finally {
      await isolated.stop();
    }
  });

  it('rejects a mock upload that finishes after the harness exits', async () => {
    const handler = vi.fn(() => ({status: 200}));
    const isolated = (await startHttpCapture(
      {...scenario, httpMocks: {'api.example.test': {handler}}},
      '/work/dir',
    ))!;
    const request = httpRequest(isolated.env.HTTP_PROXY!, {
      method: 'POST',
      path: 'http://api.example.test/graphql?token=secret',
    });
    const status = new Promise<number | undefined>((resolve, reject) => {
      request.on('response', (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      request.on('error', reject);
    });
    try {
      request.write('{"operationName":');
      await vi.waitFor(() => expect(isolated.events).toHaveLength(1));
      await isolated.beginVerification();
      request.end('"Delete"}');

      expect(await status).toBe(500);
      expect(handler).not.toHaveBeenCalled();
      expect(isolated.failures).toEqual([
        'HTTP mock for api.example.test failed on POST http://api.example.test/graphql: did not complete before the harness finished.',
      ]);
      expect(isolated.verificationEvents).toEqual([]);
      expect(isolated.verificationFailures).toEqual([]);

      // Late requests arriving before stop() must not mutate finalized evidence.
      const late = await curlVia(isolated.env, 'http://api.example.test/late');
      expect(late).toContain('HTTP/1.1 500');
      expect(handler).not.toHaveBeenCalled();
      expect(isolated.events).toHaveLength(1);
      expect(isolated.verificationEvents).toEqual([]);
      await isolated.stop();
      expect(isolated.failures).toEqual([
        'HTTP mock for api.example.test failed on POST http://api.example.test/graphql: did not complete before the harness finished.',
      ]);
      expect(isolated.verificationFailures).toEqual([]);
    } finally {
      request.destroy();
      await isolated.stop();
    }
  });

  it('clears a client-aborted upload that never reached the mock handler', async () => {
    const handler = vi.fn(() => ({status: 200, body: 'ok'}));
    const isolated = (await startHttpCapture(
      {
        ...scenario,
        httpMocks: {'api.example.test': {handler}},
        endpoints: [
          {
            id: 'upload',
            key: 'upload',
            method: 'POST',
            url: 'http://api.example.test/upload',
          },
        ],
        assertions: [{id: 'check', type: 'http.called', endpointId: 'upload'}],
      },
      '/work/dir',
    ))!;
    const stderr = vi.spyOn(console, 'error');
    const aborted = httpRequest(isolated.env.HTTP_PROXY!, {
      method: 'POST',
      path: 'http://api.example.test/upload',
      headers: {'content-length': '64'},
    });
    aborted.on('error', () => {});
    const closed = new Promise<void>((resolve) =>
      aborted.once('close', resolve),
    );
    try {
      aborted.write('partial');
      await vi.waitFor(() => expect(isolated.events).toHaveLength(1));
      aborted.destroy();
      await closed;

      const retry = await curlVia(
        isolated.env,
        'http://api.example.test/retry',
      );
      expect(retry).toContain('HTTP/1.1 200');
      expect(handler).toHaveBeenCalledTimes(1);
      expect(stderr).not.toHaveBeenCalledWith(expect.any(Error));

      await isolated.beginVerification();
      expect(isolated.failures).toEqual([]);
      expect(isolated.verificationFailures).toEqual([]);

      const verify = await curlVia(
        isolated.env,
        'http://api.example.test/verify',
      );
      expect(verify).toContain('HTTP/1.1 200');
      expect(isolated.verificationEvents).toHaveLength(1);
    } finally {
      stderr.mockRestore();
      aborted.destroy();
      await isolated.stop();
    }
  });

  it('keeps a running handler pending even if the client disconnects early', async () => {
    let started!: () => void;
    let rejectHandler!: (error: Error) => void;
    const starting = new Promise<void>((resolve) => {
      started = resolve;
    });
    const response = new Promise<HttpMockResponse>((_resolve, reject) => {
      rejectHandler = reject;
    });
    const isolated = (await startHttpCapture(
      {
        ...scenario,
        httpMocks: {
          'api.example.test': {
            handler: () => {
              started();
              return response;
            },
          },
        },
      },
      '/work/dir',
    ))!;
    const request = httpRequest(isolated.env.HTTP_PROXY!, {
      method: 'GET',
      path: 'http://api.example.test/slow',
    });
    request.on('error', () => {});
    const closed = new Promise<void>((resolve) =>
      request.once('close', resolve),
    );
    try {
      request.end();
      await starting;
      request.destroy();
      await closed;
      await new Promise<void>((resolve) => setTimeout(resolve, 25));

      await isolated.beginVerification();
      expect(isolated.failures).toEqual([
        'HTTP mock for api.example.test failed on GET http://api.example.test/slow: did not complete before the harness finished.',
      ]);
    } finally {
      request.destroy();
      rejectHandler(new Error('late handler failure'));
      await isolated.stop();
    }
  });

  it.each([
    {phase: 'harness', resolveAtHandoff: false},
    {phase: 'harness', resolveAtHandoff: true},
    {phase: 'verification', resolveAtHandoff: false},
  ])(
    'records one pending $phase failure (resolve at handoff: $resolveAtHandoff)',
    async ({phase, resolveAtHandoff}) => {
      let started!: () => void;
      let resolveHandler!: (response: HttpMockResponse) => void;
      let rejectHandler!: (error: Error) => void;
      const starting = new Promise<void>((resolve) => {
        started = resolve;
      });
      const response = new Promise<HttpMockResponse>((resolve, reject) => {
        resolveHandler = resolve;
        rejectHandler = reject;
      });
      const isolated = (await startHttpCapture(
        {
          ...scenario,
          httpMocks: {
            'api.example.test': {
              handler: () => {
                started();
                return response;
              },
            },
          },
        },
        '/work/dir',
      ))!;
      if (phase === 'verification') await isolated.beginVerification();
      const pendingRequest = curlVia(isolated.env, 'http://api.example.test/');
      try {
        await starting;
        if (phase === 'harness') {
          const handoff = isolated.beginVerification();
          if (resolveAtHandoff) resolveHandler({status: 200});
          await handoff;
        }
        await isolated.stop();
        await isolated.stop();
        const expected = phase === 'harness' ? 'the harness' : 'verification';
        const message = `HTTP mock for api.example.test failed on GET http://api.example.test/: did not complete before ${expected} finished.`;
        expect(isolated.failures).toEqual(phase === 'harness' ? [message] : []);
        expect(isolated.verificationFailures).toEqual(
          phase === 'verification' ? [message] : [],
        );
        rejectHandler(new Error('late handler failure'));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect([
          ...isolated.failures,
          ...isolated.verificationFailures,
        ]).toEqual([message]);
      } finally {
        rejectHandler(new Error('late handler failure'));
        await isolated.stop();
        await pendingRequest;
      }
    },
  );

  it('ignores beginVerification called synchronously after stop begins', async () => {
    const isolated = (await startHttpCapture(
      {...scenario, httpMocks: {'api.example.test': {response: {status: 200}}}},
      '/work/dir',
    ))!;
    const pending = httpRequest(isolated.env.HTTP_PROXY!, {
      method: 'POST',
      path: 'http://api.example.test/upload',
    });
    pending.on('error', () => {});
    try {
      pending.write('partial');
      await vi.waitFor(() => expect(isolated.events).toHaveLength(1));

      const stopping = isolated.stop();
      const handoff = isolated.beginVerification();
      await stopping;
      expect(isolated.failures).toEqual([
        'HTTP mock for api.example.test failed on POST http://api.example.test/upload: did not complete before the harness finished.',
      ]);
      await handoff;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(isolated.failures).toHaveLength(1);
      expect(isolated.verificationFailures).toEqual([]);
    } finally {
      pending.destroy();
      await isolated.stop();
    }
  });
});
