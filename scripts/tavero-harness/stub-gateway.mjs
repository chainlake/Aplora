/**
 * Local stub gateway + stub OIDC authority for Tavero scans / manual browser
 * verification (no real backend or credentials in this environment).
 *
 * Serves on http://127.0.0.1:8787:
 *  - GET /api/public/auth-config   -> zitadel provider pointing at THIS server
 *  - GET /.well-known/openid-configuration + GET /userinfo (stub OIDC)
 *  - GET /api/bootstrap            -> full org-scoped slices in one trip
 *  - GET /api/orgs/mine, /api/auth/capabilities, /api/notifications*
 *  - anything else under /api/     -> { success: false, data: null }
 *    (the exact fallback the Playwright e2e stubs use; pages render their
 *    empty/error states instead of crashing)
 *
 * Run:  node /tmp/opencode/stub-gateway.mjs
 * Dev:  VITE_GATEWAY_BASE_URL=http://127.0.0.1:8787 npm run dev
 */
import http from 'node:http';

const ORIGIN = 'http://127.0.0.1:8787';

const ORGS = [
  {
    id: 'org-bsc',
    name: 'BSC',
    role: 'org:admin',
    createdAt: '2026-10-10T02:55:05Z',
    updatedAt: '2026-10-15T00:00:00Z'
  },
  {
    id: 'org-atlas',
    name: 'Atlas',
    role: 'org:member',
    createdAt: '2026-09-01T00:00:00Z',
    updatedAt: '2026-10-20T00:00:00Z'
  }
];

const NOTIFICATIONS = [
  {
    id: 'n-1',
    type: 'refresh_failed',
    title: 'Refresh failed: nightly_orders',
    body: 'Dataset refresh',
    status: 'unread',
    createdAt: '2026-11-18T05:00:00Z',
    superseded: false,
    actions: []
  },
  {
    id: 'n-2',
    type: 'share',
    title: 'Mia shared "Q4 forecast" with you',
    body: 'Dashboard',
    status: 'unread',
    createdAt: '2026-11-18T04:00:00Z',
    superseded: false,
    actions: []
  }
];

const json = (res, data, status = 200) => {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, content-type, x-org-id',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS'
  });
  res.end(body);
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, ORIGIN);
  const { pathname } = url;
  if (!pathname.includes('.well-known')) console.log(`${req.method} ${pathname}`);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'authorization, content-type, x-org-id',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS'
    });
    res.end();
    return;
  }

  // --- stub OIDC authority -------------------------------------------------
  if (pathname === '/.well-known/openid-configuration') {
    json(res, {
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/v2/authorize`,
      token_endpoint: `${ORIGIN}/oauth/v2/token`,
      userinfo_endpoint: `${ORIGIN}/userinfo`,
      jwks_uri: `${ORIGIN}/keys`
    });
    return;
  }
  if (pathname === '/userinfo') {
    json(res, { sub: 'u-tavero', name: 'Tavero Reviewer', email: 'reviewer@example.com' });
    return;
  }

  // --- gateway --------------------------------------------------------------
  if (pathname === '/api/public/auth-config') {
    json(res, {
      success: true,
      data: { provider: 'zitadel', authority: ORIGIN, clientId: 'tavero-client-1' }
    });
    return;
  }
  if (pathname === '/api/bootstrap') {
    json(res, {
      success: true,
      data: {
        slices: {
          organizations: { ok: true, data: { organizations: ORGS } },
          capabilities: { ok: true, data: {} },
          agentStatus: { ok: true, data: { enabled: true } },
          agentModels: {
            ok: true,
            data: [{ id: 'm1', name: 'Review Model', provider: 'stub', isDefault: true }]
          },
          agentThreads: { ok: true, data: [] },
          connections: { ok: true, data: [] }
        },
        resolvedOrgId: 'org-bsc',
        suggestedProjectId: null
      }
    });
    return;
  }
  if (pathname === '/api/orgs/mine') {
    json(res, { success: true, data: { organizations: ORGS } });
    return;
  }
  if (pathname === '/api/auth/capabilities') {
    json(res, {
      data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true }
    });
    return;
  }
  if (pathname === '/api/notifications/unread-count') {
    json(res, { success: true, data: { count: 2 } });
    return;
  }
  if (pathname === '/api/notifications' && req.method === 'GET') {
    json(res, { success: true, data: { notifications: NOTIFICATIONS } });
    return;
  }
  if (pathname.startsWith('/api/')) {
    // Proven-safe fallback (mirrors the e2e fetch stubs): pages render
    // empty/error states, never crash.
    json(res, { success: false, data: null });
    return;
  }
  json(res, { error: 'not found' }, 404);
});

server.listen(8787, '127.0.0.1', () => console.log('stub gateway on http://127.0.0.1:8787'));
