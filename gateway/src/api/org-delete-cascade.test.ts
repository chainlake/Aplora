// Tests for workspace deletion cascade (Batch 3): handleDeleteOrg must
// remove every org-scoped Postgres row, not just the Zitadel org.
//
// Uses bun:sqlite as a D1 stand-in with the full sqlite migration loop,
// plus hand-created `notifications` / `notification_recipients` (pg-only
// tables, same as orgs-orphan.test.ts does for `organizations`). Foreign
// keys are opted into via PRAGMA so ON DELETE CASCADE/SET NULL paths are
// actually exercised.

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { cascadeDeleteOrgData } from './org-admin';
import type { Env } from '../types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

function buildD1(sqlite: Database) {
  function prepare(sql: string) {
    function makeBound(args: unknown[]) {
      return {
        async first<T>(): Promise<T | null> {
          return (sqlite.prepare(sql).get(...(args as never[])) ?? null) as T | null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          return { results: sqlite.prepare(sql).all(...(args as never[])) as T[] };
        },
        async run(): Promise<{ meta: { changes: number } }> {
          return { meta: { changes: sqlite.prepare(sql).run(...(args as never[])).changes } };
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

let sqlite: Database;
let env: Env;

const NOW = '2026-10-27T00:00:00.000Z';

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  const files = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql')).sort();
  for (const file of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf-8');
    sqlite.transaction(() => sqlite.exec(sql))();
  }
  // Notification Center tables ship in migrations/0068; keep the IF NOT
  // EXISTS guard so this file also runs against older checkouts whose
  // migrations/ lack them (same reason orgs-orphan.test.ts creates
  // `organizations` by hand).
  sqlite.exec(
    `CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, type TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, actions TEXT, org_id TEXT, created_by TEXT, context_id TEXT, created_at TEXT NOT NULL);
     CREATE TABLE IF NOT EXISTS notification_recipients (id TEXT PRIMARY KEY, notification_id TEXT NOT NULL REFERENCES notifications(id) ON DELETE CASCADE, user_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unread', executed_action_ids TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL)`
  );
  env = { DB: buildD1(sqlite) } as Env;
});

afterEach(() => {
  sqlite.close();
});

function seedOrg(orgId: string): void {
  const q = (sql: string, ...args: unknown[]) => sqlite.prepare(sql).run(...(args as never[]));
  q(`INSERT INTO organizations (id, display_name, created_by, created_at, updated_at, is_personal, personal_email) VALUES (?, ?, ?, ?, ?, 1, ?)`,
    orgId, `WS ${orgId}`, `user-${orgId}`, NOW, NOW, `${orgId}@example.com`);
  q(`INSERT INTO agent_threads (id, org_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
    `t-${orgId}`, orgId, `user-${orgId}`, 'T', NOW, NOW);
  q(`INSERT INTO agent_messages (id, thread_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)`,
    `m-${orgId}`, `t-${orgId}`, 'user', 'hi', NOW);
  q(`INSERT INTO tool_calls (id, org_id, session_id, tool_name, status, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    `tc-${orgId}`, orgId, `t-${orgId}`, 'run_select_query', 'success', NOW);
  q(`INSERT INTO agent_model_invocations (id, org_id, session_id, provider, model_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    `inv-${orgId}`, orgId, `t-${orgId}`, 'p', 'm', NOW);
  q(`INSERT INTO agent_thread_shares (id, thread_id, org_id, created_by, token, created_at, shared_by_name) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    `sh-${orgId}`, `t-${orgId}`, orgId, `user-${orgId}`, `tok-${orgId}`, NOW, 'U');
  q(`INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    `ti-${orgId}`, orgId, `user-${orgId}`, `t-${orgId}`, 'file', 'f', 'attach', NOW);
  q(`INSERT INTO dashboard_folders (id, org_id, owner_user_id, scope, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    `f-${orgId}`, orgId, `user-${orgId}`, 'org', 'F', NOW, NOW);
  q(`INSERT INTO dashboards (id, org_id, user_id, title, folder_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    `d-${orgId}`, orgId, `user-${orgId}`, 'D', `f-${orgId}`, NOW, NOW);
  q(`INSERT INTO dashboard_charts (id, dashboard_id, title, chart_spec_json, position, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    `dc-${orgId}`, `d-${orgId}`, 'C', '{}', 0, NOW);
  q(`INSERT INTO dashboard_reports (dashboard_id, markdown, updated_at) VALUES (?, ?, ?)`,
    `d-${orgId}`, '# r', NOW);
  q(`INSERT INTO dashboard_versions (id, dashboard_id, version_no, spec_json, state, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    `dv-${orgId}`, `d-${orgId}`, 1, '{}', 'published', `user-${orgId}`, NOW);
  q(`INSERT INTO queries (id, org_id, sql_text, source, executed_by, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    `q-${orgId}`, orgId, 'SELECT 1', 'data_explorer', `user-${orgId}`, 'success', NOW);
  q(`INSERT INTO charts (id, org_id, query_id, chart_type, config_json, title, source, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    `c-${orgId}`, orgId, `q-${orgId}`, 'bar', '{}', 'C', 'dashboard_manual', `user-${orgId}`, NOW);
  q(`INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    `conn-${orgId}`, orgId, 'DB', 'clickhouse', '{}', `user-${orgId}`, NOW, NOW);
  q(`INSERT INTO saved_queries (id, org_id, user_id, title, sql_text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    `sq-${orgId}`, orgId, `user-${orgId}`, 'Q', 'SELECT 1', NOW, NOW);
  q(`INSERT INTO semantic_models (id, org_id, data_connection_id, name, base_table, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    `sm-${orgId}`, orgId, `conn-${orgId}`, 'M', 'db.t', `user-${orgId}`, NOW, NOW);
  q(`INSERT INTO metrics (id, org_id, model_id, name, aggregation, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    `met-${orgId}`, orgId, `sm-${orgId}`, 'N', 'count', `user-${orgId}`, NOW, NOW);
  q(`INSERT INTO documents (id, org_id, user_id, file_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    `doc-${orgId}`, orgId, `user-${orgId}`, 'file-1', 'Doc', NOW, NOW);
  q(`INSERT INTO agent_uploads (id, org_id, user_id, name, mime, storage_key, table_slug, kind, status, schema_json, expires_at, created_at, source, is_ephemeral, sha256, visibility) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    `up-${orgId}`, orgId, `user-${orgId}`, 'f.csv', 'text/csv', 'k', 's', 'table', 'ready', '[]', NOW, NOW, 'api', 0, 'x', 'organization');
  q(`INSERT INTO resource_permissions (id, resource_type, resource_id, org_id, owner_user_id, scope, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    `rp-${orgId}`, 'dashboard', `d-${orgId}`, orgId, `user-${orgId}`, 'org', NOW, NOW);
  q(`INSERT INTO scope_promotion_requests (id, resource_type, resource_id, org_id, requested_by, requested_scope, current_scope, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    `pr-${orgId}`, 'dashboard', `d-${orgId}`, orgId, `user-${orgId}`, 'org', 'personal', NOW, NOW);
  q(`INSERT INTO permission_audit_log (id, org_id, resource_type, resource_id, action, actor_user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    `pa-${orgId}`, orgId, 'dashboard', `d-${orgId}`, 'shared_with_changed', `user-${orgId}`, NOW);
  q(`INSERT INTO notifications (id, type, title, body, org_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    `n-${orgId}`, 'org.invite.received', 'T', 'B', orgId, NOW);
  q(`INSERT INTO notification_recipients (id, notification_id, user_id, created_at) VALUES (?, ?, ?, ?)`,
    `nr-${orgId}`, `n-${orgId}`, `user-${orgId}`, NOW);
  q(`INSERT INTO org_providers (id, org_id, scope, name, provider_type, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    `op-${orgId}`, orgId, 'org', 'OP', 'native', `user-${orgId}`, NOW, NOW);
  q(`INSERT INTO ai_shared_models (id, name, provider, model, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    'shared-model-x', 'Shared X', 'p', 'm', 'sys', NOW, NOW);
  q(`INSERT INTO ai_organization_model_settings (organization_id, model_id, updated_by, updated_at) VALUES (?, ?, ?, ?)`,
    orgId, 'shared-model-x', `user-${orgId}`, NOW);
}

function count(table: string, orgId: string): number {
  const col = table === 'organizations' ? 'id' : 'org_id';
  const idCol = table === 'ai_organization_model_settings' ? 'organization_id' : col;
  const row = sqlite.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${idCol} = ?`).get(orgId) as { c: number };
  return row.c;
}

describe('cascadeDeleteOrgData', () => {
  test('deletes every org-scoped row for the target org and leaves other orgs intact', async () => {
    seedOrg('org-1');
    seedOrg('org-2');

    await cascadeDeleteOrgData(env, 'org-1');

    for (const table of [
      'organizations',
      'thread_items',
      'agent_threads',
      'dashboards',
      'queries',
      'charts',
      'data_connections',
      'saved_queries',
      'semantic_models',
      'metrics',
      'documents',
      'agent_uploads',
      'resource_permissions',
      'scope_promotion_requests',
      'permission_audit_log',
      'notifications',
      'org_providers',
      'ai_organization_model_settings'
    ]) {
      expect(count(table, 'org-1'), table).toBe(0);
      expect(count(table, 'org-2'), `${table} (control org)`).toBe(1);
    }
    // FK-cascaded children leave nothing behind for the deleted org.
    for (const [table, col, id] of [
      ['agent_messages', 'thread_id', 't-org-1'],
      ['tool_calls', 'session_id', 't-org-1'],
      ['agent_model_invocations', 'session_id', 't-org-1'],
      ['agent_thread_shares', 'thread_id', 't-org-1'],
      ['thread_items', 'thread_id', 't-org-1'],
      ['dashboard_charts', 'dashboard_id', 'd-org-1'],
      ['dashboard_reports', 'dashboard_id', 'd-org-1'],
      ['dashboard_versions', 'dashboard_id', 'd-org-1'],
      ['dashboard_folders', 'id', 'f-org-1'],
      ['notification_recipients', 'notification_id', 'n-org-1']
    ] as Array<[string, string, string]>) {
      const row = sqlite.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${col} = ?`).get(id) as { c: number };
      expect(row.c, `${table} cascade`).toBe(0);
    }
  });

  test('tolerates a database missing a cascade table (sqlite dev lags pg)', async () => {
    seedOrg('org-1');
    sqlite.exec('DROP TABLE notifications');
    await expect(cascadeDeleteOrgData(env, 'org-1')).resolves.toBeUndefined();
    expect(count('dashboards', 'org-1')).toBe(0);
    expect(count('organizations', 'org-1')).toBe(0);
  });
});
