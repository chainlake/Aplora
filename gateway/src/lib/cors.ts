import type { Env } from '../types';

const DEFAULT_ORIGINS = ['https://app.example.com', 'http://localhost:5173'];

function allowedOrigins(env: Env): string[] {
  const configured = env.CORS_ALLOWED_ORIGINS?.split(',').map((origin) => origin.trim()).filter(Boolean) || [];
  return [...new Set([...DEFAULT_ORIGINS, ...configured])];
}

function originFor(request: Request, env: Env): string | undefined {
  const origin = request.headers.get('Origin');
  return origin && allowedOrigins(env).includes(origin) ? origin : undefined;
}

export function preflight(request: Request, env: Env): Response {
  const origin = originFor(request, env);
  if (!origin) return new Response(null, { status: 403 });
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Requested-With, X-Org-Id',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Max-Age': '86400',
      // Private Network Access: the console may reach the gateway through a
      // local/private address (local forward, split-DNS, VPN). Without this,
      // Chrome hard-blocks every cross-origin fetch/SSE stream with
      // "Permission was denied for this request to access the `local`
      // address space". Harmless when the gateway is reached publicly.
      'Access-Control-Allow-Private-Network': 'true',
      Vary: 'Origin'
    }
  });
}

export function withCors(request: Request, env: Env, response: Response): Response {
  const origin = originFor(request, env);
  if (!origin) return response;
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Vary', 'Origin');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
