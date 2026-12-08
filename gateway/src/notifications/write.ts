import type { Env } from '../types';

/**
 * Notification Center backend, Phase 1. See
 * notification-center-backend-design.md for the full design rationale --
 * short version: every notification is fanned out to explicit recipient
 * rows AT WRITE TIME (notification_recipients), never resolved at read
 * time from an org-wide scope. This is the single write path every
 * trigger point (org-admin.ts's member add/update/remove,
 * org-security.ts's force-MFA toggle, and future Phase 2 triggers) calls
 * into, so the fan-out logic and its failure handling only exist once.
 */

export type NotificationActionType = 'redirect' | 'api_call' | 'workflow' | 'modal';
export type NotificationActionStyle = 'primary' | 'danger' | 'default';

export interface NotificationActionDef {
  id: string;
  label: string;
  type: NotificationActionType;
  style?: NotificationActionStyle;
  /** For redirect actions: where the console should navigate. Not used
   *  for api_call/modal/workflow actions. */
  href?: string;
}

export interface CreateNotificationInput {
  /** Fixed vocabulary, e.g. 'org.invite.received' -- see this file's
   *  NOTIFICATION_TYPES export for the full Phase 1 list. Not enforced
   *  at the DB layer (plain TEXT column) so Phase 2 can add new types
   *  without a migration; enforced at the call-site layer by only
   *  exposing typed wrapper functions per trigger (see org-admin.ts's
   *  notifyOrgInvite, etc. -- callers don't construct this object by hand
   *  with an arbitrary string). */
  type: string;
  title: string;
  body: string;
  actions?: NotificationActionDef[];
  orgId?: string | null;
  createdBy?: string | null;
  contextId?: string | null;
  /** De-duplicated by the caller if needed -- this function does not
   *  de-dupe recipientUserIds itself, since a caller passing the same id
   *  twice is almost certainly a bug worth surfacing (via the unique
   *  index below throwing), not something to silently paper over. */
  recipientUserIds: string[];
}

/**
 * Inserts one notifications row plus one notification_recipients row per
 * recipient. Best-effort by design: a failure here must never fail the
 * request that triggered it (e.g. an org invite that actually succeeded
 * in Zitadel should not roll back or error out because the notification
 * write failed) -- every call site wraps this in the same
 * "await, but only console.error on failure" pattern already used for
 * the Brevo invitation email in handleAddOrgMember, not a new pattern.
 */
export async function createNotification(env: Env, input: CreateNotificationInput): Promise<void> {
  if (input.recipientUserIds.length === 0) return;

  const notificationId = crypto.randomUUID();
  const now = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO notifications (id, type, title, body, actions, org_id, created_by, context_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      notificationId,
      input.type,
      input.title,
      input.body,
      input.actions && input.actions.length > 0 ? JSON.stringify(input.actions) : null,
      input.orgId ?? null,
      input.createdBy ?? null,
      input.contextId ?? null,
      now
    )
    .run();

  // D1's batch API isn't available on the Postgres adapter for
  // variable-length statement lists, and recipient counts here are
  // single-digit-to-low-tens (org member counts), so a plain loop of
  // individual INSERTs is simpler than building one dynamic
  // multi-VALUES statement for a write volume where the difference is
  // immaterial.
  for (const userId of input.recipientUserIds) {
    await env.DB.prepare(
      `INSERT INTO notification_recipients (id, notification_id, user_id, status, executed_action_ids, superseded, created_at)
       VALUES (?, ?, ?, 'unread', '[]', FALSE, ?)`
    )
      .bind(crypto.randomUUID(), notificationId, userId, now)
      .run();

    // Phase 3 (SSE) -- wakes up whichever gateway Pod (of the 2
    // replicas, see notification-sse-design.md) happens to be holding
    // this user's live stream connection, so it can push a refresh
    // signal. Uses pg_notify() rather than the bare NOTIFY statement so
    // the payload can be a normal bind parameter instead of having to be
    // spliced into the SQL text as a literal. This goes through the
    // ordinary POOLED connection (env.DB, via PgBouncer) -- sending a
    // NOTIFY is a one-shot statement, not a standing subscription, so
    // transaction pooling doesn't affect it. Only the RECEIVING side
    // (server.ts's dedicated LISTEN connection) needs to bypass
    // PgBouncer -- see buildDirectDatabaseUrlFromEnv's own comment for
    // why. Payload is ONLY the userId, deliberately -- see this file's
    // header comment and stream-registry.ts's on why notification
    // content itself never travels over this channel.
    await env.DB.prepare(`SELECT pg_notify('chainlake_notifications', ?)`)
      .bind(JSON.stringify({ userId }))
      .run();
  }
}

/** Wraps createNotification so a failure only ever logs -- never thrown
 *  back into a caller whose real work already succeeded. See this file's
 *  header comment for why this must be the shape every trigger point uses. */
export async function notifyBestEffort(env: Env, input: CreateNotificationInput): Promise<void> {
  try {
    await createNotification(env, input);
  } catch (error) {
    console.error('Notification write failed (the triggering action itself still succeeded).', {
      type: input.type,
      error
    });
  }
}

/**
 * Phase 2, trigger 4.11/4.12 support: when one recipient's action
 * resolves the underlying resource a multi-recipient notification was
 * about (e.g. one org:admin approving a permission-promotion request
 * every org:admin was notified of), every OTHER recipient's copy needs
 * to stop showing live action buttons -- otherwise a second admin could
 * click "Approve" on an already-decided request and get a confusing
 * error back instead of a card that already explains what happened.
 *
 * Matches by (type, contextId) rather than a single notificationId
 * because the caller (promotion-requests.ts) only has the promotion
 * request's own id (`contextId`) in scope, not which notification row
 * that create wrote -- looking it up by (type, contextId) avoids
 * threading the notification id through an extra return value/column
 * just for this.
 *
 * `excludeUserId` should be the person who actually took the action --
 * their own row is left alone so it can separately be marked "executed"
 * rather than overwritten with "superseded". KNOWN LIMITATION: if that
 * same request is approved/rejected through a different UI entirely
 * (e.g. the existing Data Explorer promotion-request approval flow in
 * api/permissions.ts, not through a notification's action button at
 * all), the approver's OWN notification card -- if they happened to
 * have one -- is excluded here too but never gets marked executed
 * either (nothing calls that from outside the action-execution
 * endpoint), so it can look stale to them specifically. Every OTHER
 * recipient still updates correctly. Accepted as a Phase 2 MVP gap
 * rather than building a second bookkeeping path for an edge case where
 * the person affected already knows what they just did.
 */
export async function supersedeOtherRecipients(
  env: Env,
  params: { type: string; contextId: string; excludeUserId: string }
): Promise<void> {
  await env.DB.prepare(
    `UPDATE notification_recipients
        SET superseded = TRUE
      WHERE user_id != ?
        AND notification_id IN (SELECT id FROM notifications WHERE type = ? AND context_id = ?)`
  )
    .bind(params.excludeUserId, params.type, params.contextId)
    .run();
}

/** Best-effort wrapper, same reasoning as notifyBestEffort -- a failure
 *  to supersede must never fail the approve/reject that triggered it. */
export async function supersedeOtherRecipientsBestEffort(
  env: Env,
  params: { type: string; contextId: string; excludeUserId: string }
): Promise<void> {
  try {
    await supersedeOtherRecipients(env, params);
  } catch (error) {
    console.error('Superseding other notification recipients failed (the underlying action still succeeded).', {
      type: params.type,
      contextId: params.contextId,
      error
    });
  }
}
