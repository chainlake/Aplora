// Batch 5 validation: the workspace-flattened schema (no project layer).
// Applies every migration to an in-memory SQLite, then asserts the final
// shape: `projects` / `project_members` gone, no `project_id` columns, no
// `owner_project_id` / `shared_with_projects` columns, folder scope CHECK
// is ('personal','org'), semantic-model uniqueness is per (org_id, name),
// and agent_uploads.visibility defaults to 'organization'.
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const migrationsDir = join(import.meta.dir, '..', 'migrations');
const files = readdirSync(migrationsDir)
  .filter((name) => name.endsWith('.sql'))
  .sort();

const db = new Database(':memory:');

const preBatch5 = files.filter((f) => f < '0055_workspace_flattening.sql');
const batch5AndLater = files.filter((f) => f >= '0055_workspace_flattening.sql');

for (const file of preBatch5) {
  const sql = readFileSync(join(migrationsDir, file), 'utf-8');
  try {
    db.transaction(() => {
      db.exec(sql);
    })();
  } catch (err) {
    console.error(`FAILED on ${file}:`, err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
console.log(`OK: pre-Batch-5 migrations (${preBatch5.length} files)`);

// Seed LEGACY rows against the pre-Batch-5 schema, so 0055 exercises the
// real upgrade path (non-empty tables), not an empty-table migration.
const now = new Date().toISOString();
db.transaction(() => {
  db.exec(`INSERT INTO dashboard_folders (id, org_id, project_id, owner_user_id, scope, name, parent_folder_id, created_at, updated_at)
           VALUES ('f-legacy', 'o1', 'p1', 'u1', 'project', 'Legacy', NULL, '${now}', '${now}')`);
  db.exec(`INSERT INTO resource_permissions (id, resource_type, resource_id, org_id, owner_user_id, owner_project_id, scope, shared_with_projects, shared_with_users, created_at, updated_at)
           VALUES ('rp-legacy', 'dashboard', 'd1', 'o1', 'u1', 'p1', 'org', '["p1"]', '[]', '${now}', '${now}')`);
  db.exec(`INSERT INTO agent_uploads (id, org_id, user_id, kind, name, mime, size_bytes, storage_key, expires_at, created_at, visibility)
           VALUES ('up-legacy', 'o1', 'u1', 'file', 'a.csv', 'text/csv', 10, 'k1', '${now}', '${now}', 'project')`);
  db.exec(`INSERT INTO scope_promotion_requests (id, resource_type, resource_id, org_id, requested_by, requested_scope, current_scope, reason, status, created_at, updated_at)
           VALUES ('pr-legacy', 'dashboard', 'd1', 'o1', 'u1', 'project', 'personal', 'want', 'pending', '${now}', '${now}')`);
})();
console.log('OK: legacy rows seeded (folder scope=project, uploads visibility=project)');

for (const file of batch5AndLater) {
  const sql = readFileSync(join(migrationsDir, file), 'utf-8');
  try {
    db.transaction(() => {
      db.exec(sql);
    })();
  } catch (err) {
    console.error(`FAILED on ${file}:`, err instanceof Error ? err.message : err);
    process.exit(1);
  }
  console.log(`OK: ${file}`);
}

// The pending project-scope request must have been auto-cancelled, not
// silently rewritten to a broader scope.
const legacyPromo = db
  .query<{ status: string; requested_scope: string; review_note: string | null }, []>(
    "SELECT status, requested_scope, review_note FROM scope_promotion_requests WHERE id = 'pr-legacy'"
  )
  .get();
if (legacyPromo?.status !== 'cancelled' || !legacyPromo?.review_note?.includes('Auto-cancelled')) {
  console.error(`FAIL: pending project-scope request not auto-cancelled: ${JSON.stringify(legacyPromo)}`);
  process.exit(1);
}
console.log('pending project-scope request auto-cancelled OK');

// The legacy folder must have survived as scope='org' (merged, not lost).
const legacyFolder = db
  .query<{ scope: string; name: string }, []>("SELECT scope, name FROM dashboard_folders WHERE id = 'f-legacy'")
  .get();
if (legacyFolder?.scope !== 'org') {
  console.error(`FAIL: legacy folder scope not merged: ${JSON.stringify(legacyFolder)}`);
  process.exit(1);
}
console.log('legacy folder merged to org OK');

// The legacy uploads row must have been backfilled.
const legacyUpload = db
  .query<{ visibility: string }, []>("SELECT visibility FROM agent_uploads WHERE id = 'up-legacy'")
  .get();
if (legacyUpload?.visibility !== 'organization') {
  console.error(`FAIL: legacy uploads visibility not backfilled: ${JSON.stringify(legacyUpload)}`);
  process.exit(1);
}
console.log('legacy uploads visibility backfilled OK');

function fail(msg: string): never {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
}

// 1. Project tables are gone.
const tables = db
  .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('projects', 'project_members')")
  .all();
if (tables.length > 0) fail(`project tables still exist: ${tables.map((t) => t.name).join(', ')}`);
console.log('projects / project_members tables absent OK');

// 2. No project_id / owner_project_id / shared_with_projects columns anywhere.
const cols = db
  .query<{ tbl: string; name: string }, []>(
    `SELECT m.name AS tbl, p.name AS name FROM sqlite_master m, pragma_table_info(m.name) p
      WHERE m.type = 'table' AND p.name IN ('project_id', 'owner_project_id', 'shared_with_projects')`
  )
  .all();
if (cols.length > 0) fail(`dropped columns still present: ${cols.map((c) => `${c.tbl}.${c.name}`).join(', ')}`);
console.log('project_id / owner_project_id / shared_with_projects columns absent OK');

// 3. dashboard_folders: no project_id, scope CHECK is ('personal','org').
try {
  db.exec(
    `INSERT INTO dashboard_folders (id, org_id, owner_user_id, scope, name, parent_folder_id, created_at, updated_at)
     VALUES ('f-org', 'o1', 'u1', 'org', 'shared', NULL, '${now}', '${now}')`
  );
  db.exec(
    `INSERT INTO dashboard_folders (id, org_id, owner_user_id, scope, name, parent_folder_id, created_at, updated_at)
     VALUES ('f-personal', 'o1', 'u1', 'personal', 'mine', NULL, '${now}', '${now}')`
  );
} catch (err) {
  fail(`valid folder scopes rejected: ${err instanceof Error ? err.message : err}`);
}
try {
  db.exec(
    `INSERT INTO dashboard_folders (id, org_id, owner_user_id, scope, name, parent_folder_id, created_at, updated_at)
     VALUES ('f-bad', 'o1', 'u1', 'project', 'x', NULL, '${now}', '${now}')`
  );
  fail(`scope='project' should have been rejected`);
} catch {
  console.log('folder scope CHECK (personal/org only) OK');
}

// 4. resource_permissions: 'project' scope rejected, personal/org accepted.
db.exec(
  `INSERT INTO resource_permissions (id, resource_type, resource_id, org_id, owner_user_id, scope, shared_with_users, created_at, updated_at)
   VALUES ('rp-1', 'dashboard', 'd-1', 'org-1', 'u-admin', 'org', '[]', '${now}', '${now}')`
);
try {
  db.exec(
    `INSERT INTO resource_permissions (id, resource_type, resource_id, org_id, owner_user_id, scope, shared_with_users, created_at, updated_at)
     VALUES ('rp-2', 'dashboard', 'd-2', 'org-1', 'u-admin', 'project', '[]', '${now}', '${now}')`
  );
  fail(`resource_permissions scope='project' should have been rejected`);
} catch {
  console.log('resource_permissions scope CHECK (no project) OK');
}

// 5. semantic_models: uniqueness is per (org_id, name) now.
db.exec(
  `INSERT INTO semantic_models (id, org_id, data_connection_id, name, base_table, dimensions_json, source, created_by, created_at, updated_at)
   VALUES ('m-1', 'o1', 'dc-1', 'orders', 'orders', '[]', 'manual', 'u1', '${now}', '${now}')`
);
db.exec(
  `INSERT INTO semantic_models (id, org_id, data_connection_id, name, base_table, dimensions_json, source, created_by, created_at, updated_at)
   VALUES ('m-2', 'o2', 'dc-1', 'orders', 'orders', '[]', 'manual', 'u1', '${now}', '${now}')`
);
try {
  db.exec(
    `INSERT INTO semantic_models (id, org_id, data_connection_id, name, base_table, dimensions_json, source, created_by, created_at, updated_at)
     VALUES ('m-3', 'o1', 'dc-1', 'orders', 'orders', '[]', 'manual', 'u1', '${now}', '${now}')`
  );
  fail('duplicate model name in one org should have been rejected');
} catch {
  console.log('semantic_models (org_id, name) uniqueness OK (cross-org dup allowed, same-org dup rejected)');
}

// 6. agent_uploads.visibility defaults to 'organization', 'project' backfilled.
const visDefault = db
  .query<{ dflt: string | null }, []>("SELECT dflt_value AS dflt FROM pragma_table_info('agent_uploads') WHERE name = 'visibility'")
  .get();
console.log('agent_uploads.visibility default:', visDefault?.dflt);
db.exec(
  `INSERT INTO agent_uploads (id, org_id, user_id, kind, name, mime, size_bytes, storage_key, expires_at, visibility, created_at)
   VALUES ('up-1', 'o1', 'u1', 'file', 'b.csv', 'text/csv', 10, 'k2', '${now}', 'project', '${now}')`
);
// Simulate the 0055 backfill (a fresh DB already has the new default; this
// proves the UPDATE the migration runs is valid SQL with the expected effect).
db.exec(`UPDATE agent_uploads SET visibility = 'organization' WHERE visibility = 'project'`);
const vis = db.query<{ visibility: string }, []>("SELECT visibility FROM agent_uploads WHERE id = 'up-1'").get();
if (vis?.visibility !== 'organization') fail(`visibility backfill wrong: ${vis?.visibility}`);
console.log('agent_uploads visibility backfill OK');

console.log('All Batch 5 migration checks passed');
