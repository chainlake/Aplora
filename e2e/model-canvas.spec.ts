import { expect, test, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

const MODELS = [
  {
    id: 'm-orders',
    orgId: 'e2e-org',
    dataConnectionId: 'dc-1',
    name: 'orders',
    baseTable: 'public.orders',
    baseTableKind: 'table',
    primaryKey: 'id',
    timeColumn: null,
    dimensions: [
      { name: 'id', column: 'id', type: 'Int64' },
      { name: 'customer_id', column: 'customer_id', type: 'Int64' },
      { name: 'amount', column: 'amount', type: 'Decimal' }
    ],
    source: 'manual',
    canMutate: true,
    createdBy: 'u-e2e',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    scope: 'org',
    sharedWithUsers: []
  },
  {
    id: 'm-customers',
    orgId: 'e2e-org',
    dataConnectionId: 'dc-1',
    name: 'customers',
    baseTable: 'public.customers',
    baseTableKind: 'table',
    primaryKey: 'id',
    timeColumn: null,
    dimensions: [
      { name: 'id', column: 'id', type: 'Int64' },
      { name: 'region', column: 'region', type: 'String' }
    ],
    source: 'ai_agent',
    canMutate: true,
    createdBy: 'u-e2e',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    scope: 'org',
    sharedWithUsers: []
  }
];

const METRICS = [
  {
    id: 'met-1',
    orgId: 'e2e-org',
    modelId: 'm-orders',
    name: 'revenue',
    aggregation: 'sum',
    expression: 'amount',
    formula: null,
    source: 'manual',
    createdBy: 'u-e2e',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z'
  }
];

const RELATIONSHIPS = [
  {
    id: 'rel-1',
    orgId: 'e2e-org',
    sourceModelId: 'm-orders',
    sourceModelName: 'orders',
    targetModelId: 'm-customers',
    targetModelName: 'customers',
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
  }
];

async function mockGateway(
  page: Page,
  onRelationshipCreate?: (body: Record<string, unknown>) => void
) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const ok = (data: unknown) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: { success: true, data }
        });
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
      if (path === '/api/models') return ok(MODELS);
      if (path === '/api/metrics') return ok(METRICS);
      if (path === '/api/relationships' && route.request().method() === 'POST') {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        onRelationshipCreate?.(body);
        return ok({ ...RELATIONSHIPS[0], ...body, id: 'rel-new' });
      }
      if (path === '/api/relationships') return ok(RELATIONSHIPS);
      if (path === '/api/data-connections') return ok([]);
      return ok([]);
    }
  );
}

async function captureScreenshots(page: Page, width: number): Promise<void> {
  if (process.env.MODEL_CANVAS_SCREENSHOTS !== '1') return;
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(350);
    await page.screenshot({
      path: `docs/design/reference/model-view-screenshots/impl-model-canvas-${width}-${scheme}.png`,
      fullPage: true
    });
  }
}

test('model canvas renders tables and opens the relationship dialog', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/models/canvas', { waitUntil: 'commit' });

  await expect(page.getByText('orders').first()).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('customers').first()).toBeVisible();

  const width = page.viewportSize()?.width ?? 1280;
  if (width < 768) {
    // Confirmed mobile decision: read-only list, no React Flow canvas.
    await expect(page.getByText('Relationships').first()).toBeVisible();
    await expect(page.locator('.react-flow')).toHaveCount(0);
    await captureScreenshots(page, width);
    expect(errors).toEqual([]);
    return;
  }

  await expect(page.getByRole('button', { name: /new relationship/i })).toBeVisible();
  await page.getByRole('button', { name: /new relationship/i }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByText('Define how two models are related.')).toBeVisible();
  await page.getByRole('button', { name: /cancel/i }).click();
  await captureScreenshots(page, width);
  expect(errors).toEqual([]);
});

test('relationship dialog saves composite column pairs', async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 1280) < 768, 'Model canvas is read-only below 768px.');
  const created: Array<Record<string, unknown>> = [];
  await stubZitadelAuth(page);
  await mockGateway(page, (body) => created.push(body));
  await page.goto('/w/e2e-org/models/canvas', { waitUntil: 'commit' });

  await expect(page.getByText('orders').first()).toBeVisible({ timeout: 15000 });
  await page.getByRole('button', { name: /new relationship/i }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();

  await dialog.getByRole('combobox', { name: /from model/i }).click();
  await page.getByRole('option', { name: 'orders' }).click({ force: true });
  await dialog.getByRole('combobox', { name: /to model/i }).click();
  await page.getByRole('option', { name: 'customers' }).click({ force: true });

  await dialog.getByRole('combobox', { name: /from column, pair 1/i }).click();
  await page.getByRole('option', { name: 'customer_id' }).click({ force: true });
  await dialog.getByRole('combobox', { name: /to column, pair 1/i }).click();
  await page.getByRole('option', { name: 'id' }).click({ force: true });

  await dialog.getByRole('button', { name: /add column pair/i }).click();
  await dialog.getByRole('combobox', { name: /from column, pair 2/i }).click();
  await page.getByRole('option', { name: 'amount' }).click({ force: true });
  await dialog.getByRole('combobox', { name: /to column, pair 2/i }).click();
  await page.getByRole('option', { name: 'region' }).click({ force: true });

  if (process.env.MODEL_CANVAS_SCREENSHOTS === '1') {
    const width = page.viewportSize()?.width ?? 1280;
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(350);
      await page.screenshot({
        path: `docs/design/reference/model-view-screenshots/impl-relationship-composite-${width}-${scheme}.png`
      });
    }
  }

  await dialog.getByRole('button', { name: /create relationship/i }).click();
  await expect.poll(() => created.length).toBe(1);
  expect(created[0].sourceColumns).toEqual(['customer_id', 'amount']);
  expect(created[0].targetColumns).toEqual(['id', 'region']);
});
