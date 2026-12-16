import {validateHeaderName, validateHeaderValue} from 'node:http';
import {setImmediate} from 'node:timers/promises';

import type {HttpEvent} from '@dynobox/evaluators';
import type {IrScenario} from '@dynobox/sdk/ir';
import {httpMockResponseSchema} from '@dynobox/sdk/ir';
import type {
  CompletedRequest,
  InitiatedRequest,
  Mockttp,
  requestSteps,
} from 'mockttp';
import {getLocal} from 'mockttp';

import {errorMessage} from '../diagnostics.js';
import {type DynoboxCA, ensureDynoboxCA} from './ca.js';
import {
  buildHttpRoutes,
  createHttpEvent,
  type HttpRoute,
  scenarioNeedsHttpCapture,
} from './events.js';

export type HttpCapture = {
  env: Record<string, string>;
  events: readonly HttpEvent[];
  verificationEvents: readonly HttpEvent[];
  beginVerification(): Promise<void>;
  /** Handler errors, invalid responses, and unfinished mocks fail the job. */
  failures: readonly string[];
  verificationFailures: readonly string[];
  stop(): Promise<void>;
};

type HttpMockConfig = NonNullable<IrScenario['httpMocks']>[string];

type CapturePhase =
  | 'harness'
  | 'draining_harness'
  | 'harness_finalized'
  | 'verification'
  | 'draining_verification'
  | 'closed';

export async function startHttpCapture(
  scenario: IrScenario,
  workDir: string,
): Promise<HttpCapture | undefined> {
  if (!scenarioNeedsHttpCapture(scenario)) return undefined;

  const routes = buildHttpRoutes(scenario);
  const mocks = Object.entries(scenario.httpMocks ?? {});
  const interceptedHosts = new Set([
    ...uniqueHosts(routes),
    ...mocks.map(([hostname]) => hostname),
  ]);
  const ca = await ensureDynoboxCA();
  const server = getLocal({
    https: {
      certPath: ca.certPath,
      keyPath: ca.keyPath,
      tlsInterceptOnly: [...interceptedHosts].map((hostname) => ({hostname})),
    },
  });
  const events: HttpEvent[] = [];
  const verificationEvents: HttpEvent[] = [];
  const failures: string[] = [];
  const verificationFailures: string[] = [];
  const byRequestId = new Map<string, HttpEvent>();
  const pendingBodyReads = new Set<Promise<void>>();
  const pendingMocks = new Map<string, string>();
  const activeCallbacks = new Set<string>();
  let phase: CapturePhase = 'harness';
  let beginVerificationPromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;

  const isAcceptingMocks = () =>
    phase === 'harness' || phase === 'verification';

  // Avoid well-known development ports that unrelated clients may poll.
  await server.start(0);
  const mockedHosts = new Set(mocks.map(([hostname]) => hostname));
  await subscribeToEvents(
    server,
    routes,
    mockedHosts,
    (id, event) => {
      if (phase === 'harness' || phase === 'draining_harness') {
        events.push(event);
      } else if (
        phase === 'verification' ||
        phase === 'draining_verification'
      ) {
        verificationEvents.push(event);
      } else {
        return false;
      }
      // A mock is pending from the headers onward, including a partial upload.
      if (event.mocked) {
        const url = new URL(event.url);
        pendingMocks.set(
          id,
          `HTTP mock for ${event.host} failed on ${event.method} ${url.origin}${url.pathname}`,
        );
      }
      return true;
    },
    (id) => {
      // Clear uploads aborted by the client before their mock callback runs.
      // Active callbacks stay pending until they settle.
      if (phase !== 'closed' && !activeCallbacks.has(id)) {
        pendingMocks.delete(id);
      }
    },
    byRequestId,
    pendingBodyReads,
  );
  // Every request to a mocked host goes to its mock, never to the real host.
  // `always()`: by default mockttp prefers an unused rule after the first
  // match, which would send later requests to the pass-through.
  for (const [hostname, mock] of mocks) {
    await server
      .forAnyRequest()
      .forHostname(hostname)
      .always()
      .thenCallback(async (request) => {
        activeCallbacks.add(request.id);
        try {
          // Mockttp queues request-initiated asynchronously. A small body can
          // reach this callback before the queued notification runs.
          if (!pendingMocks.has(request.id)) await setImmediate();
          const description = pendingMocks.get(request.id);
          if (!isAcceptingMocks() || description === undefined) {
            return {statusCode: 500, body: 'HTTP mock phase has ended.'};
          }
          const callbackPhase = phase;
          try {
            return await mockResponse(mock, request, workDir);
          } catch (error) {
            const message = `${description}: ${errorMessage(error)}`;
            // Phase finalization records unfinished callbacks. Their eventual
            // rejection must not change the finalized evidence.
            if (phase === callbackPhase) {
              (callbackPhase === 'verification'
                ? verificationFailures
                : failures
              ).push(message);
            }
            return {statusCode: 500, body: message};
          } finally {
            // Keep the handoff snapshot intact even if a handler settles
            // while queued header notifications are draining.
            if (phase === callbackPhase) pendingMocks.delete(request.id);
          }
        } finally {
          activeCallbacks.delete(request.id);
        }
      });
  }
  await server.forAnyRequest().thenPassThrough();

  async function finalizePendingMocks(target: 'harness' | 'verification') {
    // Block new handlers while draining queued request notifications.
    phase = target === 'harness' ? 'draining_harness' : 'draining_verification';
    await setImmediate();
    const label = target === 'harness' ? 'the harness' : 'verification';
    const targetFailures =
      target === 'harness' ? failures : verificationFailures;
    for (const description of pendingMocks.values()) {
      targetFailures.push(
        `${description}: did not complete before ${label} finished.`,
      );
    }
    pendingMocks.clear();
    phase = target === 'harness' ? 'harness_finalized' : 'closed';
  }

  const proxyUrl = `http://127.0.0.1:${server.port}`;
  return {
    env: buildProxyEnv(proxyUrl, ca),
    events,
    verificationEvents,
    failures,
    verificationFailures,
    beginVerification() {
      if (beginVerificationPromise !== undefined) {
        return beginVerificationPromise;
      }
      if (stopPromise !== undefined || phase !== 'harness') {
        return Promise.resolve();
      }
      beginVerificationPromise = (async () => {
        await finalizePendingMocks('harness');
        // Late response callbacks must not change the harness evidence.
        byRequestId.clear();
        if (failures.length > 0) {
          phase = 'closed';
          return;
        }
        await Promise.allSettled([...pendingBodyReads]);
        phase = 'verification';
      })();
      return beginVerificationPromise;
    },
    stop: () => {
      if (stopPromise !== undefined) return stopPromise;
      stopPromise = (async () => {
        if (beginVerificationPromise !== undefined) {
          await beginVerificationPromise;
        }
        if (phase === 'harness' || phase === 'verification') {
          await finalizePendingMocks(phase);
        }
        phase = 'closed';
        byRequestId.clear();
        await Promise.allSettled([...pendingBodyReads]);
        await server.stop();
      })();
      return stopPromise;
    },
  };
}

async function mockResponse(
  mock: HttpMockConfig,
  request: CompletedRequest,
  workDir: string,
): Promise<requestSteps.CallbackResponseMessageResult> {
  const authored =
    'response' in mock
      ? mock.response
      : await mock.handler({
          method: request.method,
          url: request.url,
          path: new URL(request.url).pathname,
          headers: request.headers,
          body: (await request.body.getText()) ?? '',
          workDir,
        });
  const parsed = httpMockResponseSchema.safeParse(authored);
  if (!parsed.success) {
    throw new Error(
      `invalid response: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
    );
  }
  const {status, headers, body, json} = parsed.data;
  const responseHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    validateHeaderName(name);
    validateHeaderValue(name, value);
    responseHeaders[name.toLowerCase()] = value;
  }
  let responseBody = body ?? '';
  if (json !== undefined) {
    const serialized = JSON.stringify(json);
    if (serialized === undefined)
      throw new Error('invalid response: json must be JSON-serializable.');
    responseBody = serialized;
    responseHeaders['content-type'] = 'application/json';
  }
  return {
    statusCode: status,
    ...(headers === undefined && json === undefined
      ? {}
      : {headers: responseHeaders}),
    body: responseBody,
  };
}

async function subscribeToEvents(
  server: Mockttp,
  routes: readonly HttpRoute[],
  mockedHosts: ReadonlySet<string>,
  recordEvent: (id: string, event: HttpEvent) => boolean,
  onAbort: (id: string) => void,
  byRequestId: Map<string, HttpEvent>,
  pendingBodyReads: Set<Promise<void>>,
): Promise<void> {
  await server.on('request-initiated', (request) => {
    const event = eventFromRequest(routes, mockedHosts, request);
    if (!recordEvent(request.id, event)) return;
    byRequestId.set(request.id, event);
  });

  await server.on('abort', (request) => {
    onAbort(request.id);
  });

  await server.on('request', (request) => {
    const event = byRequestId.get(request.id);
    if (event === undefined || event.endpointId === null) return;
    const read = request.body
      .getText()
      .then((text) => {
        if (text !== undefined && text.length > 0) {
          event.requestBody = text;
        }
      })
      .catch(() => {})
      .finally(() => {
        pendingBodyReads.delete(read);
      });
    pendingBodyReads.add(read);
  });

  await server.on('response-initiated', (response) => {
    const event = byRequestId.get(response.id);
    if (event !== undefined) event.status = response.statusCode;
  });

  await server.on('response', (response) => {
    const event = byRequestId.get(response.id);
    if (event !== undefined) event.status = response.statusCode;
  });
}

function eventFromRequest(
  routes: readonly HttpRoute[],
  mockedHosts: ReadonlySet<string>,
  request: InitiatedRequest,
): HttpEvent {
  const hostname = request.destination.hostname.toLowerCase();
  return createHttpEvent({
    routes,
    method: request.method,
    url: request.url,
    host: hostname,
    timestamp: new Date(request.timingEvents.startTime).toISOString(),
    mocked: mockedHosts.has(hostname),
  });
}

function buildProxyEnv(
  proxyUrl: string,
  ca: DynoboxCA,
): Record<string, string> {
  return {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY: mergeNoProxy(process.env.NO_PROXY),
    no_proxy: mergeNoProxy(process.env.no_proxy),
    // Node's built-in fetch ignores the proxy variables without this (Node 24+).
    NODE_USE_ENV_PROXY: '1',
    // Node adds these to its own roots; the others replace the trust store.
    NODE_EXTRA_CA_CERTS: ca.certPath,
    SSL_CERT_FILE: ca.bundlePath,
    REQUESTS_CA_BUNDLE: ca.bundlePath,
    CURL_CA_BUNDLE: ca.bundlePath,
  };
}

function mergeNoProxy(existing: string | undefined): string {
  const entries = new Set(
    (existing ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  );
  for (const entry of ['localhost', '127.0.0.1', '::1']) {
    entries.add(entry);
  }
  return [...entries].join(',');
}

function uniqueHosts(routes: readonly HttpRoute[]): string[] {
  return [...new Set(routes.map((route) => new URL(route.url).hostname))];
}
