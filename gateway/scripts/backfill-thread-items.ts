// P1 session workspace backfill: thread_items for pre-workspace history.
//
// Derives, per thread:
//   1. upload items from agent_messages.attachments_json (added_via user_upload)
//   2. dashboard items from assistant render_dashboard / retired
//      compose_dashboard tool calls (added_via agent_generated, ref tool:<callId>)
//   3. saved files get the never-expires sentinel (saved files never expire;
//      the purge only claims ephemeral rows, and expiry-gated reads treat
//      saved rows as unexpired — old saved rows with finite expiry are
//      normalized here).
// Chart items are deliberately NOT backfilled: persisted chart assets carry
// no thread id, so attributing them would be guessing. New turns record
// chart items live (see recordAgentToolItems).
//
// Idempotent: inserts use ON CONFLICT DO NOTHING against the partial unique
// index (thread_id, item_type, ref_id) WHERE removed_at IS NULL, and the
// sentinel update only touches rows still below it. Re-runs are no-ops.
// DRY-RUN BY DEFAULT: without --apply nothing is written.
//
// Usage:
//   bun scripts/backfill-thread-items.ts [--apply]
//
// Connection: CHAINLAKE_PG_URL wins, else the in-cluster split vars via
// buildDatabaseUrlFromEnv.

import postgres from 'postgres';
import { buildDatabaseUrlFromEnv } from '../src/lib/db-postgres-adapter';

export const NEVER_EXPIRES_AT = '9999-12-31T00:00:00.000Z';

/** Minimal DB surface used by the backfill (postgres.js and bun:sqlite adapters below). */
export interface BackfillDb {
  all<T>(text: string, values: unknown[]): Promise<T[]>;
  run(text: string, values: unknown[]): Promise<{ count: number }>;
}

interface ThreadRow {
  id: string;
  org_id: string;
  user_id: string;
}

interface MessageRow {
  id: string;
  created_at: string;
  attachments_json: string | null;
  tool_calls_json: string | null;
}

export interface BackfillResult {
  threads: number;
  savedPinned: number;
  uploadPlanned: number;
  uploadInserted: number;
  dashboardPlanned: number;
  dashboardInserted: number;
}

function parseJsonArray(raw: string | null): unknown[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function runBackfill(db: BackfillDb): Promise<BackfillResult> {
  const result: BackfillResult = {
    threads: 0,
    savedPinned: 0,
    uploadPlanned: 0,
    uploadInserted: 0,
    dashboardPlanned: 0,
    dashboardInserted: 0
  };
  // Step 0: saved files never expire — normalize old finite expiries.
  const pinned = await db.run(
    'UPDATE agent_uploads SET expires_at = ? WHERE is_ephemeral = 0 AND expires_at < ?',
    [NEVER_EXPIRES_AT, NEVER_EXPIRES_AT]
  );
  result.savedPinned = pinned.count;

  const threads = await db.all<ThreadRow>(
    'SELECT id, org_id, user_id FROM agent_threads ORDER BY updated_at DESC',
    []
  );
  result.threads = threads.length;
  for (const thread of threads) {
    const messages = await db.all<MessageRow>(
      'SELECT id, created_at, attachments_json, tool_calls_json FROM agent_messages WHERE thread_id = ? ORDER BY created_at ASC',
      [thread.id]
    );
    for (const message of messages) {
      for (const entry of parseJsonArray(message.attachments_json)) {
        if (!entry || typeof entry !== 'object') continue;
        const fileId = (entry as Record<string, unknown>).fileId;
        if (typeof fileId !== 'string' || !fileId) continue;
        result.uploadPlanned += 1;
        const inserted = await db.run(
          `INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_in_message_id, added_at, removed_at)
           VALUES (?, ?, ?, ?, 'upload', ?, 'user_upload', 1, ?, ?, NULL)
           ON CONFLICT (thread_id, item_type, ref_id) WHERE removed_at IS NULL DO NOTHING`,
          [crypto.randomUUID(), thread.org_id, thread.user_id, thread.id, fileId, message.id, message.created_at]
        );
        result.uploadInserted += inserted.count;
      }
      for (const call of parseJsonArray(message.tool_calls_json)) {
        if (!call || typeof call !== 'object') continue;
        const record = call as Record<string, unknown>;
        if (typeof record.id !== 'string' || !record.id) continue;
        if (record.name !== 'render_dashboard' && record.name !== 'compose_dashboard') continue;
        result.dashboardPlanned += 1;
        const inserted = await db.run(
          `INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_in_message_id, added_at, removed_at)
           VALUES (?, ?, ?, ?, 'dashboard', ?, 'agent_generated', 1, ?, ?, NULL)
           ON CONFLICT (thread_id, item_type, ref_id) WHERE removed_at IS NULL DO NOTHING`,
          [crypto.randomUUID(), thread.org_id, thread.user_id, thread.id, `tool:${record.id}`, message.id, message.created_at]
        );
        result.dashboardInserted += inserted.count;
      }
    }
  }
  return result;
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help') || args.has('-h')) {
    console.log('Usage: bun scripts/backfill-thread-items.ts [--apply]\n\nWithout --apply this is a dry run: plans are printed, nothing is written.');
    return;
  }
  const apply = args.has('--apply');

  const explicitUrl = process.env.CHAINLAKE_PG_URL;
  // Template-tag style keeps COUNT(*) reads terse; writes go through
  // runBackfill's placeholder form so the same code is unit-testable.
  const sql = explicitUrl ? postgres(explicitUrl, { max: 1 }) : postgres(buildDatabaseUrlFromEnv(), { max: 1 });
  try {
    if (!apply) {
      console.log('DRY RUN — computing the plan (no writes).');
      const threads = await sql<{ id: string }[]>`SELECT id FROM agent_threads`;
      const uploads = await sql<{ n: string }[]>`
        SELECT COUNT(*) AS n FROM agent_messages
        WHERE attachments_json IS NOT NULL AND role = 'user'`;
      const dashboards = await sql<{ n: string }[]>`
        SELECT COUNT(*) AS n FROM agent_messages
        WHERE tool_calls_json LIKE '%render_dashboard%' OR tool_calls_json LIKE '%compose_dashboard%'`;
      console.log(
        `threads=${threads.length} user messages with attachments=${uploads[0]?.n ?? 0} ` +
          `messages with dashboard calls=${dashboards[0]?.n ?? 0}`
      );
      console.log('Note: chart items are not backfilled (persisted chart assets carry no thread id).');
      console.log('Run with --apply to write thread_items rows + pin saved uploads to the never-expires sentinel.');
      return;
    }
    const db: BackfillDb = {
      async all<T>(text: string, values: unknown[]): Promise<T[]> {
        let index = 0;
        const pgText = text.replace(/\?/g, () => `$${(index += 1)}`);
        return sql.unsafe(pgText, values as never[]) as unknown as Promise<T[]>;
      },
      async run(text: string, values: unknown[]): Promise<{ count: number }> {
        let index = 0;
        const pgText = text.replace(/\?/g, () => `$${(index += 1)}`);
        const result = await sql.unsafe(pgText, values as never[]);
        return { count: Number((result as { count?: unknown }).count ?? 0) };
      }
    };
    const result = await runBackfill(db);
    console.log(
      `Done: threads=${result.threads} savedPinned=${result.savedPinned} ` +
        `uploads planned=${result.uploadPlanned} inserted=${result.uploadInserted} ` +
        `dashboards planned=${result.dashboardPlanned} inserted=${result.dashboardInserted}.`
    );
    console.log('Note: chart items are not backfilled (persisted chart assets carry no thread id).');
  } finally {
    await sql.end();
  }
}

// Only run when executed directly (`bun scripts/backfill-thread-items.ts`);
// importing this file (e.g. unit tests for runBackfill) must not connect anywhere.
if (import.meta.main) {
  await main();
}
