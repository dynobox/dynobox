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
  /** The current listener's environment changes on successful handoff. */
  readonly env: Record<string, string>;
  events: readonly HttpEvent[];
  verificationEvents: readonly HttpEvent[];
  beginVerification(): Promise<void>;
  /** Handler errors, invalid responses, and unfinished mocks fail the job. */
  failures: readonly string[];
  verificationFailures: readonly string[];
  stop(): Promise<void>;
};

type HttpMockConfig = NonNullable<IrScenario['httpMocks']>[string];

type PhaseLog = {
  events: HttpEvent[];
  failures: string[];
};

export async function startHttpCapture(
  scenario: IrScenario,
  workDir: string,
): Promise<HttpCapture | undefined> {
  if (!scenarioNeedsHttpCapture(scenario)) return undefined;

  const routes = buildHttpRoutes(scenario);
  const mocks = Object.entries(scenario.httpMocks ?? {});
  const ca = await ensureDynoboxCA();
  const harness: PhaseLog = {events: [], failures: []};
  const verification: PhaseLog = {events: [], failures: []};
  const config = {routes, mocks, ca, workDir};
  let active = await startListener(config, harness, 'the harness');
  let handoff: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;

  async function beginVerification() {
    await active.seal();
    if (harness.failures.length > 0 || stopping) return;

    // Bind before releasing the old port so a worker with the harness env
    // cannot reach verification, even if the OS immediately recycles ports.
    const previous = active;
    try {
      active = await startListener(config, verification, 'verification');
    } catch (error) {
      harness.failures.push(
        `Could not start HTTP verification proxy: ${errorMessage(error)}`,
      );
      return;
    }
    await previous.stop();
  }

  async function stop() {
    try {
      if (handoff) await handoff;
    } finally {
      await active.stop();
    }
  }

  return {
    get env() {
      return active.env;
    },
    events: harness.events,
    failures: harness.failures,
    verificationEvents: verification.events,
    verificationFailures: verification.failures,
    beginVerification() {
      if (stopping) return Promise.resolve();
      return (handoff ??= beginVerification());
    },
    stop() {
      return (stopping ??= stop());
    },
  };
}

/**
 * Starts a local `mockttp` proxy listener for a single phase and returns its
 * environment variables along with `seal` and `stop` lifecycle handles.
 *
 * @param config - Listener configuration (`routes`, `mocks`, `ca`, and `workDir`).
 * @param phaseLog - Phase-scoped `events` and `failures` arrays to populate.
 * @param label - Phase name used in unfinished-mock failure messages.
 */
async function startListener(
  {
    routes,
    mocks,
    ca,
    workDir,
  }: {
    routes: readonly HttpRoute[];
    mocks: [string, HttpMockConfig][];
    ca: DynoboxCA;
    workDir: string;
  },
  {events, failures}: PhaseLog,
  label: 'the harness' | 'verification',
) {
  const mockedHosts = new Set(mocks.map(([hostname]) => hostname));
  const interceptedHosts = new Set([...uniqueHosts(routes), ...mockedHosts]);
  const server = getLocal({
    https: {
      certPath: ca.certPath,
      keyPath: ca.keyPath,
      tlsInterceptOnly: [...interceptedHosts].map((hostname) => ({hostname})),
    },
  });
  const byRequestId = new Map<string, HttpEvent>();
  const pendingBodyReads = new Set<Promise<void>>();
  const pendingMocks = new Map<string, string>();
  const activeCallbacks = new Set<string>();
  let state: 'open' | 'draining' | 'sealed' = 'open';

  await subscribeToEvents(
    server,
    routes,
    mockedHosts,
    (id, event) => {
      if (state === 'sealed') return false;
      events.push(event);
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
      // An aborted upload can be discarded until its handler starts.
      if (!activeCallbacks.has(id)) pendingMocks.delete(id);
    },
    byRequestId,
    pendingBodyReads,
  );
  // Every request to a mocked host goes to its mock, never to the real host.
  // `always()`: otherwise mockttp prefers an unused rule after the first match.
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
          if (state !== 'open' || description === undefined) {
            return {statusCode: 500, body: 'HTTP mock phase has ended.'};
          }
          try {
            const event = byRequestId.get(request.id);
            const asserted = event !== undefined && event.endpointId !== null;
            const body =
              'handler' in mock || asserted
                ? await request.body.getText()
                : undefined;
            if (state !== 'open') {
              return {statusCode: 500, body: 'HTTP mock phase has ended.'};
            }
            if (asserted && body) event.requestBody = body;
            return await mockResponse(mock, request, workDir, body ?? '');
          } catch (error) {
            const message = `${description}: ${errorMessage(error)}`;
            if (state === 'open') failures.push(message);
            return {statusCode: 500, body: message};
          }
        } finally {
          // A handler settling during cleanup was pending at handoff.
          if (state === 'open') pendingMocks.delete(request.id);
          activeCallbacks.delete(request.id);
        }
      });
  }
  await server.forAnyRequest().thenPassThrough();
  await server.start(0);

  async function seal() {
    if (state === 'sealed') return;
    // Block new handlers while draining queued request notifications.
    state = 'draining';
    await setImmediate();
    for (const description of pendingMocks.values()) {
      failures.push(
        `${description}: did not complete before ${label} finished.`,
      );
    }
    pendingMocks.clear();
    byRequestId.clear();
    state = 'sealed';
    await Promise.allSettled([...pendingBodyReads]);
  }

  return {
    env: buildProxyEnv(`http://127.0.0.1:${server.port}`, ca),
    seal,
    async stop() {
      await seal();
      await server.stop();
    },
  };
}

/**
 * Evaluates a static or dynamic mock, validates the response schema and HTTP
 * headers, and formats the result for `mockttp`.
 *
 * @param mock - Static response or handler configuration for the matched host.
 * @param request - Completed `mockttp` request received by the callback.
 * @param workDir - Scenario working directory passed to dynamic mock handlers.
 * @param requestBody - Request body text passed to dynamic mock handlers.
 */
async function mockResponse(
  mock: HttpMockConfig,
  request: CompletedRequest,
  workDir: string,
  requestBody: string,
): Promise<requestSteps.CallbackResponseMessageResult> {
  const authored =
    'response' in mock
      ? mock.response
      : await mock.handler({
          method: request.method,
          url: request.url,
          path: new URL(request.url).pathname,
          headers: request.headers,
          body: requestBody,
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

/**
 * Subscribes to `mockttp` request, abort, and response events to populate
 * phase events and track pending work.
 *
 * @param server - Local `mockttp` server instance to attach listeners to.
 * @param routes - Asserted HTTP routes used to match incoming requests.
 * @param mockedHosts - Hostnames handled by mocks instead of passing through.
 * @param recordEvent - Records a new event; returns `false` once the phase is sealed.
 * @param onAbort - Called when a client aborts an in-flight request.
 * @param byRequestId - Map linking `mockttp` request IDs to their `HttpEvent` records.
 * @param pendingBodyReads - Active body reads for non-mocked requests awaited during `seal`.
 */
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

  // Mock callbacks already receive complete bodies. Subscribing again makes
  // Mockttp buffer every upload and print a stack trace on client abort.
  if (routes.some((route) => !mockedHosts.has(new URL(route.url).hostname))) {
    await server.on('request', (request) => {
      const event = byRequestId.get(request.id);
      if (event === undefined || event.mocked || event.endpointId === null)
        return;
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
  }

  await server.on('response-initiated', (response) => {
    const event = byRequestId.get(response.id);
    if (event !== undefined) event.status = response.statusCode;
  });

  await server.on('response', (response) => {
    const event = byRequestId.get(response.id);
    if (event !== undefined) event.status = response.statusCode;
  });
}

/**
 * Converts an initiated `mockttp` request into a normalized `HttpEvent`
 * matched against scenario routes.
 *
 * @param routes - Asserted HTTP routes used to resolve `endpointId`.
 * @param mockedHosts - Hostnames handled by mocks, used to set `event.mocked`.
 * @param request - Initiated `mockttp` request with method, URL, destination, and timing.
 */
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

/**
 * Builds proxy and CA certificate environment variables for child processes
 * routed through this listener.
 *
 * @param proxyUrl - Local proxy URL (`http://127.0.0.1:<port>`) for proxy env vars.
 * @param ca - Local CA paths injected into Node, OpenSSL, Python, and curl trust vars.
 */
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

/**
 * Merges existing `NO_PROXY` entries with loopback hosts
 * (`localhost`, `127.0.0.1`, `::1`).
 *
 * @param existing - Current `NO_PROXY` or `no_proxy` comma-separated value, if set.
 */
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

/**
 * Returns the deduplicated hostnames from the scenario's HTTP routes.
 *
 * @param routes - Asserted HTTP routes to extract hostnames from.
 */
function uniqueHosts(routes: readonly HttpRoute[]): string[] {
  return [...new Set(routes.map((route) => new URL(route.url).hostname))];
}
