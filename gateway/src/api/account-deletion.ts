import { failure, json } from '../lib/http';
import { getIdentityProvider } from '../identity';
import { notifyBestEffort } from '../notifications/write';
import type { Env, Identity } from '../types';

/**
 * Phase 2 Part A, Batch 3 — account deletion with a 30-day grace period
 * (review decision: "similar to Supabase"). See migrations-pg/0001_init.sql's
 * account_deletion_requests section for the full design rationale; short
 * version: requesting deletion does NOT touch Zitadel at all -- it only
 * writes a local row. The account stays fully usable for 30 days (matches
 * Supabase's own grace-period behavior), and cancelling is a pure local
 * update. Only `runScheduledAccountDeletions` (the sweep, called
 * periodically from server.ts) performs the real, irreversible Zitadel
 * deletion, once 30 days have actually elapsed.
 *
 * The sweep runs as the SERVICE ACCOUNT (chainlake-gateway-org-admin, the
 * same PAT Part B's org-admin.ts uses), not any individual user's token --
 * by the time a request's 30 days are up, that person has very likely
 * closed every browser tab and has no active token for us to use. User v2's
 * DeleteUser (confirmed against zitadel.com/docs: `DELETE /v2/users/{id}`)
 * is an admin-style call requiring `user.write`-class permission for
 * exactly this reason, which the service account's IAM_OWNER role already
 * covers -- no new Zitadel-side setup needed beyond what Part B already has.
 */

const GRACE_PERIOD_DAYS = 30;

interface DeletionRequestRow {
  id: string;
  user_id: string;
  requested_at: string;
  scheduled_for: string;
  status: 'pending' | 'cancelled' | 'executed';
}

/** GET /api/profile/delete — current pending deletion request, if any. */
export async function handleGetAccountDeletionStatus(env: Env, ctx: Identity): Promise<Response> {
  const row = await env.DB.prepare(
    `SELECT id, user_id, requested_at, scheduled_for, status
       FROM account_deletion_requests
      WHERE user_id = ? AND status = 'pending'
      ORDER BY requested_at DESC
      LIMIT 1`
  )
    .bind(ctx.sub)
    .first<DeletionRequestRow>();

  return json({
    success: true,
    data: row
      ? { pending: true, requestedAt: row.requested_at, scheduledFor: row.scheduled_for }
      : { pending: false }
  });
}

/**
 * POST /api/profile/delete — schedule deletion 30 days out. Requires a
 * literal typed "DELETE" confirmation in the request body (the same
 * type-to-confirm pattern GitHub/Supabase/etc. use for destructive account
 * actions) rather than re-verifying the password -- Zitadel doesn't expose
 * a clean isolated "verify my current password" call outside of the full
 * login/session flow, and typed confirmation is a reasonable, much simpler
 * safeguard against an accidental click for something that (once the grace
 * period elapses) is irreversible.
 */
export async function handleRequestAccountDeletion(env: Env, ctx: Identity, request: Request): Promise<Response> {
  let body: { confirm?: unknown };
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  if (body.confirm !== 'DELETE') {
    return failure('Type DELETE to confirm.', 400);
  }

  const existing = await env.DB.prepare(
    `SELECT id FROM account_deletion_requests WHERE user_id = ? AND status = 'pending' LIMIT 1`
  )
    .bind(ctx.sub)
    .first<{ id: string }>();
  if (existing) return failure('Account deletion is already scheduled.', 409);

  const now = new Date();
  const scheduledFor = new Date(now.getTime() + GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000);
  const id = crypto.randomUUID();
  const nowIso = now.toISOString();

  await env.DB.prepare(
    `INSERT INTO account_deletion_requests
       (id, user_id, requested_at, scheduled_for, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'pending', ?, ?)`
  )
    .bind(id, ctx.sub, nowIso, scheduledFor.toISOString(), nowIso, nowIso)
    .run();

  // Notification Center Phase 2, trigger 4.10.
  await notifyBestEffort(env, {
    type: 'account.deletion.requested',
    title: 'Account deletion scheduled',
    body: `Your account is scheduled for deletion on ${scheduledFor.toISOString().slice(0, 10)}. You can cancel this any time before then from Account Settings.`,
    createdBy: ctx.sub,
    recipientUserIds: [ctx.sub]
  });

  return json({ success: true, data: { scheduledFor: scheduledFor.toISOString() } });
}

/** DELETE /api/profile/delete — cancel a pending deletion request. No Zitadel call needed (see file header). */
export async function handleCancelAccountDeletion(env: Env, ctx: Identity): Promise<Response> {
  const now = new Date().toISOString();
  const result = await env.DB.prepare(
    `UPDATE account_deletion_requests
        SET status = 'cancelled', cancelled_at = ?, updated_at = ?
      WHERE user_id = ? AND status = 'pending'`
  )
    .bind(now, now, ctx.sub)
    .run();

  // Notification Center Phase 2, trigger 4.10 -- only fired when a
  // pending request actually existed to cancel (meta.changes === 0
  // means this was a no-op, e.g. a stale double-click after it was
  // already cancelled once).
  if (result.meta.changes > 0) {
    await notifyBestEffort(env, {
      type: 'account.deletion.cancelled',
      title: 'Account deletion cancelled',
      body: 'Your account will not be deleted.',
      createdBy: ctx.sub,
      recipientUserIds: [ctx.sub]
    });
  }

  return json({ success: true, data: {} });
}

/**
 * The sweep. Finds every pending request whose grace period has elapsed and
 * actually deletes those Zitadel accounts. Intended to be called
 * periodically (see server.ts) -- NOT wired to any HTTP route, since
 * nothing about "please go delete everyone who's due" should be reachable
 * from outside the process.
 *
 * Partial failure is expected and handled per-row: one account's deletion
 * failing (e.g. a transient Zitadel error) must not block the others, and
 * must not silently mark that row as done -- it stays 'pending' and gets
 * retried on the next sweep.
 */
export async function runScheduledAccountDeletions(env: Env): Promise<{ processed: number; failed: number }> {
  const now = new Date().toISOString();
  const due = await env.DB.prepare(
    `SELECT id, user_id FROM account_deletion_requests WHERE status = 'pending' AND scheduled_for <= ?`
  )
    .bind(now)
    .all<{ id: string; user_id: string }>();

  let processed = 0;
  let failed = 0;

  for (const row of due.results ?? []) {
    try {
      await getIdentityProvider(env).deleteUser(env, row.user_id);
      await env.DB.prepare(
        `UPDATE account_deletion_requests SET status = 'executed', executed_at = ?, updated_at = ? WHERE id = ?`
      )
        .bind(now, now, row.id)
        .run();
      processed += 1;
    } catch (error) {
      console.error('Scheduled account deletion failed; left pending for retry.', {
        userId: row.user_id,
        requestId: row.id,
        error
      });
      failed += 1;
    }
  }

  return { processed, failed };
}
