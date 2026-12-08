import { failure, json } from '../lib/http';
import type { Env, Identity } from '../types';
import type { NotificationActionDef } from '../notifications/write';
import { NOTIFICATION_ACTION_HANDLERS } from '../notifications/actions';
import { createStreamHandle, registerConnection, unregisterConnection, sendHeartbeat } from '../notifications/stream-registry';

/**
 * Notification Center backend, Phase 1 read/write API. Every endpoint's
 * authorization is a single check: does the notification_recipients row
 * being touched belong to ctx.sub? No org-admin/org-member re-validation
 * needed here, unlike org-admin.ts/org-security.ts/org-audit-log.ts --
 * that's the entire payoff of fanning recipients out at write time (see
 * notification-center-backend-design.md section 1). A row that isn't
 * this user's own returns 404, not 403 -- 403 would confirm to a caller
 * that the id exists but belongs to someone else, 404 doesn't.
 */

interface NotificationRow {
  recipient_id: string;
  notification_id: string;
  type: string;
  title: string;
  body: string;
  actions: string | null;
  status: 'unread' | 'read' | 'archived';
  executed_action_ids: string;
  superseded: boolean;
  created_at: string;
}

function reshapeNotification(row: NotificationRow) {
  const actions: NotificationActionDef[] = row.actions ? JSON.parse(row.actions) : [];
  const executedIds: string[] = JSON.parse(row.executed_action_ids || '[]');
  return {
    id: row.recipient_id,
    type: row.type,
    title: row.title,
    body: row.body,
    status: row.status,
    createdAt: row.created_at,
    superseded: row.superseded,
    actions: actions.map((action) => ({ ...action, executed: executedIds.includes(action.id) }))
  };
}

/** GET /api/notifications?status=unread|read|archived&limit=&before= */
export async function handleListNotifications(env: Env, ctx: Identity, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const statusFilter = url.searchParams.get('status');
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 20, 1), 100);
  // Cursor pagination on created_at, NOT offset -- offset skips/repeats
  // rows in an inbox that keeps getting new rows inserted while the user
  // is scrolling (see design doc section 3).
  const before = url.searchParams.get('before');

  const conditions = ['nr.user_id = ?'];
  const params: unknown[] = [ctx.sub];
  if (statusFilter === 'unread' || statusFilter === 'read' || statusFilter === 'archived') {
    conditions.push('nr.status = ?');
    params.push(statusFilter);
  } else {
    // Default view excludes archived (dismissed) notifications -- an
    // explicit ?status=archived request is the only way to see them.
    conditions.push(`nr.status != 'archived'`);
  }
  if (before) {
    conditions.push('n.created_at < ?');
    params.push(before);
  }
  params.push(limit);

  const rows = await env.DB.prepare(
    `SELECT nr.id AS recipient_id, n.id AS notification_id, n.type, n.title, n.body, n.actions,
            nr.status, nr.executed_action_ids, nr.superseded, n.created_at
       FROM notification_recipients nr
       JOIN notifications n ON n.id = nr.notification_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY n.created_at DESC
      LIMIT ?`
  )
    .bind(...params)
    .all<NotificationRow>();

  return json({ success: true, data: { notifications: (rows.results ?? []).map(reshapeNotification) } });
}

/** GET /api/notifications/unread-count — cheap, no pagination, for the bell badge. */
export async function handleUnreadNotificationCount(env: Env, ctx: Identity): Promise<Response> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS count FROM notification_recipients WHERE user_id = ? AND status = 'unread'`
  )
    .bind(ctx.sub)
    .first<{ count: number | string }>();
  return json({ success: true, data: { count: Number(row?.count ?? 0) } });
}

async function requireOwnRecipientRow(env: Env, ctx: Identity, recipientId: string): Promise<boolean> {
  const row = await env.DB.prepare(`SELECT id FROM notification_recipients WHERE id = ? AND user_id = ?`)
    .bind(recipientId, ctx.sub)
    .first<{ id: string }>();
  return Boolean(row);
}

/** PATCH /api/notifications/:recipientId/read */
export async function handleMarkNotificationRead(
  env: Env,
  ctx: Identity,
  _request: Request,
  recipientId: string
): Promise<Response> {
  if (!(await requireOwnRecipientRow(env, ctx, recipientId))) return failure('Not found.', 404);
  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE notification_recipients SET status = 'read', read_at = ? WHERE id = ? AND status = 'unread'`
  )
    .bind(now, recipientId)
    .run();
  return json({ success: true, data: { id: recipientId } });
}

/** POST /api/notifications/read-all */
export async function handleMarkAllNotificationsRead(env: Env, ctx: Identity): Promise<Response> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE notification_recipients SET status = 'read', read_at = ? WHERE user_id = ? AND status = 'unread'`
  )
    .bind(now, ctx.sub)
    .run();
  return json({ success: true });
}

/** DELETE /api/notifications/:recipientId — soft delete (archive), not a hard delete.
 *  Matches account_deletion_requests' own "status column, not a row removal"
 *  convention for anything that should leave a trail. */
export async function handleDismissNotification(
  env: Env,
  ctx: Identity,
  _request: Request,
  recipientId: string
): Promise<Response> {
  if (!(await requireOwnRecipientRow(env, ctx, recipientId))) return failure('Not found.', 404);
  await env.DB.prepare(`UPDATE notification_recipients SET status = 'archived' WHERE id = ?`)
    .bind(recipientId)
    .run();
  return json({ success: true, data: { id: recipientId } });
}

interface ActionExecutionRow {
  recipient_id: string;
  type: string;
  context_id: string | null;
  executed_action_ids: string;
  superseded: boolean;
}

/**
 * POST /api/notifications/:recipientId/actions/:actionId — Phase 2. The
 * only kind of button this ever needs to run is `api_call` (redirect/
 * modal/workflow actions are handled entirely client-side, see
 * notification-card.tsx) -- so far that's exactly the promotion-request
 * Approve/Reject pair (trigger 4.11, src/notifications/actions.ts).
 *
 * Authorization is layered, unlike every other endpoint in this file:
 * the recipient-row-ownership check below only proves "we intended to
 * notify this person", not "this person is still allowed to do this
 * today" -- the actual permission check (e.g. are they STILL an
 * org:admin) lives inside each registered handler in actions.ts, which
 * re-derives the relevant org id from the underlying resource rather
 * than trusting anything cached on the notification row.
 */
export async function handleExecuteNotificationAction(
  env: Env,
  ctx: Identity,
  _request: Request,
  recipientId: string,
  actionId: string
): Promise<Response> {
  const row = await env.DB.prepare(
    `SELECT nr.id AS recipient_id, n.type, n.context_id, nr.executed_action_ids, nr.superseded
       FROM notification_recipients nr
       JOIN notifications n ON n.id = nr.notification_id
      WHERE nr.id = ? AND nr.user_id = ?`
  )
    .bind(recipientId, ctx.sub)
    .first<ActionExecutionRow>();
  if (!row) return failure('Not found.', 404);
  if (row.superseded) return failure('This has already been handled.', 409);

  const handler = NOTIFICATION_ACTION_HANDLERS[row.type]?.[actionId];
  if (!handler) return failure('Not found.', 404);

  try {
    await handler(env, ctx, { contextId: row.context_id });
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'This action could not be completed.', 400);
  }

  const executedIds: string[] = JSON.parse(row.executed_action_ids || '[]');
  if (!executedIds.includes(actionId)) executedIds.push(actionId);
  await env.DB.prepare(`UPDATE notification_recipients SET executed_action_ids = ? WHERE id = ?`)
    .bind(JSON.stringify(executedIds), recipientId)
    .run();

  return json({ success: true });
}

const RETENTION_DAYS = 90;

/**
 * Cleanup sweep — physically deletes notification_recipients rows (and
 * any notifications row left with zero remaining recipients) older than
 * RETENTION_DAYS. Confirmed in review: 90-day retention, no
 * exceptions/tiers for now. Modeled directly on
 * account-deletion.ts's runScheduledAccountDeletions -- same
 * "isolate failures, return counts, never throw" shape -- so server.ts
 * can wire it into the exact same setInterval pattern rather than a new
 * one.
 *
 * Deliberately UNCONDITIONAL on status (deletes unread/read/archived
 * alike once past the age cutoff) -- an unread notification a user
 * never opened for 90+ days isn't meaningfully more "current" than a
 * read one of the same age, and carving out an exception here wasn't
 * part of what was confirmed in review.
 */
export async function runNotificationCleanupSweep(env: Env): Promise<{ deleted: number }> {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const result = await env.DB.prepare(`DELETE FROM notification_recipients WHERE created_at < ?`).bind(cutoff).run();
  // Orphaned notifications (every recipient row deleted) are harmless to
  // leave (no foreign key points at them once recipients are gone, and
  // they carry no per-user data), but cleaning them up too keeps the
  // table from growing unbounded. ON DELETE CASCADE handles the reverse
  // direction already (deleting a notifications row cleans up its
  // recipients); this is the one direction cascade doesn't cover.
  await env.DB.prepare(
    `DELETE FROM notifications WHERE id NOT IN (SELECT DISTINCT notification_id FROM notification_recipients)`
  ).run();
  return { deleted: result.meta.changes };
}

const HEARTBEAT_INTERVAL_MS = 22_000;

/**
 * GET /api/notifications/stream -- Phase 3 (SSE), replacing polling as
 * the primary refresh mechanism. See notification-sse-design.md for the
 * full architecture; short version relevant to THIS function: this only
 * ever pushes a `{"type":"refresh"}` signal, never notification content
 * -- the client reacts by re-calling the existing list/unread-count
 * endpoints, so this endpoint's job is narrow: hold the connection open,
 * register it in this Pod's local registry (stream-registry.ts), keep
 * it alive with a heartbeat, and clean up on disconnect.
 *
 * Cross-Pod fan-out is NOT this function's concern -- it happens in
 * server.ts's Postgres LISTEN callback, which calls
 * broadcastRefreshToUser() (checking every Pod's own copy of the
 * registry independently). This function only ever registers/
 * unregisters; it never itself decides who gets notified about what.
 *
 * Heartbeat cadence (22s) and this being comment-only (`: heartbeat`,
 * not a `data:` line) are both deliberate: frequent enough to stay under
 * typical idle-connection timeouts on the Cloudflare Tunnel path
 * (`protocol: http2`, same path the AI Agent's own SSE stream already
 * proves works for this app), and a comment line so the client's frame
 * parser never mistakes a heartbeat for a real notification event.
 */
export function handleNotificationStream(_env: Env, ctx: Identity, _request: Request): Response {
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let handle: ReturnType<typeof createStreamHandle> | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      handle = createStreamHandle(controller);
      registerConnection(ctx.sub, handle);
      heartbeatTimer = setInterval(() => {
        if (handle) sendHeartbeat(handle);
      }, HEARTBEAT_INTERVAL_MS);
    },
    cancel() {
      // Per the Streams spec, the runtime calls this when the consumer
      // (here: the HTTP response's underlying network write side) can no
      // longer accept data -- i.e. the client disconnected. This is the
      // ONLY teardown path for this endpoint (no `request.signal`
      // listener needed alongside it) -- matches the agents/service.ts
      // precedent, which also relies solely on stream lifecycle
      // callbacks rather than a separate abort listener.
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (handle) unregisterConnection(ctx.sub, handle);
    }
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive'
    }
  });
}
