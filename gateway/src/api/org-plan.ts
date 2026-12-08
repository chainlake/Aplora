import { failure, json } from '../lib/http';
import { readOrgMetadataValue, requireOrgMember } from './org-admin';
import type { Env, Identity } from '../types';

/**
 * GET /api/orgs/:id/plan
 *
 * Chainlake has no real billing system yet (confirmed in review -- the
 * first real pass will be Web3-payment-only and is separate, later work,
 * see phase3-zitadel-cutover-and-followups.md's Connected Accounts
 * section for the same "confirm scope before building" pattern applied
 * to a different feature). Until then, an org's plan tier lives as a
 * plain Zitadel org metadata value:
 *
 *   key:   'chainlake_plan'
 *   value: 'free' | 'pro' | 'team'  (anything else, or missing, falls back to 'free')
 *
 * This is deliberately the SAME mechanism `display_name` already uses
 * (see org-admin.ts's syncDisplayNameToZitadel) -- Zitadel's own
 * "Metadata" panel on the org detail page (the one already showing
 * display_name, with its own Edit button) is the manual-override UI for
 * this, no new admin surface needed in Chainlake's own console. An operator can
 * flip a specific org to 'pro' there to test paid-tier gates (right now
 * the only consumer is Organization Settings -> Security's force-MFA
 * toggle, see chainlake-console's OrganizationSecurityCard) without a
 * deploy, exactly mirroring how he already manages other Zitadel-side
 * config today.
 *
 * chainlake-console's `useOrgPlan` hook was deliberately written from
 * the start (see that file's own header comment) so this exact swap --
 * hardcoded stub -> a real read -- wouldn't require touching any of its
 * call sites.
 *
 * Not org-admin gated: which plan an org is on isn't sensitive
 * information (Supabase shows every member the plan badge, not just
 * admins), so this only requires being a member.
 */

const PLAN_METADATA_KEY = 'chainlake_plan';
const KNOWN_PLANS = ['free', 'pro', 'team'] as const;
type OrgPlan = (typeof KNOWN_PLANS)[number];

function isKnownPlan(value: string | null): value is OrgPlan {
  return value !== null && (KNOWN_PLANS as readonly string[]).includes(value);
}

export async function handleGetOrgPlan(env: Env, ctx: Identity, _request: Request, orgId: string): Promise<Response> {
  if (!requireOrgMember(ctx, orgId)) return failure('You are not a member of this organization.', 403);

  const raw = await readOrgMetadataValue(env, orgId, PLAN_METADATA_KEY);
  const plan: OrgPlan = isKnownPlan(raw) ? raw : 'free';
  return json({ success: true, data: { plan } });
}
