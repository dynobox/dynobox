import type {HttpEvent} from '@dynobox/evaluators';
import type {IrEndpoint, IrScenario} from '@dynobox/sdk/ir';

export type HttpRoute = {
  endpointId: string;
  method: string;
  url: string;
  host: string;
};

function assertedHttpEndpoints(scenario: IrScenario): Set<string> {
  const ids = new Set<string>();
  for (const assertion of scenario.assertions) {
    const steps = assertion.type === 'anyOf' ? assertion.steps : [assertion];
    for (const step of steps) {
      if ('endpointId' in step) ids.add(step.endpointId);
    }
  }
  return ids;
}

export function scenarioNeedsHttpCapture(scenario: IrScenario): boolean {
  return (
    Object.keys(scenario.httpMocks ?? {}).length > 0 ||
    assertedHttpEndpoints(scenario).size > 0
  );
}

export function buildHttpRoutes(scenario: IrScenario): HttpRoute[] {
  const assertedEndpointIds = assertedHttpEndpoints(scenario);

  return scenario.endpoints
    .filter((endpoint) => assertedEndpointIds.has(endpoint.id))
    .map(endpointToRoute);
}

export function matchHttpEndpointId(
  routes: readonly HttpRoute[],
  method: string,
  url: string,
): string | null {
  return matchHttpEndpointIds(routes, method, url)[0] ?? null;
}

function matchHttpEndpointIds(
  routes: readonly HttpRoute[],
  method: string,
  url: string,
): string[] {
  const normalizedMethod = method.toUpperCase();
  const normalizedUrl = normalizeUrl(url);
  return routes
    .filter(
      (route) =>
        route.method === normalizedMethod &&
        normalizeUrl(route.url) === normalizedUrl,
    )
    .map((route) => route.endpointId);
}

export function createHttpEvent(input: {
  routes: readonly HttpRoute[];
  method: string;
  url: string;
  host?: string | undefined;
  status?: number | undefined;
  requestBody?: string | undefined;
  timestamp?: string | undefined;
  mocked?: boolean | undefined;
}): HttpEvent {
  const [endpointId, ...additionalEndpointIds] = matchHttpEndpointIds(
    input.routes,
    input.method,
    input.url,
  );
  const event: HttpEvent = {
    endpointId: endpointId ?? null,
    method: input.method.toUpperCase(),
    url: normalizeUrl(input.url),
    host: input.host ?? hostFromUrl(input.url),
    timestamp: input.timestamp ?? new Date().toISOString(),
  };
  if (additionalEndpointIds.length > 0) {
    event.additionalEndpointIds = additionalEndpointIds;
  }
  if (input.status !== undefined) event.status = input.status;
  if (input.requestBody !== undefined && input.requestBody.length > 0) {
    event.requestBody = input.requestBody;
  }
  if (input.mocked === true) event.mocked = true;
  return event;
}

function endpointToRoute(endpoint: IrEndpoint): HttpRoute {
  return {
    endpointId: endpoint.id,
    method: endpoint.method.toUpperCase(),
    url: normalizeUrl(endpoint.url),
    host: hostFromUrl(endpoint.url),
  };
}

function normalizeUrl(url: string): string {
  return new URL(url).toString();
}

function hostFromUrl(url: string): string {
  return new URL(url).host;
}
