// backfill-thread-items idempotency, exercised against bun:sqlite with the
// same statements the script runs on Postgres (partial-index ON CONFLICT
// DO NOTHING + sentinel pinning behave identically in both).

import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';

import { runBackfill, type BackfillDb } from './backfill-thread-items';

function makeDb(sqlite: Database): BackfillDb {
  return {
    async all<T>(text: string, values: unknown[]): Promise<T[]> {
      const stmt = sqlite.prepare(text);
      return stmt.all(...(values as never[])) as T[];
    },
    async run(text: string, values: unknown[]): Promise<{ count: number }> {
      const stmt = sqlite.prepare(text);
      const result = stmt.run(...(values as never[]));
      return { count: Number(result.changes) };
    }
  };
}

function seedSchema(sqlite: Database): void {
  sqlite.exec(`
CREATE TABLE agent_threads (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE agent_messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, attachments_json TEXT, tool_calls_json TEXT, created_at TEXT NOT NULL);
CREATE TABLE agent_uploads (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT NOT NULL, is_ephemeral INTEGER NOT NULL DEFAULT 0, expires_at TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'other');
CREATE TABLE thread_items (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  item_type TEXT NOT NULL, ref_id TEXT NOT NULL, added_via TEXT NOT NULL,
  in_context INTEGER NOT NULL DEFAULT 1, added_in_message_id TEXT, added_at TEXT NOT NULL, removed_at TEXT
);
CREATE UNIQUE INDEX uq_thread_items_active ON thread_items (thread_id, item_type, ref_id) WHERE removed_at IS NULL;
`);
}

describe('backfill-thread-items', () => {
  test('backfills uploads + dashboards, pins saved uploads, and is idempotent', async () => {
    const sqlite = new Database(':memory:');
    seedSchema(sqlite);
    const db = makeDb(sqlite);
    const now = '2026-01-01T00:00:00.000Z';
    sqlite.prepare(`INSERT INTO agent_threads (id, org_id, user_id, updated_at) VALUES ('t1', 'o1', 'u1', ?)`).run(now);
    sqlite.prepare(`INSERT INTO agent_uploads (id, org_id, user_id, is_ephemeral, expires_at, kind) VALUES ('f1', 'o1', 'u1', 1, '2026-02-01T00:00:00.000Z', 'image')`).run();
    sqlite.prepare(`INSERT INTO agent_uploads (id, org_id, user_id, is_ephemeral, expires_at, kind) VALUES ('f2', 'o1', 'u1', 0, '2026-06-01T00:00:00.000Z', 'document')`).run();
    sqlite.prepare(`INSERT INTO agent_messages (id, thread_id, role, content, attachments_json, created_at) VALUES ('m1', 't1', 'user', 'q', ?, ?)`)
      .run(JSON.stringify([{ fileId: 'f1', kind: 'image' }]), now);
    sqlite.prepare(`INSERT INTO agent_messages (id, thread_id, role, content, tool_calls_json, created_at) VALUES ('m2', 't1', 'assistant', 'a', ?, ?)`)
      .run(JSON.stringify([{ id: 'call-1', name: 'render_dashboard', status: 'complete', result: { title: 'Board', charts: 2 } }]), now);

    const first = await runBackfill(db);
    expect(first.threads).toBe(1);
    expect(first.savedPinned).toBe(1);
    expect(first.uploadPlanned).toBe(1);
    expect(first.uploadInserted).toBe(1);
    expect(first.dashboardPlanned).toBe(1);
    expect(first.dashboardInserted).toBe(1);

    const items = sqlite.query(`SELECT item_type, ref_id, added_via, in_context, added_in_message_id FROM thread_items ORDER BY item_type`).all() as Array<Record<string, unknown>>;
    expect(items).toEqual([
      { item_type: 'dashboard', ref_id: 'tool:call-1', added_via: 'agent_generated', in_context: 1, added_in_message_id: 'm2' },
      { item_type: 'upload', ref_id: 'f1', added_via: 'user_upload', in_context: 1, added_in_message_id: 'm1' }
    ]);
    const saved = sqlite.query(`SELECT expires_at FROM agent_uploads WHERE id = 'f2'`).get() as { expires_at: string };
    expect(saved.expires_at).toBe('9999-12-31T00:00:00.000Z');

    const second = await runBackfill(db);
    expect(second.uploadInserted).toBe(0);
    expect(second.dashboardInserted).toBe(0);
    expect(second.savedPinned).toBe(0);
    expect(sqlite.query(`SELECT COUNT(*) AS n FROM thread_items`).get()).toEqual({ n: 2 });
    sqlite.close();
  });
});
