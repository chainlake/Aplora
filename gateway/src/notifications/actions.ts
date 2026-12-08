import { requireOrgAdmin } from '../api/org-admin';
import { approvePromotionRequest, getPromotionRequest, rejectPromotionRequest } from '../permissions/promotion-requests';
import type { Env, Identity } from '../types';

/**
 * Registry for `api_call`-type notification action buttons (see
 * notification-center-backend-design.md section 3.1). This is the ONLY
 * place a button's actual server-side effect is decided -- the frontend
 * sends `(recipientId, actionId)` and nothing else; it never tells the
 * backend what to run, it only picks which already-registered key to
 * invoke (src/api/notifications.ts's handleExecuteNotificationAction
 * looks the handler up by `(notification.type, actionId)` and 404s if
 * the pair isn't registered here). Allowing the request body to name an
 * arbitrary function to call would be a real privilege-escalation route;
 * this fixed, code-only mapping is what closes that off.
 *
 * Each handler is responsible for its OWN authorization check -- the
 * caller (handleExecuteNotificationAction) only verifies the recipient
 * row belongs to ctx.sub, which proves "we intended to notify this
 * person", not "this person is still allowed to do this today" (e.g. an
 * org:admin notified of a promotion request who gets demoted to
 * org:member before clicking Approve must still be re-checked here).
 */

export interface NotificationActionContext {
  contextId: string | null;
}

export type NotificationActionHandler = (env: Env, ctx: Identity, context: NotificationActionContext) => Promise<void>;

export const NOTIFICATION_ACTION_HANDLERS: Record<string, Record<string, NotificationActionHandler>> = {
  'permission.promotion.requested': {
    approve: async (env, ctx, context) => {
      if (!context.contextId) throw new Error('Missing request id.');
      const existing = await getPromotionRequest(env, context.contextId);
      if (!existing) throw new Error('This request no longer exists.');
      if (!requireOrgAdmin(ctx, existing.orgId)) throw new Error('You are not an admin of this organization.');
      // approvePromotionRequest itself fires trigger 4.12 and supersedes
      // every other recipient's copy (see promotion-requests.ts) -- this
      // handler is deliberately a thin wrapper, not a second place that
      // logic lives.
      await approvePromotionRequest(env, context.contextId, ctx.sub);
    },
    reject: async (env, ctx, context) => {
      if (!context.contextId) throw new Error('Missing request id.');
      const existing = await getPromotionRequest(env, context.contextId);
      if (!existing) throw new Error('This request no longer exists.');
      if (!requireOrgAdmin(ctx, existing.orgId)) throw new Error('You are not an admin of this organization.');
      await rejectPromotionRequest(env, context.contextId, ctx.sub);
    }
  }
};
