import { failure, json } from '../lib/http';
import { getIdentityProvider } from '../identity';
import { reconcileOrphanPersonalOrg } from './org-admin';
import { fetchZitadelMe } from './self-service';
import type { Env, Identity } from '../types';

/**
 * Auto-provision a personal workspace for an identity with ZERO org
 * grants -- runs lazily the first time `GET /api/orgs/mine` sees this,
 * rather than as a step in the OIDC callback/login flow itself, so it
 * doesn't need a new endpoint or any console-side wiring: every page load
 * already calls this endpoint to populate the workspace switcher.
 *
 * Product reasoning (confirmed in review): workspaces are a lightweight
 * logical grouping (see the `organizations` table) with no per-workspace
 * infrastructure/billing cost, so there is no "create your organization"
 * gate and no "create your first project" step either. A brand-new user
 * gets a personal workspace named "My workspace" automatically and lands
 * directly in the product (AI Agent / SQL Editor / Dashboards). The old
 * Aiven-style middle ground (auto-create the org, manual first project)
 * is retired along with the project layer -- see the workspace
 * flattening task prompt.
 *
 * Naming: "My workspace" for every auto-provisioned personal workspace.
 * Display names are freely reusable across customers (Zitadel's own `name`
 * is an opaque placeholder, never customer-visible) and renamable anytime
 * via the existing rename flow -- no lock-in cost to picking this
 * default. Identity does NOT live in the display name: the R1 stable
 * marker (`is_personal` + `personal_email` on the organizations row,
 * migration 0054) ties the row to its human for the orphan self-heal
 * below.
 *
 * Known, accepted risk: this is a plain check-then-create, not guarded by
 * a distributed lock. Two concurrent requests from the same brand-new
 * user (e.g. two browser tabs opened within the same instant on their
 * very first login) could theoretically both observe zero organizations
 * and both create a personal org, leaving the user with two. This is a
 * first-login-only, low-frequency event, and the failure mode is
 * "an extra org to delete or ignore," not data loss or a security
 * issue -- judged not worth a full locking mechanism for that
  * probability/impact combination. Revisit if it's ever observed in
  * practice.
  *
  * Second known case, now HANDLED (not merely accepted): the invite ->
  * delete -> re-invite orphan -- see reconcileOrphanPersonalOrg in
  * org-admin.ts, called below before creation.
  *
  * Third known case, now HANDLED: two concurrent first-login requests
  * racing past the guard above (observed live 2026-10-10 -- two personal
  * orgs created 91ms apart for one re-registered user). Provisioning is
  * serialized per user through org_provision_claims (see
  * migrations-pg/0001_init.sql): the first request to INSERT its user id
  * wins and does the work; losers poll for the winner's organizations
  * row and return it. A claim older than CLAIM_STALE_MS is treated as
  * crashed-holder debris and reclaimed, so a failed provisioner can
  * never wedge a user out of provisioning forever.
  */
const CLAIM_STALE_MS = 120_000;
const CLAIM_POLL_MS = 1_000;
const CLAIM_POLL_ROUNDS = 10;

type OwnOrgRow = {
  id: string;
  display_name: string;
  is_personal: number | null;
  personal_email: string | null;
  created_at: string;
  updated_at: string;
};

async function readOwnOrgRow(env: Env, sub: string): Promise<OwnOrgRow | null> {
  const existingRow = await env.DB.prepare(
    `SELECT id, display_name, is_personal, personal_email, created_at, updated_at FROM organizations WHERE created_by = ? ORDER BY created_at ASC LIMIT 1`
  )
    .bind(sub)
    .first<OwnOrgRow>();
  return existingRow ?? null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Tries to become the single provisioner for this user. True when this
 * caller now holds the claim (fresh INSERT, or a reclaimed stale one);
 * false when another request holds a live claim. Plain check-then-act
 * would reintroduce the race, so the INSERT itself is the arbiter: on a
 * primary-key conflict the database rejects us and we lose, whichever
 * order the SELECTs ran in.
 */
async function tryAcquireProvisionClaim(env: Env, sub: string): Promise<boolean> {
  const now = new Date().toISOString();
  try {
    await env.DB.prepare(`INSERT INTO org_provision_claims (user_id, created_at) VALUES (?, ?)`)
      .bind(sub, now)
      .run();
    return true;
  } catch {
    // Primary-key conflict: a claim row already exists. It may be live
    // (holder working) or debris (holder crashed) -- check its age.
    const held = await env.DB.prepare(`SELECT created_at FROM org_provision_claims WHERE user_id = ?`)
      .bind(sub)
      .first<{ created_at: string }>()
      .catch(() => null);
    if (!held) return false;
    if (Date.now() - Date.parse(held.created_at) < CLAIM_STALE_MS) return false;
    await env.DB.prepare(`DELETE FROM org_provision_claims WHERE user_id = ?`).bind(sub).run().catch(() => null);
    try {
      await env.DB.prepare(`INSERT INTO org_provision_claims (user_id, created_at) VALUES (?, ?)`)
        .bind(sub, new Date().toISOString())
        .run();
      return true;
    } catch {
      return false;
    }
  }
}

async function releaseProvisionClaim(env: Env, sub: string): Promise<void> {
  await env.DB.prepare(`DELETE FROM org_provision_claims WHERE user_id = ?`).bind(sub).run().catch(() => null);
}

async function ensurePersonalOrgForUser(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<{ id: string; name: string; role: string; createdAt: string | null; updatedAt: string | null } | null> {
  // Guard against duplicate creation caused by Zitadel projection lag.
  // After createOrgAndGrantAdmin writes the org to Postgres, Zitadel's own
  // `ListMyUserGrants` projection can take several seconds to reflect the
  // new grant -- longer than the 5-second grant cache TTL in
  // browser-identity.ts. During that window every request that arrives sees
  // ctx.organizations.length === 0 and would call this function, creating a
  // new org each time. Our own Postgres write is synchronous and immediately
  // consistent, so querying it first gives us an authoritative answer:
  // if a row already exists (created_by = this user), Zitadel just hasn't
  // caught up yet -- return the existing org rather than creating another.
  // Provenance for the personal workspace: the verified email lets us
  // name... no -- naming is fixed ("My workspace"); the email feeds the
  // R1 identity marker (personal_email) and the orphan self-heal below.
  // Fetched up front so every early-return path below can also heal the
  // marker on the row it returns.
  let email: string | null = null;
  try {
    if (getIdentityProvider(env).kind === 'zitadel') {
      // The Zitadel "me" endpoint is the caller-token-scoped profile read;
      // the Management-style GET /v2/users/{id} is deliberately not used
      // here because it is not what the existing org-provisioning tests mock.
      const meResult = await fetchZitadelMe(env, request, '/auth/v1/users/me', 'GET');
      if (meResult.ok) {
        const body = meResult.data as { user?: { human?: { email?: { email?: string } } } };
        email = body.user?.human?.email?.email ?? null;
      }
    } else {
      const profile = await getIdentityProvider(env).getUser(env, ctx.sub);
      email = profile?.email ?? null;
    }
  } catch (error) {
    console.error('Could not fetch email for personal workspace provisioning.', error);
  }

  const existingRow = await readOwnOrgRow(env, ctx.sub);

  if (existingRow) {
    return {
      id: existingRow.id,
      name: existingRow.display_name,
      role: 'org:admin',
      createdAt: existingRow.created_at,
      updatedAt: existingRow.updated_at
    };
  }

  // Serialize provisioning per user (see the claim comment above). The
  // loser of the claim polls for the winner's row instead of creating:
  // same optimistic role as the guard above (Zitadel grants lag PG).
  if (!(await tryAcquireProvisionClaim(env, ctx.sub))) {
    for (let i = 0; i < CLAIM_POLL_ROUNDS; i++) {
      await sleep(CLAIM_POLL_MS);
      const winnerRow = await readOwnOrgRow(env, ctx.sub);
      if (winnerRow) {
        return {
          id: winnerRow.id,
          name: winnerRow.display_name,
          role: 'org:admin',
          createdAt: winnerRow.created_at,
          updatedAt: winnerRow.updated_at
        };
      }
    }
    // Winner never materialized a row (it failed or is still slow). Try
    // to take over; if the claim is still live-held, stop gracefully --
    // the next request will retry rather than duplicate.
    if (!(await tryAcquireProvisionClaim(env, ctx.sub))) {
      console.error('Personal-org provisioning still in progress elsewhere; deferring.', { sub: ctx.sub });
      return null;
    }
  }

  try {
    // Re-check under the claim: the previous holder may have finished
    // between our last poll and acquiring the (possibly reclaimed) claim.
    const recheckRow = await readOwnOrgRow(env, ctx.sub);
    if (recheckRow) {
      return {
        id: recheckRow.id,
        name: recheckRow.display_name,
        role: 'org:admin',
        createdAt: recheckRow.created_at,
        updatedAt: recheckRow.updated_at
      };
    }

    // The default personal-workspace name. Shared across users and freely
    // renamable -- identity lives in the R1 marker, not the name.
    const name = 'My workspace';
    const normalizedEmail = email?.trim().toLowerCase() ?? null;

    // Re-invite self-heal before creating: if this email previously owned a
    // personal workspace whose Zitadel user has since been deleted (invite ->
    // accept -> delete -> re-invite leaves exactly this state: zero
    // grants, a stale PG row pointing at the deleted id), adopt that workspace
    // instead of provisioning a duplicate. Requires the verified email, so
    // an email-less caller skips straight to creation.
    if (email && getIdentityProvider(env).kind === 'zitadel') {
      const adopted = await reconcileOrphanPersonalOrg(env, ctx.sub, email);
      if (adopted) {
        // Timestamps live on the repointed PG row, not on the adoption
        // receipt — re-read rather than widening org-admin.ts's type.
        const adoptedRow = await readOwnOrgRow(env, ctx.sub);
        return {
          ...adopted,
          createdAt: adoptedRow?.created_at ?? null,
          updatedAt: adoptedRow?.updated_at ?? null
        };
      }
    }

    const result = await getIdentityProvider(env)
      .createWorkspace(env, {
        name,
        creatorUserId: ctx.sub,
        creatorRole: 'admin',
        isPersonal: true,
        personalEmail: normalizedEmail
      })
      .catch((error) => {
        console.error('Auto-provisioning a personal org failed.', { sub: ctx.sub, error });
        return null;
      });
    if (!result) return null;
    // Zitadel's adapter (createOrgAndGrantAdmin) writes the local row itself;
    // Logto's adapter is identity-only. Upsert keeps both paths idempotent.
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO organizations (id, display_name, created_by, created_at, updated_at, is_personal, personal_email)
       VALUES (?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(id) DO NOTHING`
    )
      .bind(result.id, result.name, ctx.sub, now, now, normalizedEmail)
      .run()
      .catch((error) => {
        console.error('Could not persist personal workspace metadata.', { sub: ctx.sub, error });
      });
    return { id: result.id, name: result.name, role: 'org:admin', createdAt: now, updatedAt: now };
  } finally {
    // Always release, on every path (adopted, created, failed, threw):
    // a leaked claim would serialize all of this user's future
    // provisioning behind polls until CLAIM_STALE_MS expires it.
    await releaseProvisionClaim(env, ctx.sub);
  }
}

/**
 * `GET /api/orgs/mine` — organizations the signed-in user has any grant
 * in, for the org switcher / org list UI. Replaces Clerk's
 * `useOrganizationList()` on the front end (see use-org-list.ts).
 *
 * `ctx.organizations` (populated by `verifyBrowserIdentity`) has the
 * right ids/roles but its `name` field is Zitadel's own org `name`
 * attribute -- which, as of Batch 0 (org name/URL migration), is an
 * opaque placeholder written once at creation, never the customer-chosen
 * display name (see migrations-pg/0001_init.sql's `organizations` table
 * header comment for why: Zitadel enforces `name` uniqueness
 * INSTANCE-WIDE, which must not leak into cross-customer product
 * behavior). This handler overlays the REAL display name from our own
 * Postgres `organizations` table before returning -- that table, not
 * Zitadel, is now the source of truth for what a customer actually sees.
 *
 * Falls back to Zitadel's raw name only for an org with no row in our
 * table yet (shouldn't happen post-backfill, see
 * handleBackfillOrgDisplayNames in org-admin.ts -- but degrading to
 * *something* visible is better than an empty/broken switcher entry for
 * the rare edge case).
 *
 * Zero organizations at all triggers auto-provisioning a personal org
 * (see ensurePersonalOrgForUser above) rather than returning an empty
 * list -- a signed-in user should never be stuck looking at nothing.
 */
export async function handleOrgsMine(env: Env, ctx: Identity, request: Request): Promise<Response> {
  if (!ctx.organizations) return failure('Organization membership is not available for this identity.', 400);

  if (ctx.organizations.length === 0) {
    const created = await ensurePersonalOrgForUser(env, ctx, request);
    return json({ success: true, data: { organizations: created ? [created] : [] } });
  }

  const ids = ctx.organizations.map((org) => org.id);
  const placeholders = ids.map(() => '?').join(', ');
  const rows = await env.DB.prepare(
    `SELECT id, display_name, created_at, updated_at FROM organizations WHERE id IN (${placeholders})`
  )
    .bind(...ids)
    .all<{ id: string; display_name: string; created_at: string; updated_at: string }>();
  const rowById = new Map((rows.results ?? []).map((row) => [row.id, row]));

  // createdAt/updatedAt come from our own table (null when the org has no
  // local row yet — console treats that as "unknown", hiding the time
  // label and sorting the org last).
  const organizations = ctx.organizations.map((org) => ({
    ...org,
    name: rowById.get(org.id)?.display_name ?? org.name,
    createdAt: rowById.get(org.id)?.created_at ?? null,
    updatedAt: rowById.get(org.id)?.updated_at ?? null
  }));

  return json({ success: true, data: { organizations } });
}
