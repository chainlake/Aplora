/**
 * Lineage graph fixture smoke — verifies the new LineageGraph actually
 * spreads dagre's positions across the canvas, instead of stacking all
 * nodes at the origin (the "blank canvas" bug the user reported). Mocks
 * the gateway with an 11-node lineage fixture and asserts the rendered
 * React Flow nodes have *distinct* positions.
 *
 * Setup pattern copied from e2e/verify-review-fixes.spec.ts — that
 * suite is the established working shape for auth + project-scoped
 * routes + mock-gateway in this repo.
 *
 * NOT part of the standing suite. Delete after the lineage UI lands.
 */

import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

const PROJECT_ID = 'e2e-proj-1';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};

const PROJECT = {
  id: PROJECT_ID,
  orgId: 'e2e-org',
  name: 'E2E Project',
  description: 'Mocked project.',
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-01T00:00:00Z',
  createdBy: 'e2e-user',
  memberCount: 1,
  dashboardCount: 0,
  threadCount: 0,
  isDefault: 1,
  isDisabled: 0
};

const mkModel = (id: string, name: string, source: 'manual' | 'ai_agent') => ({
  id,
  orgId: 'e2e-org',
  projectId: PROJECT_ID,
  dataConnectionId: 'conn-1',
  name,
  baseTable: 'analytics.revenue',
  primaryKey: 'id',
  timeColumn: 'day',
  dimensions: [{ name: 'day', column: 'day', type: 'date' }],
  source,
  createdBy: 'u',
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-02T00:00:00Z',
  scope: 'project',
  sharedWithProjects: [],
  sharedWithUsers: []
});

const MODELS = [
  mkModel('m1', 'Revenue Model', 'manual'),
  mkModel('orders_daily', 'Orders Daily', 'ai_agent'),
  mkModel('orders_daily_v2', 'Orders Daily v2', 'manual'),
  mkModel('orders_daily_uk', 'Orders Daily UK', 'manual'),
  mkModel('orders_daily_us', 'Orders Daily US', 'manual')
];

const METRICS: unknown[] = [];

// 11-node fixture: 1 center + 2 upstream + 3 hop-1 downstream + 5 hop-2.
// Designed so the rendered nodes have 11 distinct positions (if dagre
// layout is wired in correctly).
const LINEAGE_FIXTURE = {
  nodes: [
    {
      id: 'model:orders_daily',
      type: 'model',
      label: 'Orders Daily',
      source: 'ai_agent',
      isCenter: true,
      isBoundary: false
    },
    {
      id: 'table:analytics.orders',
      type: 'table',
      label: 'analytics.orders',
      isCenter: false,
      isBoundary: false
    },
    {
      id: 'table:analytics.customers',
      type: 'table',
      label: 'analytics.customers',
      isCenter: false,
      isBoundary: false
    },
    {
      id: 'model:orders_daily_v2',
      type: 'model',
      label: 'Orders Daily v2',
      source: 'manual',
      isCenter: false,
      isBoundary: false
    },
    {
      id: 'model:orders_daily_uk',
      type: 'model',
      label: 'Orders Daily UK',
      source: 'manual',
      isCenter: false,
      isBoundary: false
    },
    {
      id: 'model:orders_daily_us',
      type: 'model',
      label: 'Orders Daily US',
      source: 'manual',
      isCenter: false,
      isBoundary: false
    },
    {
      id: 'metric:gmv',
      type: 'metric',
      label: 'gmv',
      source: 'ai_agent',
      isCenter: false,
      isBoundary: false
    },
    {
      id: 'metric:aov',
      type: 'metric',
      label: 'aov',
      source: 'ai_agent',
      isCenter: false,
      isBoundary: false
    },
    {
      id: 'metric:orders_count',
      type: 'metric',
      label: 'orders_count',
      source: 'manual',
      isCenter: false,
      isBoundary: false
    },
    {
      id: 'metric:refund_rate',
      type: 'metric',
      label: 'refund_rate',
      source: 'manual',
      isCenter: false,
      isBoundary: false
    },
    {
      id: 'metric:repeat_rate',
      type: 'metric',
      label: 'repeat_rate',
      source: 'manual',
      isCenter: false,
      isBoundary: false
    }
  ],
  edges: [
    {
      id: 'table:analytics.orders->model:orders_daily',
      from: 'table:analytics.orders',
      to: 'model:orders_daily'
    },
    {
      id: 'table:analytics.customers->model:orders_daily',
      from: 'table:analytics.customers',
      to: 'model:orders_daily'
    },
    {
      id: 'model:orders_daily->model:orders_daily_v2',
      from: 'model:orders_daily',
      to: 'model:orders_daily_v2'
    },
    {
      id: 'model:orders_daily->model:orders_daily_uk',
      from: 'model:orders_daily',
      to: 'model:orders_daily_uk'
    },
    {
      id: 'model:orders_daily->model:orders_daily_us',
      from: 'model:orders_daily',
      to: 'model:orders_daily_us'
    },
    { id: 'model:orders_daily_v2->metric:gmv', from: 'model:orders_daily_v2', to: 'metric:gmv' },
    { id: 'model:orders_daily_v2->metric:aov', from: 'model:orders_daily_v2', to: 'metric:aov' },
    {
      id: 'model:orders_daily_uk->metric:orders_count',
      from: 'model:orders_daily_uk',
      to: 'metric:orders_count'
    },
    {
      id: 'model:orders_daily_uk->metric:refund_rate',
      from: 'model:orders_daily_uk',
      to: 'metric:refund_rate'
    },
    {
      id: 'model:orders_daily_us->metric:repeat_rate',
      from: 'model:orders_daily_us',
      to: 'metric:repeat_rate'
    }
  ]
};

async function gatewayMock(route: Route) {
  const url = new URL(route.request().url());
  const path = url.pathname;
  if (route.request().method() === 'OPTIONS') {
    await route.fulfill({ status: 204, headers: CORS_HEADERS });
    return;
  }
  if (!path.startsWith('/api/')) {
    await route.continue();
    return;
  }
  const q = url.searchParams;
  let body: unknown = { success: true, data: [] };

  if (path === '/api/auth/capabilities') {
    body = { data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true } };
  } else if (path === '/api/home/overview') {
    body = {
      success: true,
      data: {
        scope: { org_id: 'e2e-org', accessible_project_ids: [PROJECT_ID], role: 'admin' },
        platform_overview: {
          queries_run_today: 0,
          agent_sessions_today: 0,
          charts_created_today: 0,
          active_projects: 1
        },
        security_audit: {
          blocked_write_attempts_today: 0,
          data_sources_connected: 0,
          tables_cataloged: 0
        }
      }
    };
  } else if (path === '/api/projects' || path === '/api/projects/') {
    body = { success: true, data: [PROJECT] };
  } else if (/^\/api\/projects\/[^/]+\/dashboard-folders\/?$/.test(path)) {
    body = { success: true, data: [] };
  } else if (/^\/api\/projects\/[^/]+\/dashboards\/?$/.test(path)) {
    body = { success: true, data: [] };
  } else if (/^\/api\/projects\/[^/]+\/metrics\/?$/.test(path)) {
    body = { success: true, data: [] };
  } else if (path.includes('/dashboard-folders')) {
    body = { success: true, data: [] };
  } else if (path.startsWith('/api/projects/')) {
    body = { success: true, data: PROJECT };
  } else if (path === '/api/models') {
    body = { success: true, data: MODELS };
  } else if (path === '/api/data-connections') {
    body = { success: true, data: [] };
  } else if (path === '/api/metrics') {
    body = { success: true, data: METRICS };
  } else if (path.startsWith('/api/models/') && path.endsWith('/dependents')) {
    body = { success: true, data: { count: 0, byType: [] } };
  } else if (/^\/api\/models\/.+/.test(path)) {
    const id = path.split('/')[3];
    const m = MODELS.find((x) => x.id === id) ?? MODELS[0];
    body = { success: true, data: m };
  } else if (path === '/api/lineage') {
    // LineageGraph sends `resourceType=<type>&resourceId=<id>` (id is
    // *without* the `<type>:` prefix — parseLineageNodeId strips it).
    const rid = q.get('resourceId');
    const rtype = q.get('resourceType');
    if (rtype === 'model' && rid === 'orders_daily') {
      body = { success: true, data: LINEAGE_FIXTURE };
    } else {
      body = { success: true, data: { nodes: [], edges: [] } };
    }
  }

  await route.fulfill({
    status: 200,
    contentType: 'application/json',
    json: body,
    headers: CORS_HEADERS
  });
}

async function signIn(page: Page) {
  // Zitadel-era stub: seed the OIDC session so the app boots authenticated
  // without any external auth service (replaces @clerk/testing).
  await stubZitadelAuth(page);
}

test('lineage fixture — 11 nodes spread, not stacked at origin', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  await page.route((url) => url.pathname.startsWith('/api/'), gatewayMock);
  await signIn(page);

  await page.goto(`/p/${PROJECT_ID}/models/orders_daily?tab=lineage`);
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(1500);

  await page.screenshot({ path: 'e2e/screenshots/lineage-fixture.png', fullPage: true });

  await page.waitForSelector('.react-flow__node', { timeout: 15_000 });

  const nodeInfo = await page.$$eval('.react-flow__node', (els) =>
    els.map((el) => {
      const e = el as HTMLElement;
      const t = e.style.transform || '';
      const m = t.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/);
      const rect = e.getBoundingClientRect();
      return {
        x: m ? Number(m[1]) : 0,
        y: m ? Number(m[2]) : 0,
        cssWidth: rect.width,
        cssHeight: rect.height,
        offsetWidth: e.offsetWidth,
        offsetHeight: e.offsetHeight,
        styleWidth: e.style.width,
        styleHeight: e.style.height
      };
    })
  );

  console.log(`[test] node info:`, JSON.stringify(nodeInfo, null, 2));

  // Also grab the viewport transform.
  const viewport = await page.$eval('.react-flow__viewport', (el) => {
    const t = (el as HTMLElement).style.transform || '';
    const m = t.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)\s*scale\(([-\d.]+)\)/);
    return m
      ? { x: Number(m[1]), y: Number(m[2]), zoom: Number(m[3]) }
      : { x: 0, y: 0, zoom: 1, raw: t };
  });
  console.log(`[test] viewport: ${JSON.stringify(viewport)}`);

  const positions = nodeInfo.map((n) => ({ x: n.x, y: n.y }));
  console.log(`[test] rendered node count: ${positions.length}`);

  const uniq = new Set(positions.map((p) => `${Math.round(p.x)},${Math.round(p.y)}`));
  console.log(`[test] unique positions: ${uniq.size}`);

  await page.screenshot({ path: 'e2e/screenshots/lineage-fixture-rendered.png', fullPage: true });

  expect(uniq.size, 'nodes should not be stacked at the same position').toBeGreaterThanOrEqual(10);
  expect(errors.filter((e) => /Minified React error|Cannot read propert/.test(e))).toEqual([]);
});
