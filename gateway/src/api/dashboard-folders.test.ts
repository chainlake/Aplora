// Integration tests for the Dashboard Folder API (Batch 1).
// Uses bun:sqlite as a D1 stand-in (same harness as dashboard.test.ts).
//
// Foreign keys: the test stand-in is `bun:sqlite` (D1 has FKs on by default).
// The two CASCADE / SET NULL assertions in this file therefore require
// `PRAGMA foreign_keys = ON` on the in-memory connection, which `beforeEach`
// turns on below. The same PRAGMA is what `org-providers.test.ts` does for
// its own cascade assertion (see that file for the comment explaining the
// D1 vs bun:sqlite gap).
//
// Coverage for the Batch 1 acceptance criteria:
//   - GET list: project members see project folders, only the owner sees
//     their own personal folders; dashboardCount is canView-filtered.
//   - POST create: any project member; personal vs project; parent must
//     exist in the same project; cannot nest under another user's personal.
//   - PATCH update: rename, re-parent; scope changes are rejected with an
//     explicit error; authz differs by scope (owner-only for personal).
//   - DELETE: cascades to child folders (parent FK CASCADE); un-files
//     dashboards (folder_id SET NULL) without deleting the dashboards
//     themselves — the key invariant of this batch.
//   - GET /api/dashboards?folderId=…  : post-canView filter, never bypasses
//     permission.
//   - GET /api/dashboards?view=shared_with_me: flat, excludes self-owned,
//     aggregates org / shared_with_users / shared_with_projects.
//   - POST /api/dashboards with folderId: same-project + personal-owner rules.
//   - PATCH /api/dashboards/:id/move: reuses canMutateDashboard for authz;
//     a shared-only recipient (no mutate right) cannot move.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { handleDashboard } from './dashboard';
import { handleDashboardFolders, parseDashboardFolderUrl } from './dashboard-folders';
import { __resetScopeChangeHooksForTesting } from '../permissions';
import { ensureDashboardHookRegistered } from './dashboard-permission-hook';
import { handleDashboardSharedWith } from './dashboard';
import { upsertResourcePermission } from '../permissions';
import type { Env, Identity } from '../types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

function buildD1(sqlite: Database) {
  function prepare(sql: string) {
    function makeBound(args: unknown[]) {
      return {
        async first<T>(): Promise<T | null> {
          const stmt = sqlite.prepare(sql);
          const row = stmt.get(...(args as never[]));
          return (row ?? null) as T | null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          const stmt = sqlite.prepare(sql);
          const rows = stmt.all(...(args as never[]));
          return { results: rows as T[] };
        },
        async run(): Promise<{ meta: { changes: number } }> {
          const stmt = sqlite.prepare(sql);
          const result = stmt.run(...(args as never[]));
          return { meta: { changes: result.changes } };
        }
      };
    }
    return {
      bind(...args: unknown[]) {
        return makeBound(args);
      },
      first: <T>() => makeBound([]).first<T>(),
      all: <T>() => makeBound([]).all<T>(),
      run: () => makeBound([]).run()
    };
  }
  return {
    async batch(statements: D1PreparedStatement[]): Promise<unknown[]> {
      const results: unknown[] = [];
      for (const stmt of statements as Array<{ run: () => Promise<unknown> }>) {
        results.push(await stmt.run());
      }
      return results;
    },
    prepare
  } as unknown as D1Database;
}

function applyMigrations(sqlite: Database): void {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf-8');
    sqlite.transaction(() => {
      sqlite.exec(sql);
    })();
  }
}

let sqlite: Database;
let env: Env;

beforeEach(() => {
  sqlite = new Database(':memory:');
  applyMigrations(sqlite);
  // Required for the FK CASCADE / SET NULL assertions below. D1 in prod
  // enables this implicitly; bun:sqlite does not.
  sqlite.exec('PRAGMA foreign_keys = ON');
  env = { DB: buildD1(sqlite) } as Env;
  __resetScopeChangeHooksForTesting();
  ensureDashboardHookRegistered();
});

afterEach(() => {
  __resetScopeChangeHooksForTesting();
  sqlite.close();
});

// ---------------------------------------------------------------------------
// Test seeders
// ---------------------------------------------------------------------------

/**
 * Insert a `dashboards` row directly + a matching `resource_permissions` row.
 * We do NOT go through `createDashboard` here because these tests need
 * fine-grained control over `folder_id`, `scope`, `shared_with_*` etc.
 */
async function seedDashboard(opts: {
  orgId: string;
  projectId?: string | null;
  userId: string;
  scope?: 'personal' | 'org';
  sharedWithUsers?: string[];
  folderId?: string | null;
}): Promise<{ dashboardId: string; chartId: string }> {
  const dashboardId = crypto.randomUUID();
  const chartId = crypto.randomUUID();
  const now = new Date().toISOString();
  // Batch 5 (docs §3.1/§7) retired `project` scope -- this default was
  // still the literal string 'project' until this fix, silently masked
  // because canView's exhaustiveness fallback had its own bug (fixed
  // separately in can-view.ts) that happened to return a truthy value for
  // any unrecognized scope, so every dashboard seeded here with no
  // explicit `scope` override was accidentally "visible" via that bug
  // rather than via any real rule. `personal` is the correct default now,
  // matching production (dashboard.ts's create handler).
  const scope = opts.scope ?? 'personal';
  const isPublic = scope === 'org' ? 1 : 0;
  await env.DB.batch([
    env.DB
      .prepare(
        'INSERT INTO dashboards (id, org_id, user_id, title, is_public, folder_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .bind(dashboardId, opts.orgId, opts.userId, `dash ${dashboardId.slice(0, 4)}`, isPublic, opts.folderId ?? null, now, now),
    env.DB
      .prepare('INSERT INTO dashboard_charts (id, dashboard_id, title, chart_spec_json, position, created_at) VALUES (?, ?, ?, ?, 0, ?)')
      .bind(chartId, dashboardId, 'Chart', '{}', now)
  ]);
  await upsertResourcePermission(env, {
    resourceType: 'dashboard',
    resourceId: dashboardId,
    orgId: opts.orgId,
    ownerUserId: opts.userId,
    scope,
    sharedWithUsers: opts.sharedWithUsers ?? []
  });
  return { dashboardId, chartId };
}

function makeIdentity(overrides: Partial<Identity> = {}): Identity {
  return {
    sub: overrides.sub ?? 'u-owner',
    orgId: overrides.orgId ?? 'org-1',
    organizationId: overrides.organizationId ?? 'org-1',
    organizationRole: overrides.organizationRole ?? 'org:member',
    platformRole: overrides.platformRole ?? 'user',
    exp: overrides.exp ?? Math.floor(Date.now() / 1000) + 60
  };
}

function makeJsonRequest(body: unknown, method = 'POST'): Request {
  return new Request('https://gateway/api/test', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

function folderListUrl(): URL {
  return new URL('https://gateway/api/dashboard-folders');
}

function folderItemUrl(folderId: string): URL {
  return new URL(`https://gateway/api/dashboard-folders/${folderId}`);
}

interface FolderResponse {
  id: string;
  name: string;
  scope: 'personal' | 'org';
  parentFolderId: string | null;
  ownerUserId: string;
  dashboardCount: number;
  totalDescendantFolders: number;
  totalAffectedDashboards: number;
  createdAt: string;
  updatedAt: string;
}

async function listFolders(ctx: Identity): Promise<FolderResponse[]> {
  const res = await handleDashboardFolders(env, ctx, new Request('https://gateway/api/test'), folderListUrl());
  expect(res.status).toBe(200);
  const payload = (await res.json()) as { data: FolderResponse[] };
  return payload.data;
}

/**
 * Insert a `dashboard_folders` row directly. Used for fixtures that the API can
 * no longer create — in particular `personal` folders (Batch 3a §1.1 removes
 * the ability to create them via POST, but historical personal rows may still
 * exist in the DB and the read / authz / delete paths must keep handling them
 * correctly). Also convenient for building deep trees without round-tripping
 * the API.
 */
async function seedFolder(opts: {
  orgId: string;
  projectId?: string | null;
  ownerUserId: string;
  name: string;
  scope?: 'personal' | 'org' | 'project';
  parentFolderId?: string | null;
}): Promise<FolderResponse> {
  // Batch 5 (migration 0055): `project_id` is dropped and the CHECK is
  // ('personal','org'). `projectId` in opts and `scope: 'project'` are
  // accepted-but-ignored legacy inputs (the API maps 'project' -> 'org').
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const scope: 'personal' | 'org' = opts.scope === 'personal' ? 'personal' : 'org';
  await env.DB.prepare(
    'INSERT INTO dashboard_folders (id, org_id, owner_user_id, name, scope, parent_folder_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(id, opts.orgId, opts.ownerUserId, opts.name, scope, opts.parentFolderId ?? null, now, now)
    .run();
  return {
    id,
    name: opts.name,
    scope,
    parentFolderId: opts.parentFolderId ?? null,
    ownerUserId: opts.ownerUserId,
    dashboardCount: 0,
    totalDescendantFolders: 0,
    totalAffectedDashboards: 0,
    createdAt: now,
    updatedAt: now
  };
}

async function createFolder(ctx: Identity, body: { name: string; scope?: 'personal' | 'org' | 'project'; parentFolderId?: string | null }): Promise<FolderResponse> {
  const res = await handleDashboardFolders(env, ctx, makeJsonRequest(body), folderListUrl());
  expect(res.status).toBe(201);
  const payload = (await res.json()) as { data: FolderResponse };
  return payload.data;
}

// ---------------------------------------------------------------------------
// URL parser (unit test)
// ---------------------------------------------------------------------------

describe('parseDashboardFolderUrl', () => {
  test('parses the collection URL', () => {
    const parsed = parseDashboardFolderUrl(new URL('https://gateway/api/dashboard-folders'));
    expect(parsed).toEqual({ folderId: null });
  });
  test('parses the item URL', () => {
    const parsed = parseDashboardFolderUrl(new URL('https://gateway/api/dashboard-folders/f-2'));
    expect(parsed).toEqual({ folderId: 'f-2' });
  });
  test('returns null for non-matching URLs', () => {
    expect(parseDashboardFolderUrl(new URL('https://gateway/api/dashboards'))).toBeNull();
    expect(parseDashboardFolderUrl(new URL('https://gateway/api/dashboard-folders/f-1/extra'))).toBeNull();
    // Batch 4: the legacy /api/projects/:id/dashboard-folders proxy is gone.
    expect(parseDashboardFolderUrl(new URL('https://gateway/api/projects/p-1/dashboard-folders'))).toBeNull();
    expect(parseDashboardFolderUrl(new URL('https://gateway/api/projects/p-1/something-else'))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// GET /api/dashboard-folders
// ---------------------------------------------------------------------------

describe('GET /api/dashboard-folders', () => {
  test('returns all project folders and only the caller\'s personal folders', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const other = makeIdentity({ sub: 'u-other' });

    // u-admin creates a project folder and a personal folder.
    await createFolder(admin, { name: 'Team folder', scope: 'project' });
    // Personal folders can no longer be created via the API (Batch 3a §1.1),
    // so we seed a historical personal row directly.
    await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-admin', name: 'Admin personal', scope: 'personal' });
    // u-other creates their own personal folder.
    await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-other', name: 'Other personal', scope: 'personal' });

    const adminList = await listFolders(admin);
    const otherList = await listFolders(other);

    const adminNames = adminList.map((f) => f.name).sort();
    const otherNames = otherList.map((f) => f.name).sort();

    expect(adminNames).toEqual(['Admin personal', 'Team folder']);
    expect(otherNames).toEqual(['Other personal', 'Team folder']);
  });

  test('non-member can still list the project folder tree (project is not a permission boundary)', async () => {
    // docs/chainlake-permission-model.md §2: a project is organizational
    // furniture, not a permission gate. A same-org user with no
    // `project_members` row for p-1 can still list its folder tree; whether
    // they can see any dashboard inside a folder is still governed entirely
    // by canView (covered by the dashboardCount tests below), same as
    // listDashboards/listModels already work.
    const bystander = makeIdentity({ sub: 'u-bystander' });
    const res = await handleDashboardFolders(env, bystander, new Request('https://gateway/api/test'), folderListUrl());
    expect(res.status).toBe(200);
  });

  test('dashboardCount is filtered by canView: a non-shared dashboard is hidden from a non-owner', async () => {
    const admin = makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' });
    const other = makeIdentity({ sub: 'u-other' });
    const folder = await createFolder(admin, { name: 'Team', scope: 'project' });

    // u-admin files an org-scoped dashboard (Batch 5 retired `project`
    // scope -- docs §3.1/§7 -- 'org' is the closest surviving "visible to
    // every project member too" tier) — both u-admin and u-other can see
    // it via canView, regardless of project membership.
    await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin', scope: 'org', folderId: folder.id });
    // u-other files a personal-scope dashboard — u-admin CANNOT see it
    // (personal scope, owner != admin, no shared_with_*). u-other sees it
    // via the owner-only fallback.
    await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-other', scope: 'personal', folderId: folder.id });

    const adminView = (await listFolders(admin)).find((f) => f.id === folder.id)!;
    const otherView = (await listFolders(other)).find((f) => f.id === folder.id)!;
    expect(adminView.dashboardCount).toBe(1);
    expect(otherView.dashboardCount).toBe(2);
  });

  test('dashboardCount excludes a dashboard that the user cannot see (private to a different user)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const other = makeIdentity({ sub: 'u-other' });
    const folder = await createFolder(admin, { name: 'Team', scope: 'project' });

    // Personal-scope dashboard (no shared_with_*); u-other is not in the
    // owner, so canView returns false for them.
    await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin', scope: 'personal', folderId: folder.id });

    const otherView = (await listFolders(other)).find((f) => f.id === folder.id)!;
    expect(otherView.dashboardCount).toBe(0);
  });

  test('reports recursive totalDescendantFolders / totalAffectedDashboards (A → B → C; A and C each hold a dashboard)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    // Seed a 3-level tree directly. The API depth limit would reject C, but the
    // counts must still be computed for whatever exists in the DB — including
    // historical deeper trees.
    const a = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-admin', name: 'A' });
    const b = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-admin', name: 'B', parentFolderId: a.id });
    const c = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-admin', name: 'C', parentFolderId: b.id });
    await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin', folderId: a.id });
    await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin', folderId: c.id });

    const list = await listFolders(admin);
    const aRow = list.find((f) => f.id === a.id)!;
    const bRow = list.find((f) => f.id === b.id)!;
    const cRow = list.find((f) => f.id === c.id)!;

    // A: one direct dashboard, two descendant folders (B, C), both descendant
    // dashboards (the one in C) → 2 affected total. dashboardCount stays the
    // direct-only count (1), which the delete dialog also needs.
    expect(aRow.dashboardCount).toBe(1);
    expect(aRow.totalDescendantFolders).toBe(2);
    expect(aRow.totalAffectedDashboards).toBe(2);

    // B: no direct dashboard, one descendant folder (C), one affected (C's).
    expect(bRow.dashboardCount).toBe(0);
    expect(bRow.totalDescendantFolders).toBe(1);
    expect(bRow.totalAffectedDashboards).toBe(1);

    // C: one direct dashboard, no descendants.
    expect(cRow.dashboardCount).toBe(1);
    expect(cRow.totalDescendantFolders).toBe(0);
    expect(cRow.totalAffectedDashboards).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// POST /api/dashboard-folders
// ---------------------------------------------------------------------------

describe('POST /api/dashboard-folders', () => {
  test('any org member can create an org folder', async () => {
    const other = makeIdentity({ sub: 'u-other' });
    const folder = await createFolder(other, { name: 'Other\'s project folder', scope: 'project' });
    expect(folder.ownerUserId).toBe('u-other');
    expect(folder.scope).toBe('org');
  });

  test('rejects a bogus scope (400)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const res = await handleDashboardFolders(env, admin, makeJsonRequest({ name: 'X', scope: 'team' }), folderListUrl());
    expect(res.status).toBe(400);
  });

  test('accepts scope "org" (stored as "org")', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const res = await handleDashboardFolders(env, admin, makeJsonRequest({ name: 'ViaOrg', scope: 'org' }), folderListUrl());
    expect(res.status).toBe(201);
    const stored = await env.DB.prepare('SELECT scope FROM dashboard_folders WHERE id = ?')
      .bind(((await res.json()) as { data: FolderResponse }).data.id)
      .first<{ scope: string }>();
    expect(stored?.scope).toBe('org');
  });

  test('rejects scope: "personal" with the migration-cleanup message (400)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const res = await handleDashboardFolders(env, admin, makeJsonRequest({ name: 'X', scope: 'personal' }), folderListUrl());
    expect(res.status).toBe(400);
    const payload = (await res.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/personal folders are no longer a folder type/i);
  });

  test('omitting scope defaults to org', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const res = await handleDashboardFolders(env, admin, makeJsonRequest({ name: 'Defaults' }), folderListUrl());
    expect(res.status).toBe(201);
    const payload = (await res.json()) as { data: FolderResponse };
    expect(payload.data.scope).toBe('org');
  });

  test('rejects nesting beyond MAX_FOLDER_DEPTH (root + 2 children allowed, 4th level rejected)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const root = await createFolder(admin, { name: 'Root' });
    const child = await createFolder(admin, { name: 'Child', parentFolderId: root.id });
    expect(child.parentFolderId).toBe(root.id);
    const grandchild = await createFolder(admin, { name: 'Grandchild', parentFolderId: child.id });
    expect(grandchild.parentFolderId).toBe(child.id);

    // The 3rd level (grandchild) succeeded — it is within MAX_FOLDER_DEPTH = 3.

    // A great-grandchild would be depth 4 (> MAX_FOLDER_DEPTH = 3) — must be rejected.
    const res = await handleDashboardFolders(env, admin, makeJsonRequest({ name: 'GreatGrandchild', parentFolderId: grandchild.id }), folderListUrl());
    expect(res.status).toBe(400);
    const payload = (await res.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/limited to 3 levels/i);
  });

  test('rejects empty / missing name (400)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const res1 = await handleDashboardFolders(env, admin, makeJsonRequest({ scope: 'project' }), folderListUrl());
    expect(res1.status).toBe(400);
    const res2 = await handleDashboardFolders(env, admin, makeJsonRequest({ name: '   ', scope: 'project' }), folderListUrl());
    expect(res2.status).toBe(400);
  });

  test('rejects creating a child under another user\'s personal folder (403)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const other = makeIdentity({ sub: 'u-other' });

    // Personal folders are seeded directly (no longer creatable via API).
    const otherPersonal = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-other', name: 'Other personal', scope: 'personal' });

    const res = await handleDashboardFolders(env, admin, makeJsonRequest({ name: 'Sneak', scope: 'project', parentFolderId: otherPersonal.id }), folderListUrl());
    expect(res.status).toBe(403);
  });

  test('allows nesting under a legacy project-tagged folder (org-scoped)', async () => {
    // Workspace flattening: folder scoping is org-wide, so a parent
    // created under a legacy project tag nests normally.
    const admin = makeIdentity({ sub: 'u-admin' });
    const legacyParent = await seedFolder({ orgId: 'org-1', projectId: 'p-legacy', ownerUserId: 'u-admin', name: 'Legacy parent' });
    const res = await handleDashboardFolders(env, admin, makeJsonRequest({ name: 'X', scope: 'project', parentFolderId: legacyParent.id }), folderListUrl());
    expect(res.status).toBe(201);
  });
});

// ---------------------------------------------------------------------------
// PATCH /api/dashboard-folders/:id
// ---------------------------------------------------------------------------

describe('PATCH /api/dashboard-folders/:id', () => {
  test('owner can rename a personal folder', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    // Personal folders are seeded directly (no longer creatable via API).
    const folder = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-admin', name: 'Old', scope: 'personal' });
    const res = await handleDashboardFolders(env, admin, makeJsonRequest({ name: 'New' }, 'PATCH'), folderItemUrl(folder.id));
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { data: FolderResponse };
    expect(payload.data.name).toBe('New');
  });

  test('non-owner cannot rename a personal folder (403)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const other = makeIdentity({ sub: 'u-other' });
    const folder = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-admin', name: 'Admin personal', scope: 'personal' });

    const res = await handleDashboardFolders(env, other, makeJsonRequest({ name: 'Hacked' }, 'PATCH'), folderItemUrl(folder.id));
    expect(res.status).toBe(403);
  });

  test('any org member can rename an org folder', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const other = makeIdentity({ sub: 'u-other' });
    const folder = await createFolder(admin, { name: 'Original', scope: 'project' });

    const res = await handleDashboardFolders(env, other, makeJsonRequest({ name: 'Renamed' }, 'PATCH'), folderItemUrl(folder.id));
    expect(res.status).toBe(200);
  });

  test('rejects scope change with an explicit error message (and does not mutate)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    // Personal folders are seeded directly (no longer creatable via API).
    const folder = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-admin', name: 'X', scope: 'personal' });
    const res = await handleDashboardFolders(env, admin, makeJsonRequest({ scope: 'project' }, 'PATCH'), folderItemUrl(folder.id));
    expect(res.status).toBe(400);
    const payload = (await res.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/scope cannot be changed/i);
    // Verify the DB still shows the original scope.
    const row = await env.DB.prepare('SELECT scope FROM dashboard_folders WHERE id = ?').bind(folder.id).first<{ scope: string }>();
    expect(row?.scope).toBe('personal');
  });

  test('rejects move (re-parent) under another user\'s personal folder (403)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const other = makeIdentity({ sub: 'u-other' });
    const myPersonal = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-admin', name: 'Mine', scope: 'personal' });
    const othersPersonal = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-other', name: 'Theirs', scope: 'personal' });

    const res = await handleDashboardFolders(env, admin, makeJsonRequest({ parentFolderId: othersPersonal.id }, 'PATCH'), folderItemUrl(myPersonal.id));
    expect(res.status).toBe(403);
  });

  test('can re-parent to a project folder (allowed) or to root (parentFolderId=null)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const parent = await createFolder(admin, { name: 'Parent', scope: 'project' });
    const child = await createFolder(admin, { name: 'Child', scope: 'project' });

    // Nest child under parent. Read the response of the PATCH itself — the
    // API does not implement GET on a single folder item, so the only
    // place to observe `parentFolderId` is the PATCH response.
    const nest = await handleDashboardFolders(env, admin, makeJsonRequest({ parentFolderId: parent.id }, 'PATCH'), folderItemUrl(child.id));
    expect(nest.status).toBe(200);
    const nested = (await nest.json()) as { data: FolderResponse };
    expect(nested.data.parentFolderId).toBe(parent.id);

    // Move back to root.
    const unnest = await handleDashboardFolders(env, admin, makeJsonRequest({ parentFolderId: null }, 'PATCH'), folderItemUrl(child.id));
    expect(unnest.status).toBe(200);
    const unnested = (await unnest.json()) as { data: FolderResponse };
    expect(unnested.data.parentFolderId).toBeNull();
  });

  test('rejects re-parenting a folder into one of its own descendants (cycle guard)', async () => {
    // A is root, B is A's child, C is B's child.
    // Setting A's parent to C would form A → C → B → A — reject.
    // The three-level chain is seeded directly because the API now enforces a
    // MAX_FOLDER_DEPTH (Batch 3a §3); the cycle guard itself is orthogonal to
    // that limit.
    const admin = makeIdentity({ sub: 'u-admin' });
    const a = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-admin', name: 'A' });
    const b = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-admin', name: 'B', parentFolderId: a.id });
    const c = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-admin', name: 'C', parentFolderId: b.id });

    // Confirm the chain is what we expect before the move attempt.
    expect(b.parentFolderId).toBe(a.id);
    expect(c.parentFolderId).toBe(b.id);

    const res = await handleDashboardFolders(env, admin, makeJsonRequest({ parentFolderId: c.id }, 'PATCH'), folderItemUrl(a.id));
    expect(res.status).toBe(400);
    const payload = (await res.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/cannot move a folder into its own descendant/i);

    // Verify the DB still shows the original parent (null) for A.
    const aRow = await env.DB.prepare('SELECT parent_folder_id AS parentFolderId FROM dashboard_folders WHERE id = ?').bind(a.id).first<{ parentFolderId: string | null }>();
    expect(aRow?.parentFolderId).toBeNull();
  });

  test('rejects a 2-step cycle (A → B, try to make A a child of B)', async () => {
    // Smaller cycle case: A is root, B is A's child; setting A's parent to
    // B would form A → B → A.
    const admin = makeIdentity({ sub: 'u-admin' });
    const a = await createFolder(admin, { name: 'A', scope: 'project' });
    const b = await createFolder(admin, { name: 'B', scope: 'project', parentFolderId: a.id });

    const res = await handleDashboardFolders(env, admin, makeJsonRequest({ parentFolderId: b.id }, 'PATCH'), folderItemUrl(a.id));
    expect(res.status).toBe(400);
  });

  test('allows re-parenting a folder under a sibling subtree (no cycle)', async () => {
    // Two parallel subtrees: A → B and D → E. Moving B under D should be
    // fine — D is not an ancestor of B.
    const admin = makeIdentity({ sub: 'u-admin' });
    const a = await createFolder(admin, { name: 'A', scope: 'project' });
    const b = await createFolder(admin, { name: 'B', scope: 'project', parentFolderId: a.id });
    const d = await createFolder(admin, { name: 'D', scope: 'project' });
    const e = await createFolder(admin, { name: 'E', scope: 'project', parentFolderId: d.id });

    const res = await handleDashboardFolders(env, admin, makeJsonRequest({ parentFolderId: d.id }, 'PATCH'), folderItemUrl(b.id));
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { data: FolderResponse };
    expect(payload.data.parentFolderId).toBe(d.id);

    // Sanity check: B's old sibling subtree is untouched.
    const eRow = await env.DB.prepare('SELECT parent_folder_id AS parentFolderId FROM dashboard_folders WHERE id = ?').bind(e.id).first<{ parentFolderId: string | null }>();
    expect(eRow?.parentFolderId).toBe(d.id);
  });

  test('rejects moving a folder with children under another root (would exceed MAX_FOLDER_DEPTH)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    // parentFolder is an empty root. movingFolder is a root that holds a
    // 2-level subtree (child → grandchild).
    const parentFolder = await createFolder(admin, { name: 'NewRoot' });
    const movingFolder = await createFolder(admin, { name: 'Moving' });
    const movingChild = await createFolder(admin, { name: 'MovingChild', parentFolderId: movingFolder.id });
    await createFolder(admin, { name: 'MovingGrandchild', parentFolderId: movingChild.id });

    // Moving `movingFolder` (a 2-level subtree) under `parentFolder` would put
    // its grandchild at depth 4 (> MAX_FOLDER_DEPTH = 3). Reject.
    const res = await handleDashboardFolders(env, admin, makeJsonRequest({ parentFolderId: parentFolder.id }, 'PATCH'), folderItemUrl(movingFolder.id));
    expect(res.status).toBe(400);
    const payload = (await res.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/limited to 3 levels/i);
  });

  test('allows re-parenting back to root regardless of MAX_FOLDER_DEPTH', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    // Build a 2-level tree (root → child) via seed, then move `child` back to
    // root via the API. Moving to root can never exceed the depth limit.
    const root = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-admin', name: 'Root' });
    const child = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-admin', name: 'Child', parentFolderId: root.id });

    const res = await handleDashboardFolders(env, admin, makeJsonRequest({ parentFolderId: null }, 'PATCH'), folderItemUrl(child.id));
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { data: FolderResponse };
    expect(payload.data.parentFolderId).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/dashboard-folders/:id — cascade invariant
// ---------------------------------------------------------------------------

describe('DELETE /api/dashboard-folders/:id', () => {
  test('cascades to child folders and un-files dashboards (does not delete them)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });

    // Build: parent project folder > child project folder > 1 dashboard.
    const parent = await createFolder(admin, { name: 'Parent', scope: 'project' });
    const child = await createFolder(admin, { name: 'Child', scope: 'project', parentFolderId: parent.id });
    const { dashboardId } = await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin', folderId: child.id });

    // Sanity check pre-delete.
    const childBefore = await env.DB.prepare('SELECT id FROM dashboard_folders WHERE id = ?').bind(child.id).first<{ id: string }>();
    const dashBefore = await env.DB.prepare('SELECT id, folder_id AS folderId FROM dashboards WHERE id = ?').bind(dashboardId).first<{ id: string; folderId: string | null }>();
    expect(childBefore).not.toBeNull();
    expect(dashBefore?.folderId).toBe(child.id);

    // Delete the parent.
    const res = await handleDashboardFolders(env, admin, new Request('https://gateway/api/test', { method: 'DELETE' }), folderItemUrl(parent.id));
    expect(res.status).toBe(200);

    // The child folder should be gone (parent FK CASCADE).
    const childAfter = await env.DB.prepare('SELECT id FROM dashboard_folders WHERE id = ?').bind(child.id).first<{ id: string }>();
    expect(childAfter).toBeNull();

    // The dashboard should still exist; folder_id should be NULL (SET NULL).
    const dashAfter = await env.DB.prepare('SELECT id, folder_id AS folderId FROM dashboards WHERE id = ?').bind(dashboardId).first<{ id: string; folderId: string | null }>();
    expect(dashAfter).not.toBeNull();
    expect(dashAfter?.folderId).toBeNull();
  });

  test('non-owner cannot delete a personal folder (403)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const other = makeIdentity({ sub: 'u-other' });

    const adminPersonal = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-admin', name: 'Admin personal', scope: 'personal' });
    const res = await handleDashboardFolders(env, other, new Request('https://gateway/api/test', { method: 'DELETE' }), folderItemUrl(adminPersonal.id));
    expect(res.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// Org-level routes: full CRUD via /api/dashboard-folders (workspace
// flattening, Batch 1). The legacy /api/projects/:id proxy path is covered
// by the describes above.
// ---------------------------------------------------------------------------

describe('org-level /api/dashboard-folders', () => {
  test('creates an org folder (scope "org") and lists it', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const folder = await createFolder(admin, { name: 'Org team', scope: 'org' });
    expect(folder.scope).toBe('org');

    const list = await listFolders(admin);
    expect(list.map((f) => f.id)).toContain(folder.id);
  });

  test('legacy project rows are visible on the org-level list (Batch 5 merges them)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    await seedFolder({ orgId: 'org-1', projectId: 'p-legacy', ownerUserId: 'u-admin', name: 'Legacy' });
    const list = await listFolders(admin);
    expect(list.map((f) => f.name)).toContain('Legacy');
  });

  test('patch + delete via the org-level item URL', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const folder = await createFolder(admin, { name: 'Rename me' });

    const patched = await handleDashboardFolders(env, admin, makeJsonRequest({ name: 'Renamed' }, 'PATCH'), folderItemUrl(folder.id));
    expect(patched.status).toBe(200);
    const payload = (await patched.json()) as { data: FolderResponse };
    expect(payload.data.name).toBe('Renamed');

    const deleted = await handleDashboardFolders(env, admin, new Request('https://gateway/api/test', { method: 'DELETE' }), folderItemUrl(folder.id));
    expect(deleted.status).toBe(200);
    expect(await listFolders(admin)).toEqual([]);
  });

  test('unknown folder id 404s', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const res = await handleDashboardFolders(env, admin, makeJsonRequest({ name: 'X' }, 'PATCH'), folderItemUrl('no-such-folder'));
    expect(res.status).toBe(404);
  });

  test('org-level nesting ignores legacy project boundaries', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const legacyParent = await seedFolder({ orgId: 'org-1', projectId: 'p-legacy', ownerUserId: 'u-admin', name: 'Legacy parent' });
    const child = await createFolder(admin, { name: 'Child', parentFolderId: legacyParent.id });
    expect(child.parentFolderId).toBe(legacyParent.id);
  });
});

// ---------------------------------------------------------------------------
// GET /api/dashboards?folderId=… — post-canView filter
// ---------------------------------------------------------------------------

describe('GET /api/dashboards?folderId=…', () => {
  test('returns only dashboards filed in the requested folder', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const folder = await createFolder(admin, { name: 'Team', scope: 'project' });
    const inFolder = await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin', folderId: folder.id });
    await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin' }); // unfiled

    const res = await handleDashboard(env, admin, new Request('https://gateway/api/test'), new URL(`https://gateway/api/dashboards?folderId=${folder.id}`));
    const payload = (await res.json()) as { data: Array<{ id: string; folderId: string | null }> };
    expect(payload.data.map((d) => d.id)).toEqual([inFolder.dashboardId]);
  });

  test('folderId=unfiled returns dashboards with NULL folder_id', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const folder = await createFolder(admin, { name: 'Team', scope: 'project' });
    const unfiled = await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin' });
    await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin', folderId: folder.id });

    const res = await handleDashboard(env, admin, new Request('https://gateway/api/test'), new URL('https://gateway/api/dashboards?folderId=unfiled'));
    const payload = (await res.json()) as { data: Array<{ id: string }> };
    expect(payload.data.map((d) => d.id)).toEqual([unfiled.dashboardId]);
  });

  test('folderId filter is applied AFTER canView — folder membership cannot widen visibility', async () => {
    // The folder is project-scoped, but the dashboard inside is personal to
    // a different user (no shared_with_*, owner != other). A non-owner
    // project member should see the folder in the list endpoint (folder
    // metadata is transparent) but should NOT see the dashboard inside it
    // when requesting `?folderId=<folder.id>`.
    const admin = makeIdentity({ sub: 'u-admin' });
    const other = makeIdentity({ sub: 'u-other' });
    const folder = await createFolder(admin, { name: 'Team', scope: 'project' });
    await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin', scope: 'personal', folderId: folder.id });

    const res = await handleDashboard(env, other, new Request('https://gateway/api/test'), new URL(`https://gateway/api/dashboards?folderId=${folder.id}`));
    const payload = (await res.json()) as { data: Array<{ id: string }> };
    expect(payload.data).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// GET /api/dashboards?view=shared_with_me
// ---------------------------------------------------------------------------

describe('GET /api/dashboards?view=shared_with_me', () => {
  test('excludes the caller\'s own dashboards', async () => {
    const other = makeIdentity({ sub: 'u-other' });
    await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-other' }); // own
    await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin', sharedWithUsers: ['u-other'] }); // shared with u-other

    const res = await handleDashboard(env, other, new Request('https://gateway/api/test'), new URL('https://gateway/api/dashboards?view=shared_with_me'));
    const payload = (await res.json()) as { data: Array<{ id: string; ownerUserId?: string }> };
    expect(payload.data.length).toBe(1);
  });

  test('aggregates org / shared_with_users, flat (no folder structure)', async () => {
    const other = makeIdentity({ sub: 'u-other' });
    // Org-scoped — anyone in the org sees it; "shared with me" applies.
    const orgDash = await seedDashboard({ orgId: 'org-1', projectId: null, userId: 'u-admin', scope: 'org' });
    // shared_with_users point-to-point.
    const direct = await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin', sharedWithUsers: ['u-other'] });
    // Personal, NOT shared — must NOT appear.
    await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin' });
    // shared_with_projects is no longer consulted at all -- Batch 5 retired
    // `project` scope entirely (docs §3.1/§7), and that was the only scope
    // this mechanism ever mattered for (an 'org'-scope resource is already
    // visible to everyone; 'personal' only ever checked shared_with_users).
    // A resource with a non-empty shared_with_projects array can no longer
    // exist going forward, so there's no equivalent case left to cover here.

    const res = await handleDashboard(env, other, new Request('https://gateway/api/test'), new URL('https://gateway/api/dashboards?view=shared_with_me'));
    const payload = (await res.json()) as { data: Array<{ id: string }> };
    const ids = payload.data.map((d) => d.id).sort();
    expect(ids).toEqual([orgDash.dashboardId, direct.dashboardId].sort());
  });

  test('ignores folder_id (no folder structure leak)', async () => {
    const other = makeIdentity({ sub: 'u-other' });
    const admin = makeIdentity({ sub: 'u-admin' });
    // Owner files a dashboard inside a personal folder. "Shared with me"
    // must still surface it (with a flat list) — the folder tree must not
    // leak to the recipient.
    const adminPersonal = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-admin', name: 'Admin personal', scope: 'personal' });
    const shared = await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin', folderId: adminPersonal.id, sharedWithUsers: ['u-other'] });

    const res = await handleDashboard(env, other, new Request('https://gateway/api/test'), new URL('https://gateway/api/dashboards?view=shared_with_me'));
    const payload = (await res.json()) as { data: Array<{ id: string }> };
    expect(payload.data.map((d) => d.id)).toEqual([shared.dashboardId]);
  });
});

// ---------------------------------------------------------------------------
// GET /api/dashboards?view=my_drafts  (Batch 3a §1.3)
// ---------------------------------------------------------------------------

describe('GET /api/dashboards?view=my_drafts', () => {
  test('returns only the caller\'s own personal-scope dashboards (flat, cross-folder)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const other = makeIdentity({ sub: 'u-other' });

    // admin's personal draft, filed under a project folder.
    const folder = await createFolder(admin, { name: 'Team' });
    const mineInFolder = await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin', scope: 'personal', folderId: folder.id });
    // admin's personal draft, un-filed.
    const mineUnfiled = await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin', scope: 'personal' });
    // admin's ORG-scoped dashboard — must NOT appear in my_drafts. (Batch 5
    // retired `project` scope -- docs §3.1/§7 -- 'org' is the closest
    // surviving "not personal" tier for this exclusion check.)
    await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin', scope: 'org' });
    // other's personal draft — must NOT appear (not owned by admin).
    await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-other', scope: 'personal' });

    const res = await handleDashboard(env, admin, new Request('https://gateway/api/test'), new URL('https://gateway/api/dashboards?view=my_drafts'));
    const payload = (await res.json()) as { data: Array<{ id: string }> };
    const ids = payload.data.map((d) => d.id).sort();
    expect(ids).toEqual([mineInFolder.dashboardId, mineUnfiled.dashboardId].sort());
  });

  test('view wins over folderId (folder_id is ignored)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const folder = await createFolder(admin, { name: 'Team' });
    const mineUnfiled = await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin', scope: 'personal' });

    // Even though we request a specific folder, my_drafts must ignore folderId.
    const res = await handleDashboard(env, admin, new Request('https://gateway/api/test'), new URL(`https://gateway/api/dashboards?view=my_drafts&folderId=${folder.id}`));
    const payload = (await res.json()) as { data: Array<{ id: string }> };
    expect(payload.data.map((d) => d.id)).toEqual([mineUnfiled.dashboardId]);
  });
});

// ---------------------------------------------------------------------------
// POST /api/dashboards with folderId
// ---------------------------------------------------------------------------

describe('POST /api/dashboards with folderId', () => {
  function createBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      title: 'New',
      chart: { chartType: 'bar' },
      projectId: 'p-1',
      ...overrides
    };
  }

  test('files the new dashboard into the given folder', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const folder = await createFolder(admin, { name: 'Team', scope: 'project' });
    const res = await handleDashboard(env, admin, makeJsonRequest(createBody({ folderId: folder.id })), new URL('https://gateway/api/dashboards'));
    expect(res.status).toBe(201);
    const payload = (await res.json()) as { data: { id: string; folderId: string | null } };
    expect(payload.data.folderId).toBe(folder.id);
  });

  test('allows a folder from a different legacy project (org-scoped filing)', async () => {
    // Workspace flattening: folders are org-scoped, so a folder created
    // under legacy project p-2 accepts dashboards from anywhere in the org.
    const admin = makeIdentity({ sub: 'u-admin' });
    const p2Folder = await createFolder(admin, { name: 'P2 folder', scope: 'project' });
    const res = await handleDashboard(env, admin, makeJsonRequest(createBody({ folderId: p2Folder.id })), new URL('https://gateway/api/dashboards'));
    expect(res.status).toBe(201);
  });

  test('rejects another user\'s personal folder (403)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const other = makeIdentity({ sub: 'u-other' });
    const othersPersonal = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-other', name: 'Other personal', scope: 'personal' });

    const res = await handleDashboard(env, admin, makeJsonRequest(createBody({ folderId: othersPersonal.id })), new URL('https://gateway/api/dashboards'));
    expect(res.status).toBe(403);
  });

  test('folderId without a projectId validates the folder org-wide', async () => {
    // Workspace flattening: no project context needed. An unknown folder
    // still 404s via resolveFolderForDashboard.
    const admin = makeIdentity({ sub: 'u-admin' });
    const missing = await handleDashboard(env, admin, makeJsonRequest({ title: 'X', chart: { chartType: 'bar' }, folderId: 'no-such-folder' }), new URL('https://gateway/api/dashboards'));
    expect(missing.status).toBe(404);
    const folder = await createFolder(admin, { name: 'Team' });
    const ok = await handleDashboard(env, admin, makeJsonRequest({ title: 'Y', chart: { chartType: 'bar' }, folderId: folder.id }), new URL('https://gateway/api/dashboards'));
    expect(ok.status).toBe(201);
  });
});

// ---------------------------------------------------------------------------
// PATCH /api/dashboards/:id/move
// ---------------------------------------------------------------------------

describe('PATCH /api/dashboards/:id/move', () => {
  function moveUrl(dashboardId: string): URL {
    return new URL(`https://gateway/api/dashboards/${dashboardId}/move`);
  }

  test('owner can move a dashboard into a project folder', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const folder = await createFolder(admin, { name: 'Team', scope: 'project' });
    const { dashboardId } = await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin' });

    const res = await handleDashboard(env, admin, makeJsonRequest({ folderId: folder.id }, 'PATCH'), moveUrl(dashboardId));
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { data: { id: string; folderId: string | null } };
    expect(payload.data.folderId).toBe(folder.id);
  });

  test('owner can un-file a dashboard (folderId=null)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const folder = await createFolder(admin, { name: 'Team', scope: 'project' });
    const { dashboardId } = await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin', folderId: folder.id });

    const res = await handleDashboard(env, admin, makeJsonRequest({ folderId: null }, 'PATCH'), moveUrl(dashboardId));
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { data: { folderId: string | null } };
    expect(payload.data.folderId).toBeNull();
  });

  test('a non-mutator (shared_with_users only, not an org editor) cannot move (403)', async () => {
    // Uses a fresh actor with no `project_members` row for p-1 at all --
    // `u-other` (seeded as a project member in this describe's beforeEach)
    // would no longer prove this under §3.4 (any project member can now
    // mutate a project-scoped resource). The point of this test is
    // specifically that *sharing* (shared_with_users) grants canView but
    // never canMutate on its own -- that invariant is unrelated to and
    // unaffected by the project-membership simplification, so it still
    // needs its own actor who is neither a member nor an admin.
    const admin = makeIdentity({ sub: 'u-admin' });
    const bystander = makeIdentity({ sub: 'u-bystander' });
    const folder = await createFolder(admin, { name: 'Team', scope: 'project' });
    const { dashboardId } = await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin', sharedWithUsers: ['u-bystander'] });

    const res = await handleDashboard(env, bystander, makeJsonRequest({ folderId: folder.id }, 'PATCH'), moveUrl(dashboardId));
    expect(res.status).toBe(403);
  });

  test('allows a cross-project folder target (org-scoped move)', async () => {
    // Workspace flattening: move is org-scoped, so legacy project
    // boundaries no longer block filing.
    const admin = makeIdentity({ sub: 'u-admin' });
    const p2Folder = await createFolder(admin, { name: 'P2 folder', scope: 'project' });
    const { dashboardId } = await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin' });

    const res = await handleDashboard(env, admin, makeJsonRequest({ folderId: p2Folder.id }, 'PATCH'), moveUrl(dashboardId));
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { data: { folderId: string | null } };
    expect(payload.data.folderId).toBe(p2Folder.id);
  });

  test('rejects another user\'s personal folder (403)', async () => {
    const admin = makeIdentity({ sub: 'u-admin' });
    const other = makeIdentity({ sub: 'u-other' });
    const othersPersonal = await seedFolder({ orgId: 'org-1', projectId: 'p-1', ownerUserId: 'u-other', name: 'Other personal', scope: 'personal' });
    const { dashboardId } = await seedDashboard({ orgId: 'org-1', projectId: 'p-1', userId: 'u-admin' });

    const res = await handleDashboard(env, admin, makeJsonRequest({ folderId: othersPersonal.id }, 'PATCH'), moveUrl(dashboardId));
    expect(res.status).toBe(403);
  });
});
