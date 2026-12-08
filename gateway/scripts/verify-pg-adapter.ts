// Stage-1 adapter verification — exercises PgD1Adapter against a real
// PostgreSQL (the Aiven instance via a local connection string, or a local
// dev Postgres), using query patterns copied from the codebase:
//   * `.all()` / `.first()` result shapes
//   * camelCase `AS`-alias restoration
//   * `COUNT(*)` / `SUM()` parsed back to numbers (Postgres int8)
//   * `.run()` meta.changes (incl. no-match UPDATE => 0)
//   * SQLite `INSERT OR IGNORE` -> ON CONFLICT DO NOTHING
//   * `.batch()` atomicity (commit + rollback)
//   * boolean / undefined / null bind-param normalisation
//   * dynamic column sets and `(? IS NULL OR col = ?)` patterns
//
// Run:  TEST_PG_URL='postgres://user:pass@host:port/dbname' bun run scripts/verify-pg-adapter.ts
// Requires the schema already applied (see scripts/apply-pg-schema.ts).
import { PgD1Adapter, createPostgresClient } from '../src/lib/db-postgres-adapter';

const conn = process.env.TEST_PG_URL ?? 'postgres://test:test@localhost:5432/chainlake';
const sql = createPostgresClient(conn, { max: 3 });
const db = new PgD1Adapter(sql);

let failures = 0;
function check(name: string, cond: boolean, extra?: unknown) {
  if (cond) {
    console.log(`  ok   ${name}`);
  } else {
    failures++;
    console.log(`  FAIL ${name}`, extra ?? '');
  }
}

const now = new Date().toISOString();
const userId = 'u-smoke-' + Date.now();

console.log('1) plain SELECT via .all() (snake_case keys preserved)');
{
  const res = await db
    .prepare('SELECT id, name, slug FROM ai_native_provider_catalog WHERE slug = ? LIMIT 1')
    .bind('openai')
    .all<{ id: string; name: string; slug: string }>();
  check('results is wrapped', Array.isArray(res.results));
  check('one row', res.results.length === 1);
  check('snake_case key intact', 'name' in (res.results[0] ?? {}));
  check('success flag', res.success === true);
  check('slug value', res.results[0]?.slug === 'openai');
}

console.log('2) .first() returns null on no match');
{
  const row = await db.prepare('SELECT id FROM agent_threads WHERE id = ?').bind('definitely-missing').first();
  check('null returned', row === null);
}

console.log('3) camelCase alias restoration (AS isActive -> isActive)');
{
  const res = await db
    .prepare('SELECT id, name, slug, is_active AS isActive, created_at AS createdAt FROM ai_native_provider_catalog WHERE id = ?')
    .bind('native-anthropic')
    .first<{ id: string; isActive: number; createdAt: string }>();
  check('isActive key restored', res !== null && 'isActive' in res);
  check('isActive value', res?.isActive === 1);
  check('createdAt key restored', res !== null && 'createdAt' in res);
  check('no leftover folded key', res !== null && !('isactive' in res));
}

console.log('4) COUNT(*) -> number (int8 parse)');
{
  const count = await db.prepare('SELECT COUNT(*) AS count FROM ai_native_provider_catalog').first<{ count: number }>();
  check('count is number', typeof count?.count === 'number');
  check('count value', count?.count === 14);
}

console.log('5) INSERT + .run() meta.changes');
{
  const id = 'smoke-thread-' + now;
  const insert = await db
    .prepare('INSERT INTO agent_threads (id, org_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, 'org-smoke', userId, 'Smoke title', now, now)
    .run();
  check('changes === 1', insert.meta.changes === 1);
  check('rows_written === 1', insert.meta.rows_written === 1);
  check('results is empty array', Array.isArray(insert.results) && insert.results.length === 0);

  const update = await db
    .prepare('UPDATE agent_threads SET title = ? WHERE id = ?')
    .bind('updated', 'no-such-thread')
    .run();
  check('update no-match changes === 0', update.meta.changes === 0);
}

console.log('6) INSERT OR IGNORE -> ON CONFLICT DO NOTHING');
{
  const chartId = 'smoke-chart-' + now;
  const dashboardId = 'smoke-dash-' + now;
  await db
    .prepare('INSERT INTO dashboards (id, org_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(dashboardId, 'org-smoke', userId, 'Smoke dashboard', now, now)
    .run();
  await db
    .prepare('INSERT INTO charts (id, org_id, chart_type, config_json, title, source, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(chartId, 'org-smoke', 'bar', '{}', 'Smoke chart', 'dashboard_manual', userId, now)
    .run();
  const first = await db
    .prepare('INSERT OR IGNORE INTO dashboard_chart_assets (dashboard_id, chart_id, position, created_at) VALUES (?, ?, ?, ?)')
    .bind(dashboardId, chartId, 0, now)
    .run();
  const second = await db
    .prepare('INSERT OR IGNORE INTO dashboard_chart_assets (dashboard_id, chart_id, position, created_at) VALUES (?, ?, ?, ?)')
    .bind(dashboardId, chartId, 0, now)
    .run();
  check('first insert changes === 1', first.meta.changes === 1);
  check('duplicate ignored changes === 0', second.meta.changes === 0);
}

console.log('7) .batch() atomicity (all-or-nothing)');
{
  const id1 = 'smoke-batch-' + now;
  const id2 = 'smoke-batch-' + now + '-2';
  const results = await db.batch([
    db.prepare('INSERT INTO agent_threads (id, org_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').bind(id1, 'org-smoke', userId, 'batch 1', now, now),
    db.prepare('INSERT INTO agent_threads (id, org_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').bind(id2, 'org-smoke', userId, 'batch 2', now, now),
  ]);
  check('two results', results.length === 2);
  check('both succeeded', results.every((r) => r.meta.changes === 1));

  const rollbackId = 'smoke-rollback-' + now;
  let threw = false;
  try {
    await db.batch([
      db.prepare('INSERT INTO agent_threads (id, org_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').bind(rollbackId, 'org-smoke', userId, 'will roll back', now, now),
      db.prepare("INSERT INTO agent_messages (id, thread_id, role, content, created_at) VALUES (?, ?, 'bad-role', 'x', ?)").bind('smoke-msg-rollback', rollbackId, now),
    ]);
  } catch (e) {
    threw = true;
  }
  check('batch threw on CHECK violation', threw === true);
  const after = await db.prepare('SELECT id FROM agent_threads WHERE id = ?').bind(rollbackId).first();
  check('first statement rolled back too', after === null);
}

console.log('8) bind param normalisation (boolean -> 0/1, undefined -> null)');
{
  const id = 'smoke-provider-' + now;
  await db
    .prepare('INSERT INTO ai_providers (id, name, slug, provider_type, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, 'Smoke Provider', 'smoke-' + now, 'openai-compatible', true, now, now)
    .run();
  const row = await db.prepare('SELECT is_active AS isActive FROM ai_providers WHERE id = ?').bind(id).first<{ isActive: number }>();
  check('boolean bound as 1', row?.isActive === 1);

  const threadId = 'smoke-thread-2-' + now;
  await db
    .prepare('INSERT INTO agent_threads (id, org_id, user_id, title, project_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(threadId, 'org-smoke', userId, 'null project', undefined, now, now)
    .run();
  const thread = await db.prepare('SELECT project_id AS projectId FROM agent_threads WHERE id = ?').bind(threadId).first<{ projectId: string | null }>();
  check('undefined bound as NULL', thread?.projectId === null);
}

console.log('9) dynamic column set with ? placeholders (template-literal pattern)');
{
  const sets = ['title = ?', 'updated_at = ?'];
  const params = ['renamed via template', now];
  const res = await db.prepare(`UPDATE agent_threads SET ${sets.join(', ')} WHERE id = ?`).bind(...params, 'smoke-thread-' + now).run();
  check('dynamic UPDATE ok', res.meta.changes === 1);
}

console.log('10) multi-placeholder IN(...) list built via placeholders');
{
  const res = await db
    .prepare('SELECT COUNT(*) AS count FROM ai_native_provider_catalog WHERE slug IN (?, ?, ?)')
    .bind('openai', 'anthropic', 'deepseek')
    .first<{ count: number }>();
  check('IN list count === 3', res?.count === 3);
}

console.log('11) ? IS NULL OR col = ? pattern (agent usage query)');
{
  const res = await db
    .prepare('SELECT COUNT(*) AS c FROM agent_threads WHERE org_id = ? AND (? IS NULL OR project_id = ?)')
    .bind('org-smoke', null, 'whatever')
    .first<{ c: number }>();
  check('null-projection query ok', typeof res?.c === 'number' && res.c >= 0);
}

console.log('12) exact agent.ts:145 usage query (SUM/COALESCE over empty table)');
{
  const res = await db
    .prepare(
      'SELECT COUNT(*) AS invocationCount, COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens, COALESCE(SUM(total_tokens), 0) AS totalTokens, SUM(cost_usd) AS costUsd FROM agent_model_invocations WHERE session_id = ? AND org_id = ? AND (? IS NULL OR project_id = ?)'
    )
    .bind('no-such-session', 'org-smoke', null, 'whatever')
    .first<{ invocationCount: number; inputTokens: number; outputTokens: number; totalTokens: number; costUsd: number | null }>();
  check('invocationCount is number', typeof res?.invocationCount === 'number');
  check('COALESCE SUM returns number', typeof res?.inputTokens === 'number' && res?.totalTokens === 0);
  check('SUM(real) returns number or null', res?.costUsd === null || typeof res?.costUsd === 'number');
}

// Cleanup
await sql`DELETE FROM agent_threads WHERE user_id = ${userId}`;
await sql`DELETE FROM dashboards WHERE user_id = ${userId}`;
await sql`DELETE FROM charts WHERE created_by = ${userId}`;
await sql`DELETE FROM ai_providers WHERE name = 'Smoke Provider'`;

await sql.end();
console.log(failures === 0 ? '\nALL SMOKE TESTS PASSED' : `\n${failures} SMOKE TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
