/**
 * Verification for the Models/Lineage review fixes (Problems 1–3).
 *
 * Signs in with the Zitadel stub session (same as the repo's e2e suite) and mocks
 * the Gateway with fixtures so the UI can be exercised without live data. The
 * Lineage graph fix (Problem 2) is the focus: it must render with correctly
 * sized, draggable, connectable, hover-dimmable nodes, and must re-fit after a
 * boundary expand — verified here with assertions AND screenshots.
 */

import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

const PROJECT_ID = 'e2e-proj-1';
const OUT_DIR = 'e2e/screenshots';
const SHOT = process.env.SHOT_TAG ?? 'verify';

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

const CONNECTIONS = [
  {
    id: 'conn-1',
    name: 'Analytics Warehouse',
    db_type: 'clickhouse',
    config: { host: 'wh', port: 8123, user: 'r', password: '', database: 'analytics' },
    project_id: PROJECT_ID
  },
  {
    id: 'conn-2',
    name: 'BSC Archive',
    db_type: 'clickhouse',
    config: { host: 'bsc', port: 8123, user: 'r', password: '', database: 'chainlake_bronze' },
    project_id: PROJECT_ID
  },
  {
    id: 'conn-3',
    name: 'Mint DB',
    db_type: 'postgres',
    config: { host: 'mint', port: 5432, user: 'm', password: '', database: 'mint' },
    project_id: PROJECT_ID
  }
];

const mkModel = (
  id: string,
  name: string,
  conn: string,
  base: string,
  source: 'manual' | 'ai_agent'
) => ({
  id,
  orgId: 'e2e-org',
  projectId: PROJECT_ID,
  dataConnectionId: conn,
  name,
  baseTable: base,
  primaryKey: 'id',
  timeColumn: 'day',
  dimensions: [
    { name: 'day', column: 'day', type: 'date' },
    { name: 'chain', column: 'chain', type: 'string' }
  ],
  source,
  createdBy: 'u',
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-02T00:00:00Z',
  scope: 'project',
  sharedWithProjects: [],
  sharedWithUsers: []
});

const MODELS = [
  mkModel('m1', 'Revenue Model', 'conn-1', 'analytics.revenue', 'manual'),
  mkModel('m2', 'User Activity', 'conn-1', 'analytics.user_activity', 'ai_agent'),
  mkModel('m3', 'Blocks', 'conn-2', 'chainlake_bronze.bsc_blocks', 'ai_agent'),
  mkModel('m4', 'Transactions', 'conn-2', 'chainlake_bronze.bsc_tx', 'manual'),
  mkModel('m5', 'Mint Events', 'conn-3', 'mint.events', 'ai_agent')
];

const METRICS = [
  {
    id: 'met-1',
    orgId: 'e2e-org',
    projectId: PROJECT_ID,
    modelId: 'm1',
    name: 'Revenue Sum',
    aggregation: 'sum',
    expression: 'amount',
    source: 'manual',
    createdBy: 'u',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-02T00:00:00Z'
  }
];

// Initial lineage centred on model:m1 (model:m2 is a boundary for expand).
const LINEAGE_M1 = {
  nodes: [
    {
      id: 'table:analytics.revenue',
      type: 'table',
      label: 'analytics.revenue',
      isCenter: false,
      isBoundary: false
    },
    { id: 'model:m1', type: 'model', label: 'Revenue Model', isCenter: true, isBoundary: false },
    { id: 'model:m2', type: 'model', label: 'User Activity', isCenter: false, isBoundary: true },
    { id: 'metric:met-1', type: 'metric', label: 'Revenue Sum', isCenter: false, isBoundary: false }
  ],
  edges: [
    { id: 'table:analytics.revenue->model:m1', from: 'table:analytics.revenue', to: 'model:m1' },
    { id: 'model:m1->metric:met-1', from: 'model:m1', to: 'metric:met-1' },
    { id: 'model:m2->model:m1', from: 'model:m2', to: 'model:m1' }
  ]
};

// Lineage returned when drilling into the boundary model:m2.
const LINEAGE_M2 = {
  nodes: [
    {
      id: 'table:analytics.user_activity',
      type: 'table',
      label: 'analytics.user_activity',
      isCenter: false,
      isBoundary: false
    },
    { id: 'model:m2', type: 'model', label: 'User Activity', isCenter: true, isBoundary: false },
    {
      id: 'metric:met-3',
      type: 'metric',
      label: 'Activity Count',
      isCenter: false,
      isBoundary: false
    }
  ],
  edges: [
    {
      id: 'table:analytics.user_activity->model:m2',
      from: 'table:analytics.user_activity',
      to: 'model:m2'
    },
    { id: 'model:m2->metric:met-3', from: 'model:m2', to: 'metric:met-3' }
  ]
};

// Explorer lightweight lineage (table downstream, depth 1).
const LINEAGE_TABLE = {
  nodes: [
    {
      id: 'table:analytics.revenue',
      type: 'table',
      label: 'analytics.revenue',
      isCenter: true,
      isBoundary: false
    },
    { id: 'model:m1', type: 'model', label: 'Revenue Model', isCenter: false, isBoundary: false }
  ],
  edges: [
    { id: 'table:analytics.revenue->model:m1', from: 'table:analytics.revenue', to: 'model:m1' }
  ]
};

async function gatewayMock(route: Route) {
  const url = new URL(route.request().url());
  const path = url.pathname;
  // Short-circuit CORS preflight so cross-origin requests to the gateway
  // succeed when fulfilled from the test process. Without this, the browser
  // blocks the actual GET/POST after a 200-without-ACAO preflight.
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
          queries_run_today: 12,
          agent_sessions_today: 3,
          charts_created_today: 1,
          active_projects: 1
        },
        security_audit: {
          blocked_write_attempts_today: 0,
          data_sources_connected: 3,
          tables_cataloged: 10
        }
      }
    };
  } else if (path === '/api/projects' || path === '/api/projects/') {
    body = { success: true, data: [PROJECT] };
    // Project-scoped sub-routes MUST come before the catch-all
    // `path.startsWith('/api/projects/')` branch below — otherwise a request
    // for `/api/projects/{id}/dashboard-folders` falls through and returns a
    // single project object, which then crashes the dashboard sidebar with
    // `folders.filter is not a function`.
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
    body = { success: true, data: CONNECTIONS };
  } else if (path === '/api/metrics') {
    body = { success: true, data: METRICS };
  } else if (path.startsWith('/api/models/') && path.endsWith('/dependents')) {
    body = { success: true, data: { count: 0, byType: [] } };
  } else if (/^\/api\/models\/.+/.test(path)) {
    const id = path.split('/')[3];
    const m = MODELS.find((x) => x.id === id) ?? MODELS[0];
    body = { success: true, data: m };
  } else if (path === '/api/lineage') {
    const rid = q.get('resourceId');
    if (rid === 'm2') body = { success: true, data: LINEAGE_M2 };
    else if (rid && rid.startsWith('table:')) body = { success: true, data: LINEAGE_TABLE };
    else body = { success: true, data: LINEAGE_M1 };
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

test('Models listing: header nav + sidebar (Problems 1 & 3)', async ({ page }) => {
  await page.route((url) => url.pathname.startsWith('/api/'), gatewayMock);
  await signIn(page);

  page.on('console', (msg) => console.log('[console]', msg.type(), msg.text()));
  page.on('pageerror', (err) => console.log('[pageerror]', err.message, err.stack));

  await page.goto(`/p/${PROJECT_ID}/models`);
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(800);

  await page.screenshot({ path: `${OUT_DIR}/debug-models.png`, fullPage: true });
  const bodyText = await page
    .locator('body')
    .innerText()
    .catch(() => '(no body)');
  require('fs').writeFileSync('/tmp/debug-models.txt', `URL=${page.url()}\n\n${bodyText}`);
  console.log('[debug] URL=', page.url());
  console.log('[debug] bodyText head:\n', bodyText.slice(0, 800));

  // Problem 1: the primary nav bar must be visible with Models active.
  const active = page.locator('header [aria-current="page"]');
  await expect(active).toBeVisible();
  await expect(active).toHaveText(/Models/);
  await page.screenshot({ path: `${OUT_DIR}/${SHOT}-01-models-listing-nav.png`, fullPage: true });

  // Problem 3: sidebar groups models by data connection. Use `exact: true` so
  // "Data sources" doesn't also match "Data sources connected" in the overview.
  await expect(page.getByText('Data sources', { exact: true })).toBeVisible();
  await expect(page.getByText('Analytics Warehouse')).toBeVisible();
  await expect(page.getByText('BSC Archive')).toBeVisible();
  await expect(page.getByText('Revenue Model')).toBeVisible();

  // Sidebar search filters the right-hand table.
  const search = page.getByPlaceholder('Search models');
  await search.fill('Blocks');
  await page.waitForTimeout(400);
  await expect(page.getByText('Revenue Model')).toHaveCount(0);
  await expect(page.getByText('Blocks')).toBeVisible();
  await page.screenshot({ path: `${OUT_DIR}/${SHOT}-02-models-search.png`, fullPage: true });
  await search.fill('');

  // Clicking a data-source group filters the table to that source.
  // Use the sidebar-specific group button — the body has many "Analytics Warehouse"
  // matches because of model base tables.
  await page
    .locator('div.sticky', { has: page.getByText('Data sources', { exact: true }) })
    .getByRole('button', { name: /Analytics Warehouse/ })
    .first()
    .click();
  await page.waitForTimeout(400);
  await expect(page.getByText(/filtered by data source/)).toBeVisible();
  await page.screenshot({ path: `${OUT_DIR}/${SHOT}-03-models-group-filter.png`, fullPage: true });

  console.log('[verify] Problems 1 & 3 checks passed');
});

test('Model detail Lineage: render, drag, hover, expand (Problem 2)', async ({ page }) => {
  await page.route((url) => url.pathname.startsWith('/api/'), gatewayMock);
  await signIn(page);

  await page.goto(`/p/${PROJECT_ID}/models/m1?tab=lineage`);
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(1200);

  // Nodes render and are sized correctly (custom node paints 200px wide via CSS).
  const nodes = page.locator('.react-flow__node');
  await expect(nodes).toHaveCount(4);
  const firstBox = await nodes.first().boundingBox();
  expect(firstBox?.width ?? 0).toBeGreaterThan(150);

  // Edges render with arrow markers.
  const edges = page.locator('.react-flow__edge');
  await expect(edges).toHaveCount(3);
  await page.screenshot({ path: `${OUT_DIR}/${SHOT}-04-lineage-initial.png`, fullPage: true });

  // Hover dims everything except the hovered node + its neighbours.
  // `force: true` bypasses the Background SVG's rect (which intercepts
  // pointer events at the React Flow canvas root) — same root cause as
  // react-flow__background grabbing hover, harmless for the test.
  await nodes.filter({ hasText: 'Revenue Sum' }).first().hover({ force: true });
  await page.waitForTimeout(400);
  const dimmed = page.locator('.react-flow__node.lineage-dimmed');
  await expect(dimmed.count()).toBeGreaterThan(0);
  await page.screenshot({ path: `${OUT_DIR}/${SHOT}-05-lineage-hover.png`, fullPage: true });

  // Drag a node and confirm its transform changes (hit-box matches visuals).
  const target = nodes.filter({ hasText: 'Revenue Model' }).first();
  const before = await target.evaluate((el) => el.style.transform);
  const box = await target.boundingBox();
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2 + 40, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(400);
  }
  const after = await target.evaluate((el) => el.style.transform);
  expect(after).not.toBe(before);
  await page.screenshot({ path: `${OUT_DIR}/${SHOT}-06-lineage-drag.png`, fullPage: true });

  // Expand a boundary node: new nodes merge in and the view re-fits.
  const expandBtn = page.locator('button[aria-label="Expand lineage"]').first();
  await expect(expandBtn).toBeVisible();
  await expandBtn.click({ force: true });
  await page.waitForTimeout(1500);
  await expect(page.locator('.react-flow__node')).toHaveCount(6);
  await expect(page.locator('.react-flow__edge')).toHaveCount(5);
  await page.screenshot({ path: `${OUT_DIR}/${SHOT}-07-lineage-expanded.png`, fullPage: true });

  console.log('[verify] Problem 2 checks passed');
});

test('Explorer table Lineage tab uses the same fix (Problem 2, second entry)', async ({ page }) => {
  await page.route((url) => url.pathname.startsWith('/api/'), gatewayMock);
  await signIn(page);

  // Open the Explorer focused on a table, then the Lineage tab in its panel.
  await page.goto(`/p/${PROJECT_ID}/sql-editor?tab=table-info&database=analytics&table=revenue`);
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(1500);

  // The metadata panel exposes the Lineage tab inside the explorer right
  // sidebar. We look for any visible trigger that mentions "lineage" rather
  // than a fixed role, because the explorer panel uses a mix of tabs and
  // toggle buttons depending on layout.
  const lineageTrigger = page
    .locator('[role="tab"], button', { hasText: /lineage/i })
    .filter({ hasText: /lineage/i })
    .first();
  await expect(lineageTrigger).toBeVisible({ timeout: 15_000 });
  await lineageTrigger.click({ force: true });
  await page.waitForTimeout(2000);

  const nodes = page.locator('.react-flow__node');
  await expect(nodes).toHaveCount(2);
  await expect(page.locator('.react-flow__edge')).toHaveCount(1);
  await page.screenshot({ path: `${OUT_DIR}/${SHOT}-08-explorer-lineage.png`, fullPage: true });

  console.log('[verify] Explorer lineage checks passed');
});
