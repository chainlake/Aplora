import { failure, json } from '../lib/http';
import { DEFAULT_CONNECTOR_URL, headersFn } from '../connectors/connector';
import type { Env, Identity } from '../types';

/**
 * Generic catch-all proxy for /api/connectors/* (anything not already
 * matched by a more specific route, e.g. /api/connectors/types,
 * /api/connectors/popular) -- forwards to the connector service.
 *
 * FIXED bug found live ("Add data source" dialog showed no
 * connector types, GET /api/connectors/types 401): this used to build
 * its own header set via `new Headers(request.headers)`, forwarding the
 * BROWSER's own headers (its end-user Authorization: Bearer token,
 * meaningless to the connector, which has no concept of end-user
 * identity at all) and never setting `X-Internal-Token` --
 * the one header the connector's own middleware actually checks
 * (see CONNECTOR_INTERNAL_TOKEN's comment in connector.ts and
 * the connector service's main.py). The REAL query-execution path
 * (connector.ts's queryConnector/queryConnectorMetadata) already builds
 * headers correctly via its own `headersFn` -- this generic proxy
 * apparently never got updated to match when that CF-Access-* /
 * X-Internal-Token auth was added (memory: "Connector public ingress
 * was a security gap... Fixed by removing public ingress rule and
 * adding CONNECTOR_INTERNAL_TOKEN middleware" -- this file was the one
 * path that fix didn't reach). Every request funneled through this
 * catch-all has been silently 401ing at the connector's own middleware
 * ever since, independent of anything in this session's other work.
 *
 * Now reuses connector.ts's own `headersFn` (exported for this reuse)
 * instead of building a second, incorrect header set here -- one
 * correct implementation, not two that can drift.
 */
export async function handleConnectorProxy(env: Env, ctx: Identity, request: Request, suffix: string): Promise<Response> {
  const url = env.CONNECTOR_ORIGIN || DEFAULT_CONNECTOR_URL;
  const target = new URL(`${url}${suffix}`, url);

  try {
    const upstream = await fetch(target.toString(), {
      method: request.method,
      headers: headersFn(env),
      body: request.method !== 'GET' && request.method !== 'HEAD' ? await request.text() : undefined,
    });
    const data = await upstream.json();
    if (!upstream.ok) {
      const message = typeof data === 'object' && data !== null && 'detail' in data ? String((data as Record<string, unknown>).detail) : JSON.stringify(data);
      return failure(message, upstream.status);
    }
    return json({ success: true, data: Array.isArray(data) ? data : { ...(data as Record<string, unknown>) } });
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Proxy to connector failed', 502);
  }
}
