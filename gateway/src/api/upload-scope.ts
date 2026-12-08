import type { Identity } from '../types';

/** Minimal caller identity for upload scoping (org + user only). */
export interface UploadOwner {
  orgId: string;
  sub: string;
}

/**
 * Org ids a caller-owned upload/document row may live under.
 *
 * Knowledge/attachment uploads are written with the *request* org
 * (`agent-files.ts` stores `ctx.orgId` verbatim), which is the personal
 * namespace `user:<sub>` when the upload happens outside a workspace
 * (browser-identity falls back to it) and the workspace id otherwise.
 * Agent reads run under the *workspace* org, so matching only `ctx.orgId`
 * hides personal-scope uploads (empty catalog, empty search, "no data").
 * Widening to both ids is still caller-owned (`user_id = sub` is always
 * kept) — it never leaks another user's rows.
 *
 * Dependency-free (type-only import) so both `src/api/*` and `src/agents/*`
 * can use it without import cycles.
 */
export function uploadOwnerOrgIds(ctx: UploadOwner): [string, string] {
  const personal = `user:${ctx.sub}`;
  return ctx.orgId === personal ? [personal, personal] : [ctx.orgId, personal];
}

/** `org_id IN (?, ?)` fragment for caller-owned upload/document reads. */
export function uploadOwnerOrgFilter(): string {
  return 'org_id IN (?, ?)';
}
