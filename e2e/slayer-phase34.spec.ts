import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * SLayer Phase 3/4 console surface: semantic query tab, metric formula
 * field, model ingest from table columns, dashboard refresh schedules.
 * Backend is fully mocked (page.route); the spec asserts rendered copy,
 * request payloads, and the p0 hygiene gates (no pageerror / console.error,
 * no unexpected failed requests).
 */
const ALLOWED_FAILURES: RegExp[] = [/favicon\.ico/];

interface Trackers {
  errors: string[];
  failed: string[];
}

function track(page: Page): Trackers {
  const t: Trackers = { errors: [], failed: [] };
  page.on('pageerror', (err) => t.errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    if (/failed to load resource|ERR_NETWORK_CHANGED|ERR_INTERNET_DISCONNECTED/i.test(msg.text()))
      return;
    t.errors.push(`console.error: ${msg.text()}`);
  });
  page.on('response', (res) => {
    if (res.status() >= 400 && !ALLOWED_FAILURES.some((re) => re.test(res.url()))) {
      t.failed.push(`${res.status()} ${res.request().method()} ${res.url()}`);
    }
  });
  return t;
}

function expectClean(t: Trackers) {
  expect(t.errors, `console/page errors:\n${t.errors.join('\n')}`).toEqual([]);
  expect(t.failed, `failed requests:\n${t.failed.join('\n')}`).toEqual([]);
}

async function captureModelDetailScreenshots(page: Page, name: string): Promise<void> {
  if (process.env.MODEL_DETAIL_SCREENSHOTS !== '1') return;
  const width = page.viewportSize()?.width ?? 1280;
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.evaluate(() => {
      window.scrollTo(0, 0);
      for (const element of document.querySelectorAll<HTMLElement>('.overflow-y-auto')) {
        element.scrollTop = 0;
      }
    });
    await page.waitForTimeout(350);
    await page.screenshot({
      path: `docs/design/reference/model-view-screenshots/impl-${name}-${width}-${scheme}.png`,
      fullPage: true
    });
  }
}

const MODEL = {
  id: 'mo-1',
  orgId: 'e2e-org',
  name: 'Orders Model',
  source: 'manual',
  baseTable: 'public.orders',
  primaryKey: 'id',
  timeColumn: null,
  dimensions: [
    { name: 'status', column: 'status', type: 'varchar', description: '' },
    { name: 'amount', column: 'amount', type: 'decimal(10,2)', description: '' }
  ],
  dataConnectionId: 'dc-1',
  createdBy: 'u-e2e',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-02T00:00:00Z',
  scope: 'personal',
  sharedWithUsers: []
};

const METRICS = [
  {
    id: 'me-1',
    orgId: 'e2e-org',
    modelId: 'mo-1',
    name: 'Total amount',
    aggregation: 'sum',
    expression: 'amount',
    formula: null,
    source: 'manual',
    createdBy: 'u-e2e',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z'
  },
  {
    id: 'me-2',
    orgId: 'e2e-org',
    modelId: 'mo-1',
    name: 'AOV',
    aggregation: 'avg',
    expression: 'amount',
    formula: 'sum(amount) / count(*)',
    source: 'manual',
    createdBy: 'u-e2e',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z'
  }
];

const COMPILED_SQL =
  'SELECT status AS "status", SUM(amount) AS "v" FROM public.orders GROUP BY status LIMIT 100';

const RELATIONSHIP = {
  id: 'rel-1',
  orgId: 'e2e-org',
  sourceModelId: 'mo-1',
  sourceModelName: 'Orders Model',
  targetModelId: 'mo-2',
  targetModelName: 'Customers',
  sourceColumns: ['customer_id'],
  targetColumns: ['id'],
  cardinality: 'many_to_one',
  crossFilterDirection: 'single',
  isActive: true,
  joinType: 'left',
  name: 'orders_customers',
  description: null,
  source: 'manual',
  canMutate: true,
  createdBy: 'u-e2e',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-02T00:00:00Z'
};

const JOINED_FIELDS = [
  {
    path: 'org_e2e_org__customers.region',
    label: 'Customers.Region',
    modelId: 'mo-2',
    modelName: 'Customers',
    name: 'Region',
    slayerName: 'region',
    kind: 'dimension',
    type: 'varchar'
  },
  {
    path: 'org_e2e_org__customers.lifetime_value',
    label: 'Customers.Lifetime value',
    modelId: 'mo-2',
    modelName: 'Customers',
    name: 'Lifetime value',
    slayerName: 'lifetime_value',
    kind: 'measure'
  }
];

const requests: Array<{ method: string; path: string; body: unknown }> = [];
let schedules: Array<Record<string, unknown>> = [];

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const method = route.request().method();
      let body: unknown = null;
      try {
        body = route.request().postDataJSON();
      } catch {
        body = null;
      }
      if (!path.startsWith('/api/bootstrap') && !path.startsWith('/api/auth/')) {
        requests.push({ method, path, body });
      }
      const ok = (data: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', json: { success: true, data } });
      if (path === '/api/bootstrap') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: {
            success: true,
            data: {
              slices: {
                organizations: {
                  ok: true,
                  data: { organizations: [{ id: 'e2e-org', name: 'E2E Org' }] }
                },
                capabilities: { ok: true, data: {} }
              },
              resolvedOrgId: 'e2e-org',
              suggestedProjectId: null
            }
          }
        });
      }
      if (path === '/api/orgs/mine') {
        return ok({ organizations: [{ id: 'e2e-org', name: 'E2E Org' }] });
      }
      if (path === '/api/auth/capabilities') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: { data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true } }
        });
      }
      if (path.includes('/dashboard-folders')) return ok([]);
      if (path === '/api/models/mo-1') return ok(MODEL);
      if (path === '/api/models/mo-1/dependents') return ok({ count: 0, byType: [] });
      if (path === '/api/metrics' || path.startsWith('/api/metrics?')) return ok(METRICS);
      if (path === '/api/relationships' && url.searchParams.get('modelId') === 'mo-1') {
        return ok([RELATIONSHIP]);
      }
      if (path === '/api/data-connections') {
        return ok([{ id: 'dc-1', name: 'Warehouse', db_type: 'clickhouse' }]);
      }
      if (
        path.startsWith('/api/data-explorer/tables/') ||
        path.startsWith('/api/explorer/table/')
      ) {
        return ok({
          database: 'public',
          table: 'orders',
          columns: [
            { name: 'id', type: 'UInt64' },
            { name: 'status', type: 'String' },
            { name: 'amount', type: 'Decimal(10, 2)' }
          ]
        });
      }
      if (path === '/api/slayer/models/mo-1') {
        return ok({
          chainlake: { modelId: 'mo-1', connectionId: 'dc-1' },
          slayer: { name: 'Orders Model', data_source: 'ds', columns: [], measures: [] },
          joinedFields: JOINED_FIELDS
        });
      }
      if (path === '/api/slayer/query' && method === 'POST') {
        const b = (body ?? {}) as Record<string, unknown>;
        if (b.execute) {
          return ok({
            queryId: 'q-1',
            status: 'success',
            sql: COMPILED_SQL,
            columns: ['status', 'v'],
            rows: [{ status: 'ok', v: 42 }],
            meta: []
          });
        }
        return ok({ sql: COMPILED_SQL, columns: ['status', 'v'] });
      }
      if (path === '/api/slayer/validate' && method === 'POST') {
        return ok([{ modelId: 'mo-1', name: 'Orders Model', ok: true, issues: [] }]);
      }
      if (path === '/api/dashboards/d-1') {
        return ok({
          id: 'd-1',
          title: 'Board',
          charts: [],
          variables: [],
          report: null,
          isPublic: false,
          scope: 'personal',
          updatedAt: '2026-01-02T00:00:00Z'
        });
      }
      if (path === '/api/dashboards/d-1/refresh-schedules' && method === 'GET') {
        return ok(schedules);
      }
      if (path === '/api/dashboards/d-1/refresh-schedules' && method === 'POST') {
        const b = (body ?? {}) as Record<string, unknown>;
        const created = {
          id: 'sch-1',
          dashboardId: 'd-1',
          chartId: null,
          intervalSeconds: b.intervalSeconds ?? 3600,
          enabled: b.enabled ?? true,
          slayer: null,
          nextRunAt: '2026-11-05T00:00:00Z',
          lastRunAt: null,
          lastStatus: null,
          failureCount: 0,
          createdBy: 'u-e2e',
          createdAt: '2026-11-04T00:00:00Z',
          updatedAt: '2026-11-04T00:00:00Z'
        };
        schedules = [created];
        return route.fulfill({
          status: 201,
          contentType: 'application/json',
          json: { success: true, data: created }
        });
      }
      if (path === '/api/dashboards/d-1/refresh-schedules/sch-1' && method === 'PATCH') {
        const b = (body ?? {}) as Record<string, unknown>;
        schedules = schedules.map((s) => ({ ...s, ...b }));
        return ok(schedules[0]);
      }
      if (path === '/api/dashboards/d-1/refresh-schedules/sch-1' && method === 'DELETE') {
        schedules = [];
        return ok({ id: 'sch-1' });
      }
      if (method === 'PATCH' && path === '/api/metrics/me-2') {
        return ok({ ...(METRICS[1] as object), ...(body as object) });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: { success: true, data: [] }
      });
    }
  );
}

test.beforeEach(() => {
  requests.length = 0;
  schedules = [];
});

test('semantic tab: pick measures, preview SQL, trial run, validate', async ({ page }) => {
  const t = track(page);
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/models/mo-1?tab=semantic', { waitUntil: 'commit' });

  // D0-1 kind badges + measure/dimension pickers render.
  await expect(page.getByText('Total amount').first()).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('AOV').first()).toBeVisible();
  await expect(page.getByText('status').first()).toBeVisible();

  // Related fields reachable through relationships are offered alongside the
  // model's own dimensions/measures.
  await expect(page.getByText('Customers.Region').first()).toBeVisible();
  await expect(page.getByText('Customers.Lifetime value').first()).toBeVisible();
  await page.getByText('Customers.Region').first().click();
  await page.getByText('Customers.Lifetime value').first().click();

  // Measure checkboxes are pre-checked from saved metrics; preview compiles.
  await page.getByRole('button', { name: /预览 SQL|Preview SQL/ }).click();
  await expect(page.getByText('SELECT status AS', { exact: false }).first()).toBeVisible({
    timeout: 15000
  });

  const previewCall = requests.find(
    (r) => r.path === '/api/slayer/query' && (r.body as Record<string, unknown>)?.execute !== true
  );
  expect(previewCall).toBeTruthy();
  expect((previewCall!.body as Record<string, unknown>).modelId).toBe('mo-1');
  expect((previewCall!.body as Record<string, unknown>).dry_run ?? true).toBeTruthy();
  expect((previewCall!.body as Record<string, unknown>).dimensions).toContain(
    'org_e2e_org__customers.region'
  );
  expect((previewCall!.body as Record<string, unknown>).measures).toContain(
    'org_e2e_org__customers.lifetime_value'
  );

  // Trial run renders the rows table.
  await page.getByRole('button', { name: /试运行|Trial run/ }).click();
  await expect(page.getByText('42').first()).toBeVisible({ timeout: 15000 });

  // Validate reports ok.
  await page.getByRole('button', { name: /校验|Validate/ }).click();
  await expect(page.getByText('Orders Model').nth(1)).toBeVisible({ timeout: 15000 });

  await captureModelDetailScreenshots(page, 'model-semantic-related-fields');
  expectClean(t);
});

test('model detail relationships tab lists incident relationships', async ({ page }) => {
  const t = track(page);
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/models/mo-1?tab=relationships', { waitUntil: 'commit' });

  await expect(page.getByRole('heading', { name: 'Relationships' })).toBeVisible({
    timeout: 15000
  });
  await expect(page.getByText('Customers').first()).toBeVisible();
  await expect(page.getByText(/customer_id\s*=\s*id/)).toBeVisible();
  await expect(page.getByRole('link', { name: /open/i }).first()).toHaveAttribute(
    'href',
    /relationship=rel-1/
  );

  await captureModelDetailScreenshots(page, 'model-relationships-tab');
  expectClean(t);
});

test('metric formula: badge, dialog field, PATCH payload', async ({ page }) => {
  const t = track(page);
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/models/mo-1?tab=metrics', { waitUntil: 'commit' });

  // D0-1 kind badges on the rows.
  await expect(page.getByText('Total amount').first()).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('Formula', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Simple', { exact: true }).first()).toBeVisible();

  // Edit dialog pre-fills the stored formula; save PATCHes it back.
  await page.getByRole('button', { name: /edit.*aov/i }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible({ timeout: 10000 });
  const formulaInput = dialog.getByPlaceholder(/sum\(revenue\)/i);
  await expect(formulaInput).toHaveValue('sum(amount) / count(*)');
  await formulaInput.fill('sum(amount) / count(*) * 100');
  await dialog.getByRole('button', { name: /Save changes|保存更改/ }).click();
  await expect
    .poll(
      () =>
        requests.find((r) => r.method === 'PATCH' && r.path === '/api/metrics/me-2')?.body as
          | Record<string, unknown>
          | undefined,
      { timeout: 10000 }
    )
    .toMatchObject({ formula: 'sum(amount) / count(*) * 100' });

  expectClean(t);
});

test('refresh schedule: empty state, create, cadence line', async ({ page }) => {
  const t = track(page);
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/dashboards/d-1', { waitUntil: 'commit' });

  await expect(page.getByText('Board', { exact: true }).first()).toBeVisible({ timeout: 15000 });
  await expect(page.getByText(/未设置定时刷新|No scheduled refresh/).first()).toBeVisible();

  await page.getByRole('button', { name: /设置计划|Set schedule/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible({ timeout: 10000 });
  // Interval presets are 15m/30m/1h/... — pick 1 hour.
  await dialog.locator('select, [role="combobox"]').first().click();
  const hourOpt = page.getByRole('option', { name: /1 h|1 小时/ });
  await expect(hourOpt).toBeVisible({ timeout: 15000 });
  await hourOpt.click({ force: true });
  await dialog.getByRole('button', { name: /保存|Save/ }).click();

  await expect
    .poll(
      () =>
        requests.find(
          (r) => r.method === 'POST' && r.path === '/api/dashboards/d-1/refresh-schedules'
        ),
      {
        timeout: 10000
      }
    )
    .toMatchObject({ body: { intervalSeconds: 3600 } });

  // Header now shows the cadence line with last/next run.
  await expect(page.getByText(/1 h|1 小时/).first()).toBeVisible({ timeout: 15000 });
  await expect(page.getByText(/next|下次/).first()).toBeVisible();

  expectClean(t);
});

test('model ingest: load columns from table pre-fills dimensions', async ({ page }) => {
  const t = track(page);
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/models/new', { waitUntil: 'commit' });

  await expect(page.getByText(/New model|新建模型/).first()).toBeVisible({ timeout: 15000 });
  await page.getByLabel(/Data source|数据源/).click();
  // The connection list re-renders when its query resolves, detaching option
  // nodes mid-click — wait for the option, then force the click.
  const warehouseOpt = page.getByRole('option', { name: 'Warehouse', exact: true });
  await expect(warehouseOpt).toBeVisible({ timeout: 15000 });
  await warehouseOpt.click({ force: true });
  await page.getByLabel(/Base table|基础表/).fill('public.orders');
  await page.getByRole('button', { name: /从表加载列|Load columns/ }).click();

  // Three dimension rows appear from the mocked table details.
  await expect(page.locator('input[value="id"]').first()).toBeVisible({ timeout: 15000 });
  await expect(page.locator('input[value="status"]').first()).toBeVisible();
  await expect(page.locator('input[value="amount"]').first()).toBeVisible();

  expectClean(t);
});
