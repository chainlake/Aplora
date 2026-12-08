import { failure, json } from '../lib/http';
import { callZitadelAsService, requireOrgAdmin, requireOrgMember } from './org-admin';
import { requireMfaCompliance } from '../auth/mfa-enforcement';
import type { Env, Identity } from '../types';

/**
 * Phase 3 Task 3 — organization-level audit log (Supabase's Organization
 * Settings > Audit Logs equivalent), backed by Zitadel's Admin Event API
 * (`POST /admin/v1/events/_search`, aka `AdminService.ListEvents`). This
 * is an INSTANCE-level API, not org-scoped by Zitadel itself -- unlike
 * org-admin.ts's Authorization v2 calls, there is no Zitadel-side tenant
 * boundary here at all. Every protection below is enforced by THIS FILE,
 * exactly like org-admin.ts's own header comment warns: getting the
 * filtering wrong is a real cross-organization data leak (any org's
 * members reading another org's audit trail), not a cosmetic bug.
 *
 * Endpoint path, request filter field names (`resourceOwner`, `from`,
 * `eventTypes`, `aggregateTypes`, `limit`, `asc`), and the response body
 * shape (`events[].editor.userId/displayName`, `events[].aggregate.id/
 * type.localized.localizedMessage/resourceOwner`, `events[].creationDate`,
 * `events[].type.type/localized.localizedMessage`) were fetched directly
 * from zitadel.com/docs (Event API guide + ListEvents reference page) on
 * 2026-08-21, not recalled from training data -- see the Phase 3 task
 * brief's explicit instruction not to guess at this.
 *
 * Permission model (confirmed in review, not defaulted):
 *   - org:admin (or platform_admin) sees EVERY event for the org.
 *   - org:member sees ONLY events where they themselves are the editor
 *     (their own actions within the org) -- narrower than org-admin.ts's
 *     handleListOrgMembers, which lets any member see the full member
 *     list. Audit trail visibility is treated as more sensitive than
 *     membership visibility.
 *   - Anyone who isn't a member of the org at all gets 403, same gate
 *     (`requireOrgMember`) org-admin.ts already uses for reads.
 *
 * Reuses `callZitadelAsService` (service-account, IAM_OWNER -- already
 * sufficient per Zitadel's docs, which call for IAM_OWNER_VIEWER or
 * IAM_OWNER) rather than adding a new Zitadel-side principal, per the
 * task brief's instruction to check existing service-account permissions
 * before requesting anything broader.
 */

interface ZitadelEventLocalized {
  key?: string;
  localizedMessage?: string;
}

interface ZitadelEventTypeRef {
  type?: string;
  localized?: ZitadelEventLocalized;
}

interface ZitadelEvent {
  editor?: {
    userId?: string;
    displayName?: string;
    service?: string;
  };
  aggregate?: {
    id?: string;
    type?: ZitadelEventTypeRef;
    resourceOwner?: string;
  };
  sequence?: number | string;
  creationDate?: string;
  payload?: unknown;
  type?: ZitadelEventTypeRef;
}

export interface OrgAuditLogEntry {
  action: string;
  actionKey?: string;
  target?: string;
  targetId?: string;
  editorUserId?: string;
  editorDisplayName?: string;
  creationDate?: string;
  sequence?: string;
}

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

/** GET /api/orgs/:id/audit-log?limit=&from=&eventTypes=a,b&aggregateTypes=a,b */
export async function handleOrgAuditLog(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string
): Promise<Response> {
  const isAdmin = requireOrgAdmin(ctx, orgId);
  const isMember = isAdmin || requireOrgMember(ctx, orgId);
  if (!isMember) return failure('You are not a member of this organization.', 403);
  const mfaBlock = await requireMfaCompliance(env, ctx, request, orgId);
  if (mfaBlock) return mfaBlock;

  const url = new URL(request.url);
  const rawLimit = Number(url.searchParams.get('limit'));
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, MAX_LIMIT) : DEFAULT_LIMIT;
  const from = url.searchParams.get('from') || undefined;
  const eventTypes = (url.searchParams.get('eventTypes') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const aggregateTypes = (url.searchParams.get('aggregateTypes') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const requestBody: Record<string, unknown> = {
    limit,
    asc: false,
    // Filtering by resourceOwner upstream is a performance/volume
    // optimization only -- per Zitadel's docs this is NOT a security
    // boundary the API enforces itself (the service account is
    // IAM_OWNER, instance-wide), so the response is filtered again
    // below regardless of what comes back here. Defense in depth: never
    // trust that the upstream filter was honored.
    resourceOwner: orgId
  };
  if (from) requestBody.from = from;
  if (eventTypes.length > 0) requestBody.eventTypes = eventTypes;
  if (aggregateTypes.length > 0) requestBody.aggregateTypes = aggregateTypes;

  const result = await callZitadelAsService(env, '/admin/v1/events/_search', 'POST', requestBody);
  if (!result.ok) return result.response;

  const body = result.data as { events?: ZitadelEvent[] };
  const rawEvents = body.events ?? [];

  // Hard security filter: only events actually belonging to this org.
  // This is the check that matters -- everything above is an
  // optimization, this is the boundary.
  const scoped = rawEvents.filter((event) => event.aggregate?.resourceOwner === orgId);

  // org:member (non-admin): narrow further to events "about" the caller
  // themselves. org:admin / platform_admin: no further narrowing.
  //
  // Deliberately keyed off aggregate.id (the event's SUBJECT), not
  // editor.userId (who performed it) -- discovered wrong via real
  // testing, not anticipated up front. Zitadel's own Login UI acts as a
  // service account ("login-client") on the user's behalf for
  // self-service events like password checks, so editor.userId for a
  // normal member's own login is "login-client", never the member's own
  // Zitadel user id. Filtering on editor.userId alone made every
  // org:member's own login history invisible to them, not just
  // other members' -- aggregate.id (the "user" aggregate this event
  // happened to) is the correct subject to compare against ctx.sub.
  // Still also match on editor.userId for the rarer case where the
  // member genuinely IS the editor of something (e.g. they personally
  // triggered an action attributed to their own id directly, not via
  // login-client).
  const visible = isAdmin
    ? scoped
    : scoped.filter((event) => event.aggregate?.id === ctx.sub || event.editor?.userId === ctx.sub);

  const entries: OrgAuditLogEntry[] = visible.map((event) => ({
    action: event.type?.localized?.localizedMessage || event.type?.type || 'Unknown event',
    actionKey: event.type?.type,
    target: event.aggregate?.type?.localized?.localizedMessage || event.aggregate?.type?.type,
    targetId: event.aggregate?.id,
    editorUserId: event.editor?.userId,
    editorDisplayName: event.editor?.displayName,
    creationDate: event.creationDate,
    sequence: event.sequence !== undefined ? String(event.sequence) : undefined
  }));

  return json({ success: true, data: { entries, scope: isAdmin ? 'org' : 'self' } });
}
