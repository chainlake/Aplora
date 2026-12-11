import { failure, json } from '../lib/http';
import {
  zitadelApiEndpoint,
  endpointHeaders,
  type ZitadelApiEndpoint
} from '../auth/browser-identity';
import { sendBrevoEmail } from '../lib/brevo';
import { notifyBestEffort } from '../notifications/write';
import { orgInviteHtml, roleChangedHtml, memberRemovedHtml } from '../lib/email-templates';
import { appBaseUrl } from '../lib/app-url';
import { requireMfaCompliance } from '../auth/mfa-enforcement';
import { requireOrganizationAdmin } from '../auth/organization-admin';
import { checkQuotaExceeded } from './org-billing';
import type { Env, Identity } from '../types';

/**
 * Phase 2 Part B — organization create/rename/member-management, proxied
 * through a Zitadel Service User (`chainlake-gateway-org-admin`, PAT,
 * IAM_OWNER — the broadest available role; no narrower one exists for
 * organization creation specifically, see the decision log). This is a
 * fundamentally different trust model from every other file under
 * src/api/self-service.ts and src/auth/browser-identity.ts: those forward
 * the CALLING USER's own token, so Zitadel enforces their real
 * permissions. This file's calls all run as the service account, which
 * can do FAR more than any individual caller should be able to. Zitadel
 * does not know or care which end user is behind a given request here —
 * it only sees the service account. All per-request authorization
 * (`requireOrgAdmin` / `canCreateOrg` below) is therefore enforced ENTIRELY
 * in this file's own code, not by Zitadel. Getting that check wrong is a
 * cross-organization privilege escalation, not a cosmetic bug — every
 * handler below calls one of those two gates before touching Zitadel, and
 * every gate check trusts `ctx.organizations` (the caller's own,
 * server-verified grant list already resolved by browser-identity.ts's
 * verifyBrowserIdentity — see that file), never any org/role field the
 * client sent in the request body or URL.
 *
 * Three Zitadel API families are involved, with two different transports:
 *   - Organization v2 (`zitadel.org.v2.OrganizationService`) — plain REST
 *     under `/v2/organizations...`, same convention as every other v2 API
 *     already used in this project (User v2, Session v2).
 *   - Authorization v2 (`zitadel.authorization.v2.AuthorizationService`)
 *     — Connect protocol, NOT REST: every call is POST to
 *     `/zitadel.authorization.v2.AuthorizationService/{Method}` with a
 *     required `Connect-Protocol-Version: 1` header, regardless of
 *     whether it's conceptually a create/read/update/delete. This is used
 *     for member management (an "authorization" in this API = a role
 *     assignment on the chainlake-auth Project, which is exactly the
 *     org:admin/org:member grants browser-identity.ts already reads via
 *     the legacy v1 ListMyUserGrants for the calling user's own case).
 *   - Project v2 (`zitadel.project.v2.ProjectService`) — same Connect
 *     protocol as Authorization v2, used ONLY for CreateProjectGrant
 *     inside handleCreateOrg. A brand-new organization doesn't own the
 *     chainlake-auth Project and isn't automatically granted it, and
 *     CreateAuthorization requires one or the other -- discovered as a
 *     real failure in testing (org creation "succeeded" but granting the
 *     creator org:admin failed every time), not something anticipated
 *     up front. callZitadelConnect() is the shared low-level helper both
 *     callZitadelAuthorizationV2() and callZitadelProjectV2() build on.
 *
 * All endpoint paths and request/response shapes below were fetched
 * directly from zitadel.com/docs on 2026-08-21 (AddOrganization,
 * UpdateOrganization, ListAuthorizations, CreateAuthorization,
 * UpdateAuthorization, DeleteAuthorization, User v2 ListUsers), not
 * recalled from training data.
 *
 * NOT implemented in this batch, deliberately: inviting a brand-new user
 * who has no existing Zitadel account. That path needs User v2's
 * AddHumanUser plus getting its email-verification/invite-trigger
 * settings exactly right (get it wrong and either no invite email goes
 * out, or a human account ends up silently pre-verified without ever
 * proving they own that inbox) — that deserves its own confirmation pass
 * rather than being bolted on here under an already-large batch.
 * handleAddOrgMember below only covers inviting an EXISTING Zitadel user
 * by email; the "brand new user" path returns 501 with a clear message
 * instead of attempting something unverified.
 */

function requireServiceAccountPat(env: Env): string {
  if (!env.ZITADEL_SERVICE_ACCOUNT_PAT)
    throw new Error('ZITADEL_SERVICE_ACCOUNT_PAT is not configured.');
  return env.ZITADEL_SERVICE_ACCOUNT_PAT;
}

function requireAuthProjectId(env: Env): string {
  if (!env.ZITADEL_AUTH_PROJECT_ID) throw new Error('ZITADEL_AUTH_PROJECT_ID is not configured.');
  return env.ZITADEL_AUTH_PROJECT_ID;
}

interface ServiceCallResult {
  ok: true;
  data: unknown;
}
interface ServiceCallFailure {
  ok: false;
  response: Response;
}

interface ZitadelErrorBody {
  message?: string;
}

/**
 * Plain REST call authenticated as the service account (Org v2 / User v2
 * families, and -- as of the org-security.ts Management v1 calls -- the
 * legacy Management API too). `extraHeaders` exists specifically for
 * `x-zitadel-orgid`: per zitadel.com/docs' API overview, "The target
 * organization [for the Management API] is determined by the
 * x-zitadel-orgid request header, or falls back to the organization of
 * the authenticated user" -- and the authenticated identity here is
 * always the `chainlake-gateway-org-admin` service account, whose own
 * resource-owner org is the platform org, NOT whichever customer
 * organization a given request is about. Every Management-v1 call in
 * org-security.ts passes this header explicitly; omitting it would
 * silently read/write the platform org's login policy instead of the
 * target org's.
 */
export async function callZitadelAsService(
  env: Env,
  path: string,
  method: string,
  body?: unknown,
  extraHeaders?: Record<string, string>
): Promise<ServiceCallResult | ServiceCallFailure> {
  let endpoint: ZitadelApiEndpoint;
  let pat: string;
  try {
    endpoint = zitadelApiEndpoint(env);
    pat = requireServiceAccountPat(env);
  } catch (error) {
    return {
      ok: false,
      response: failure(error instanceof Error ? error.message : 'Not configured.', 500)
    };
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${endpoint.base}${path}`, {
      method,
      headers: endpointHeaders(endpoint, {
        Authorization: `Bearer ${pat}`,
        'Content-Type': 'application/json',
        ...(extraHeaders ?? {})
      }),
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch (error) {
    console.error('Zitadel service-account request failed.', { path, error });
    return {
      ok: false,
      response: failure('Unable to reach Zitadel right now. Please try again.', 502)
    };
  }

  const text = await upstream.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }

  if (!upstream.ok) {
    const message =
      parsed &&
      typeof parsed === 'object' &&
      typeof (parsed as ZitadelErrorBody).message === 'string'
        ? (parsed as ZitadelErrorBody).message!
        : `Zitadel request failed (${upstream.status}).`;
    // Previously silent -- same bug already found and fixed once in
    // self-service.ts's fetchZitadelMe (that fix didn't cover this
    // separate, parallel helper). Cloudflare's own default error page
    // replaces the response body for 5xx status codes, so the browser's
    // network tab (and its resulting "CORS blocked" red herring, since
    // that replacement response has no CORS headers either) can't be
    // relied on to show `message` -- these pod logs are the only place
    // it survives once it leaves this function.
    console.error('Zitadel service-account request failed.', {
      path,
      status: upstream.status,
      message
    });
    return { ok: false, response: failure(message, upstream.status >= 500 ? 502 : 400) };
  }

  return { ok: true, data: parsed };
}

/** Connect-protocol call authenticated as the service account (Authorization v2 -- member management). */
export async function callZitadelAuthorizationV2(
  env: Env,
  method:
    | 'ListAuthorizations'
    | 'CreateAuthorization'
    | 'UpdateAuthorization'
    | 'DeleteAuthorization',
  body: unknown
): Promise<ServiceCallResult | ServiceCallFailure> {
  return callZitadelConnect(env, 'zitadel.authorization.v2.AuthorizationService', method, body);
}

/**
 * Connect-protocol call authenticated as the service account (Project v2
 * -- used only for CreateProjectGrant, see handleCreateOrg's comment on
 * why: a brand-new organization can't have authorizations created on the
 * chainlake-auth Project until that Project is explicitly shared
 * (granted) to it first -- Zitadel's CreateAuthorization requires the
 * organization to "own the project or have a grant for the project."
 */
async function callZitadelProjectV2(
  env: Env,
  method: 'CreateProjectGrant' | 'ListProjectGrants',
  body: unknown
): Promise<ServiceCallResult | ServiceCallFailure> {
  return callZitadelConnect(env, 'zitadel.project.v2.ProjectService', method, body);
}

async function callZitadelConnect(
  env: Env,
  service: string,
  method: string,
  body: unknown
): Promise<ServiceCallResult | ServiceCallFailure> {
  let endpoint: ZitadelApiEndpoint;
  let pat: string;
  try {
    endpoint = zitadelApiEndpoint(env);
    pat = requireServiceAccountPat(env);
  } catch (error) {
    return {
      ok: false,
      response: failure(error instanceof Error ? error.message : 'Not configured.', 500)
    };
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${endpoint.base}/${service}/${method}`, {
      method: 'POST',
      headers: endpointHeaders(endpoint, {
        Authorization: `Bearer ${pat}`,
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1'
      }),
      body: JSON.stringify(body)
    });
  } catch (error) {
    console.error('Zitadel Connect-protocol request failed.', { service, method, error });
    return {
      ok: false,
      response: failure('Unable to reach Zitadel right now. Please try again.', 502)
    };
  }

  const text = await upstream.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }

  if (!upstream.ok) {
    const message =
      parsed &&
      typeof parsed === 'object' &&
      typeof (parsed as ZitadelErrorBody).message === 'string'
        ? (parsed as ZitadelErrorBody).message!
        : `Zitadel request failed (${upstream.status}).`;
    // Previously silent -- same bug already found and fixed once in
    // self-service.ts's fetchZitadelMe (that fix didn't cover this
    // separate, parallel helper). Cloudflare's own default error page
    // replaces the response body for 5xx status codes, so the browser's
    // network tab (and its resulting "CORS blocked" red herring, since
    // that replacement response has no CORS headers either) can't be
    // relied on to show `message` -- these pod logs are the only place
    // it survives once it leaves this function.
    console.error('Zitadel service-account request failed.', {
      service,
      method,
      status: upstream.status,
      message
    });
    return { ok: false, response: failure(message, upstream.status >= 500 ? 502 : 400) };
  }

  return { ok: true, data: parsed };
}

/**
 * THE authorization gate for every mutating/reading call that targets an
 * EXISTING organization. True only if `ctx` (the real, server-verified
 * caller) is `org:admin` of `targetOrgId` specifically.
 *
 * Per docs/chainlake-permission-model.md §1: the only org-scoped role
 * with administrative powers is `org:admin`. There is no `org:owner`
 * (the creator of a brand-new org is granted `org:admin` directly --
 * see `createOrgAndGrantAdmin` below). There is no platform tier:
 * org admins are the top of the hierarchy.
 */
export function requireOrgAdmin(ctx: Identity, targetOrgId: string): boolean {
  return (ctx.organizations ?? []).some(
    (org) => org.id === targetOrgId && org.role === 'org:admin'
  );
}

/**
 * Read access (list members) is available to any member of the org, not
 * just admins. Exported so org-audit-log.ts (Phase 3 Task 3) can reuse the
 * exact same gate rather than re-deriving org membership from ctx itself
 * -- see that file's header comment for why this matters here.
 */
export function requireOrgMember(ctx: Identity, targetOrgId: string): boolean {
  return (ctx.organizations ?? []).some((org) => org.id === targetOrgId);
}

/**
 * Who may create a brand-new organization: anyone who is already
 * `org:admin` of at least one org, or a user with zero orgs at all
 * (the bootstrap escape hatch below). A user who is only an `org:member`
 * somewhere, or who has no admin standing anywhere, and who already
 * belongs to at least one org, cannot self-service their way into
 * creating an org.
 */
function canCreateOrg(ctx: Identity): boolean {
  const organizations = ctx.organizations ?? [];
  // Bootstrap escape hatch: a user with ZERO organizations at all can
  // always create one, regardless of role. Without this, a brand-new
  // signup who hasn't been invited anywhere yet could never create their
  // first org (every other path here requires ALREADY being org:admin
  // somewhere) -- a genuine dead end, not a security boundary anyone
  // benefits from. Also matters for an existing user who deletes their
  // last/only org (OrganizationDangerZoneCard) or is removed from their
  // only org by its admin -- same zero-org state, same fix needed.
  // This is deliberately a defense-in-depth backstop, not the primary
  // mechanism -- see ensurePersonalOrgForNewIdentity in orgs.ts for the
  // one that actually runs automatically on login.
  if (organizations.length === 0) return true;
  return organizations.some((org) => org.role === 'org:admin');
}

/**
 * POST /api/orgs — create a new organization, then grant the creator
 * org:admin on it (a separate CreateAuthorization call, NOT Zitadel's own
 * `admins`/ORG_OWNER field on AddOrganization -- ORG_OWNER is a
 * Zitadel-console-native admin concept, unrelated to our app's
 * org:admin/org:member roleKeys scheme that browser-identity.ts's
 * pickOrgRole() reads. Using ORG_OWNER here would create an org the
 * creator can administer in the ZITADEL CONSOLE but has no role in within
 * SemaQuery itself -- silently broken for our purposes).
 */
/**
 * Zitadel's AddOrganization/UpdateOrganization both enforce org `name`
 * uniqueness INSTANCE-WIDE (confirmed from zitadel.com/docs: "Name is
 * the unique name of the organization to be created. This must be
 * unique across the instance.") -- not scoped to this platform's own
 * tenants. The raw error text ("Organisation's name or id already taken
 * (V3-DKcYh)") leaks Zitadel's own British spelling and an internal
 * error code to end users, and doesn't explain WHY (a name collision
 * with some other, possibly totally unrelated, customer's organization
 * on this shared instance -- surprising and confusing without that
 * context). Returns a rewritten Response for this specific case, or
 * null if the failure wasn't a name collision (caller should fall back
 * to the original response). This is a stopgap for the error message
 * only; whether org display names should be decoupled from Zitadel's
 * `name` field entirely (so unrelated customers never collide in the
 * first place) is a separate, bigger product decision, not made here.
 */
async function friendlyOrgNameCollisionError(failureResponse: Response): Promise<Response | null> {
  let upstreamMessage = '';
  try {
    const parsed = (await failureResponse.clone().json()) as { error?: { message?: string } };
    upstreamMessage = parsed?.error?.message || '';
  } catch {
    // best-effort
  }
  if (!/already taken|already exists/i.test(upstreamMessage)) return null;
  return failure(
    'An organization with this name already exists on SemaQuery. Try a more specific name.',
    409
  );
}

export type CreateOrgResult =
  | { ok: true; organizationId: string; name: string }
  | { ok: false; response: Response };

/**
 * Core "create an org and grant `userId` org:admin on it" logic, shared by
 * `handleCreateOrg` (the HTTP endpoint) and `ensurePersonalOrgForUser` in
 * orgs.ts (the auto-provision-on-first-login hook) -- extracted so the
 * latter doesn't need to fabricate a fake `Request` object just to reuse
 * this. See handleCreateOrg's own comments (still inline below, on the
 * individual Zitadel calls) for why each step exists; this function's
 * body is unchanged from what handleCreateOrg used to do directly.
 */
/**
 * Composite Zitadel `name`: `{display name}_{organizationId}`. Middle
 * ground proposed in review after seeing a bare orgId in Zitadel's own org
 * list (readable-if-you-already-know-what-you're-looking-for, but not
 * at-a-glance identifiable) -- this stays globally unique on the
 * instance (the orgId suffix guarantees that on its own, regardless of
 * what two different customers each choose as their display name; e.g.
 * two "BSC" orgs become "BSC 387..." and "BSC 412..." -- never collide)
 * while still showing the real name directly in Zitadel's org list, no
 * need to open each row.
 *
 * Called at BOTH creation and rename time (unlike the org-id-only scheme
 * this replaced, where the name field was write-once) -- the display
 * name is embedded in this string, so a rename has to re-sync it, not
 * just the metadata.
 */
const BASE62_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/**
 * Lossless base62 encoding of a decimal numeric string (Zitadel's org
 * ids are Sonyflake ids -- confirmed from a Zitadel maintainer's own
 * GitHub comment: 39-bit timestamp (10ms resolution) + 8-bit sequence +
 * 16-bit machine id, packed into a 64-bit int, rendered in decimal).
 * Shortens an ~18-digit decimal id to ~10 base62 characters WITHOUT
 * losing any information -- this is a straight radix conversion of the
 * exact same integer, not a hash or truncation, so it carries the
 * identical uniqueness guarantee Zitadel's own id already has. No
 * collision risk is introduced beyond what already exists (none, absent
 * a Zitadel-side id-generation bug).
 *
 * Deliberately NOT implemented as truncating the decimal string to its
 * last N digits, and NOT as a short hash -- both were considered and
 * rejected. A Sonyflake id's LOW-ORDER bits are the sequence counter (8
 * bits, cycles every 256 ids within the same 10ms window) and the
 * machine id (16 bits, effectively CONSTANT on this single-node
 * self-hosted instance -- contributes zero entropy at all here). Taking
 * "the last few digits" would be truncating exactly the least
 * informative part of the id, making a collision between two orgs
 * created close together in time a real, not merely theoretical, risk --
 * silently reintroducing the same class of bug this whole scheme exists
 * to prevent, just probabilistically instead of deterministically. A
 * short hash has the identical problem via the birthday paradox (a
 * 6-hex-char/24-bit hash has ~50% collision odds at only ~4-5k total
 * orgs). Full lossless base62 encoding has neither weakness.
 */
function encodeBase62(decimalString: string): string {
  let value = BigInt(decimalString);
  if (value === 0n) return '0';
  let result = '';
  while (value > 0n) {
    result = BASE62_ALPHABET[Number(value % 62n)] + result;
    value /= 62n;
  }
  return result;
}

function composeZitadelName(name: string, organizationId: string): string {
  // Space, not underscore -- Zitadel's own domain-slug derivation turns
  // the space into a hyphen automatically (confirmed via testing: "BSC
  // 387254862871527614" -> "bsc-387254862871527614.auth.example.com"),
  // which reads better in Zitadel's own org list than an underscore does.
  return `${name} ${encodeBase62(organizationId)}`;
}

/**
 * Best-effort write-through so the real display name is also visible
 * DIRECTLY in Zitadel's own admin console -- an explicit review request after
 * noticing every org created since the name/id decoupling shows up as a
 * meaningless UUID there (`3f6ae112-...`), with no way to search for it
 * or tell orgs apart without cross-referencing our own Postgres table.
 * Two writes, both independently best-effort (a failure here doesn't
 * fail org creation/rename, which already succeeded by the time this
 * runs):
 *   1. Zitadel's own `name` field <- composeZitadelName(name, organizationId)
 *      (see that function's own comment).
 *   2. Org metadata (`display_name` key) <- the real name alone, plain
 *      (no orgId suffix), base64-encoded per Zitadel's
 *      SetOrganizationMetadata contract (confirmed from zitadel.com/docs,
 *      not assumed). Shows up natively in the "元数据" panel on the org's
 *      detail page in Zitadel's own console.
 *
 * Deliberately NOT read back from anywhere in this codebase -- our own
 * `organizations` Postgres table remains the sole source of truth for
 * every UI-facing read (GET /api/orgs/mine, the org switcher, etc.).
 * Reading metadata back would mean one extra external Zitadel API call
 * PER ORG on every org-list fetch (metadata isn't included in
 * ListMyUserGrants/ListOrganizations responses); this stays a one-way,
 * write-only convenience for admins looking directly at Zitadel's
 * console, not part of the app's own read path.
 */
async function syncDisplayNameToZitadel(
  env: Env,
  organizationId: string,
  name: string
): Promise<void> {
  const renameResult = await callZitadelAsService(
    env,
    `/v2/organizations/${encodeURIComponent(organizationId)}`,
    'POST',
    {
      name: composeZitadelName(name, organizationId)
    }
  );
  if (!renameResult.ok) {
    console.error("Could not sync composite name into Zitadel's own name field.", {
      organizationId
    });
  }

  const metadataResult = await callZitadelAsService(
    env,
    `/v2/organizations/${encodeURIComponent(organizationId)}/metadata`,
    'POST',
    { metadata: [{ key: 'display_name', value: Buffer.from(name, 'utf-8').toString('base64') }] }
  );
  if (!metadataResult.ok) {
    console.error('Could not sync display name into Zitadel org metadata.', { organizationId });
  }
}

/**
 * Generic single-key org metadata writer -- used by scripts/
 * `cleanup-test-data.ts` and the display_name sync above, which share
 * this base64-encode + POST dance. Best-effort by design.
 *
 * `value: null` removes the key -- confirmed from zitadel.com/docs'
 * SetOrganizationMetadata page: "To remove existing metadata entries,
 * pass an empty metadata value."
 */
export async function setOrgMetadataValue(
  env: Env,
  organizationId: string,
  key: string,
  value: string | null
): Promise<void> {
  const result = await callZitadelAsService(
    env,
    `/v2/organizations/${encodeURIComponent(organizationId)}/metadata`,
    'POST',
    {
      metadata: [
        { key, value: value === null ? '' : Buffer.from(value, 'utf-8').toString('base64') }
      ]
    }
  );
  if (!result.ok) {
    console.error('Could not write org metadata value.', {
      organizationId,
      key,
      removing: value === null
    });
  }
}

/**
 * Reads a single org metadata value by key (e.g. the `chainlake_plan`
 * key org-plan.ts reads), decoding Zitadel's base64-encoded value back
 * to plain text. Returns null if the key doesn't exist or the read
 * fails -- callers decide their own fallback, this function doesn't
 * default to anything itself.
 *
 * Fetches ALL of the org's metadata (empty search body) and filters
 * client-side by key, rather than using ListOrganizationMetadata's
 * `filters` request param -- same reasoning as
 * listOrgMemberUserIds/getAuthorizationUserId above: the exact
 * `key_filter` request shape isn't confirmed against a real response
 * (zitadel.com/docs' example only shows `filters?: array<key_filter>`
 * with no schema for key_filter itself), and an org's metadata list is
 * tiny (a handful of keys at most), so paying for an unfiltered fetch
 * costs nothing here -- exactly the tradeoff that was already correct
 * for the two ListAuthorizations helpers.
 *
 * UNVERIFIED: whether ListOrganizationMetadata's response `value` is
 * base64-encoded the same way SetOrganizationMetadata's request `value`
 * is (both are the same proto `bytes` field -- grpc-gateway's JSON
 * mapping base64-encodes `bytes` fields in both directions by
 * convention, so this should hold, but hasn't been confirmed against a
 * live response yet). If a read value comes back garbled/wrong, check
 * this decode step first.
 */
export async function readOrgMetadataValue(
  env: Env,
  orgId: string,
  key: string
): Promise<string | null> {
  const result = await callZitadelAsService(
    env,
    `/v2/organizations/${encodeURIComponent(orgId)}/metadata/search`,
    'POST',
    {}
  );
  if (!result.ok) return null;
  const body = result.data as { metadata?: Array<{ key?: string; value?: string }> };
  const match = (body.metadata ?? []).find((entry) => entry.key === key);
  if (!match?.value) return null;
  try {
    return Buffer.from(match.value, 'base64').toString('utf-8');
  } catch {
    return null;
  }
}

/**
 * Checks whether `name` (case/whitespace-insensitive) collides with an
 * org the given user is ALREADY a member of. Not a Zitadel-level check
 * (that instance-wide constraint is exactly what composeZitadelName/the
 * opaque-name scheme exists to route around) -- this is a narrower,
 * purely product-level safeguard: found via real testing that the same
 * person could accidentally create several of their own orgs with the
 * identical name ("BSC" x3), which is pure footgun with no upside for
 * that person, unlike the cross-customer case this whole scheme was
 * built to allow. Matches Supabase's own message ("You are already a
 * member of an organization named 'X'. Please choose a different name")
 * -- scoped to membership, not just admin/ownership, so it also catches
 * "you're already a MEMBER of an org with this name" (the scenario flagged in review
 * : joining someone else's identically-named org).
 */
async function findOwnOrgNameCollision(
  env: Env,
  ctx: Identity,
  name: string,
  excludeOrgId?: string
): Promise<string | null> {
  const memberOrgIds = (ctx.organizations ?? [])
    .map((org) => org.id)
    .filter((id) => id !== excludeOrgId);
  if (memberOrgIds.length === 0) return null;
  const placeholders = memberOrgIds.map(() => '?').join(', ');
  const rows = await env.DB.prepare(
    `SELECT display_name FROM organizations WHERE id IN (${placeholders})`
  )
    .bind(...memberOrgIds)
    .all<{ display_name: string }>();
  const normalized = name.trim().toLowerCase();
  const collision = (rows.results ?? []).find(
    (row) => row.display_name.trim().toLowerCase() === normalized
  );
  return collision?.display_name ?? null;
}

export async function createOrgAndGrantAdmin(
  env: Env,
  userId: string,
  name: string,
  opts?: { isPersonal?: boolean; personalEmail?: string | null }
): Promise<CreateOrgResult> {
  // Gateway-native providers (better-auth) keep orgs in Postgres — no
  // IdP round trip. Delegate to the provider's DB-backed implementation,
  // which grants the creator org:admin, same as the Zitadel path below.
  const { getIdentityProvider } = await import('../identity');
  if (getIdentityProvider(env).kind !== 'zitadel') {
    try {
      const created = await getIdentityProvider(env).createWorkspace(env, {
        name,
        creatorUserId: userId,
        creatorRole: 'admin',
        isPersonal: opts?.isPersonal,
        personalEmail: opts?.personalEmail ?? null
      });
      return { ok: true, organizationId: created.id, name: created.name };
    } catch (error) {
      console.error('Gateway-native org creation failed.', { userId, error });
      return { ok: false, response: failure('Could not create the workspace.', 500) };
    }
  }
  // Zitadel's own `name` attribute on the org object is set to an opaque
  // placeholder, NEVER the customer-chosen display name -- see the
  // `organizations` table's header comment in migrations-pg/0001_init.sql
  // for why (Zitadel enforces `name` uniqueness INSTANCE-WIDE, an
  // implementation detail that must not leak into cross-customer product
  // behavior; found via real testing when two unrelated customers' orgs
  // collided on a common name). The real, freely-reusable-across-customers
  // display name is written to our own `organizations` table below,
  // immediately after Zitadel confirms the new org id.
  const zitadelPlaceholderName = crypto.randomUUID();
  const createResult = await callZitadelAsService(env, '/v2/organizations', 'POST', {
    name: zitadelPlaceholderName
  });
  if (!createResult.ok) {
    // Still checked defensively -- two random UUIDs colliding is
    // effectively impossible, but if Zitadel ever surfaces this error for
    // some unrelated reason, still worth translating rather than leaking.
    const friendly = await friendlyOrgNameCollisionError(createResult.response);
    return { ok: false, response: friendly ?? createResult.response };
  }
  const created = createResult.data as { organizationId?: string };
  const organizationId = created.organizationId;
  if (!organizationId)
    return { ok: false, response: failure('Zitadel did not return an organization id.', 502) };

  // Best-effort, non-blocking for the actual creation flow -- see the
  // function's own doc comment for what this does and why it's separate
  // from the Postgres write below (which remains the real source of
  // truth this app reads from).
  await syncDisplayNameToZitadel(env, organizationId, name);

  const now = new Date().toISOString();
  // R1 (workspace flattening): auto-provisioned personal workspaces carry
  // the stable is_personal/personal_email marker so the orphan self-heal
  // below can find them by identity instead of by display name ("My
  // workspace" is shared across users and freely renamable). Manually
  // created orgs (handleCreateOrg) leave both unset.
  await env.DB.prepare(
    `INSERT INTO organizations (id, display_name, created_by, created_at, updated_at, is_personal, personal_email) VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      organizationId,
      name,
      userId,
      now,
      now,
      opts?.isPersonal ? 1 : 0,
      opts?.personalEmail ?? null
    )
    .run();

  let projectId: string;
  try {
    projectId = requireAuthProjectId(env);
  } catch (error) {
    // The org itself was created successfully at this point -- report the
    // partial-success state honestly rather than a blanket failure that
    // would suggest nothing happened.
    console.error('ZITADEL_AUTH_PROJECT_ID missing after org creation succeeded.', error);
    return {
      ok: false,
      response: failure(
        `Organization created (id: ${organizationId}) but could not grant you org:admin -- server misconfiguration. Contact support with this organization id.`,
        500
      )
    };
  }

  // A brand-new organization has no relationship to the chainlake-auth
  // Project yet -- it neither owns it nor has been granted it. Zitadel's
  // CreateAuthorization requires one or the other ("the organization must
  // either own the project or have a grant for the project"), so without
  // this step every self-service org creation would succeed at creating
  // the org but then fail to grant the creator their first role --
  // confirmed as the real cause of exactly that failure in testing, not
  // a guess. CreateProjectGrant shares BOTH org-scoped roles (not just
  // org:admin) so the new org can also grant org:member to teammates
  // later without hitting the same problem a second time.
  const grantProjectResult = await callZitadelProjectV2(env, 'CreateProjectGrant', {
    projectId,
    grantedOrganizationId: organizationId,
    roleKeys: ['org:admin', 'org:member']
  });
  if (!grantProjectResult.ok) {
    let upstreamMessage = 'Unknown error.';
    try {
      const parsed = (await grantProjectResult.response.clone().json()) as {
        error?: { message?: string };
      };
      upstreamMessage = parsed?.error?.message || upstreamMessage;
    } catch {
      // best-effort
    }
    console.error('Org created but chainlake-auth project grant failed.', {
      organizationId,
      upstreamMessage
    });
    return {
      ok: false,
      response: failure(
        `Organization created (id: ${organizationId}) but could not set up its permissions: ${upstreamMessage}`,
        500
      )
    };
  }

  const grantResult = await callZitadelAuthorizationV2(env, 'CreateAuthorization', {
    userId,
    projectId,
    organizationId,
    // docs/chainlake-permission-model.md §1: the creator becomes the
    // org's first (and, until they invite more admins, sole) org:admin.
    // There is no "owner" role -- org:admin IS the role with full
    // administrative rights (members, settings, audit) over their org.
    roleKeys: ['org:admin']
  });
  if (!grantResult.ok) {
    // Surface the real upstream message instead of a hand-written generic
    // one -- exactly the "don't swallow the diagnostic" mistake flagged
    // (and fixed) repeatedly elsewhere in this project's history, made
    // again here on the first pass. grantResult.response is a Response
    // already built by failure(); read it back out rather than
    // discarding it.
    let upstreamMessage = 'Unknown error.';
    try {
      const parsed = (await grantResult.response.clone().json()) as {
        error?: { message?: string };
      };
      upstreamMessage = parsed?.error?.message || upstreamMessage;
    } catch {
      // best-effort; fall through with the generic message
    }
    console.error('Org created but org:admin grant failed.', {
      organizationId,
      sub: userId,
      upstreamMessage
    });
    return {
      ok: false,
      response: failure(
        `Organization created (id: ${organizationId}) but could not grant you org:admin: ${upstreamMessage}`,
        500
      )
    };
  }

  return { ok: true, organizationId, name };
}

export interface OrphanPersonalOrgAdoption {
  id: string;
  name: string;
  role: 'org:admin';
}

/**
 * Self-heal for the invite -> delete -> re-invite orphan case (observed
 * live 2026-10-10, not theorized): a user accepts an invite and logs into
 * the console, which auto-provisions their personal org AND grants them
 * org:admin via createOrgAndGrantAdmin above. If that Zitadel user is
 * then deleted (admin cleanup, re-invite retry) and recreated under a NEW
 * user id for the same email address, the grants die with the old user
 * (Zitadel cascades authorizations on user deletion) while our Postgres
 * `organizations` row survives -- still pointing `created_by` at the
 * deleted id. The recreated user then has zero grants: project creation
 * 403s with "Organization administrator access required.", and worse,
 * the next `GET /api/orgs/mine` would provision a SECOND personal org
 * (the `created_by = sub` guard in ensurePersonalOrgForUser can't match
 * the stale row), leaving a duplicate.
 *
 * Called from ensurePersonalOrgForUser (orgs.ts) only when the caller
 * has zero Zitadel grants AND no PG row of their own -- i.e. exactly the
 * state a recreated user lands in. Returns the adopted org, or null to
 * fall through to normal creation. Every refusal below fails CLOSED
 * (returns null / skips the row): adoption must never hand an org to
 * someone who isn't provably its returning owner.
 *
 * A row is adoptable only if ALL of these hold:
 *   1. It is provably THIS human's personal workspace -- either the
 *      stable R1 marker matches (`is_personal = 1 AND personal_email =
 *      current caller's normalized email`, set at auto-provision time
 *      and independent of the freely-renamable display name) or, for
 *      pre-marker rows provisioned before Batch 1, its display name is
 *      exactly `{email}'s Org` for the CURRENT caller's verified email.
 *      Either match ties the row to the same human, not just any stale
 *      row.
 *   2. Its `created_by` user is provably DELETED in Zitadel (GET
 *      /v2/users/{id} 404s with a not-found message). A live creator
 *      means the row is someone else's -- hands off. Any other lookup
 *      outcome (network error, unexpected message) also skips: without
 *      positive proof of deletion we must not reassign.
 *   3. The org has NO other authorizations on the chainlake-auth
 *      project (checked via the same ListAuthorizations + client-side
 *      filter as listOrgMemberUserIds). If teammates were invited
 *      before the creator was deleted, ownership is ambiguous and a
 *      human (not this function) should decide.
 *
 * Adoption itself mirrors createOrgAndGrantAdmin's grant steps: ensure
 * the chainlake-auth project grant exists for the org (it usually does
 * -- it outlives the user deletion -- but the PG row can also predate a
 * failed grant), then CreateAuthorization org:admin for the new user id,
 * then repoint the PG row's `created_by` so future lookups resolve.
 */
export async function reconcileOrphanPersonalOrg(
  env: Env,
  userId: string,
  email: string
): Promise<OrphanPersonalOrgAdoption | null> {
  // R1 marker match (identity, not display name): ties a row to this
  // human's personal workspace. Legacy `{email}'s Org` rows are gone
  // (cleanup Batch 3 deleted them), so there is no name fallback.
  const normalizedEmail = email.trim().toLowerCase();

  let projectId: string;
  try {
    projectId = requireAuthProjectId(env);
  } catch (error) {
    console.error('Orphan-org reconciliation skipped: auth project id not configured.', error);
    return null;
  }

  type CandidateRow = { id: string; display_name: string; created_by: string };
  let marked: { results?: CandidateRow[] };
  try {
    marked = await env.DB.prepare(
      `SELECT id, display_name, created_by FROM organizations WHERE is_personal = 1 AND personal_email = ? AND created_by != ? ORDER BY created_at ASC`
    )
      .bind(normalizedEmail, userId)
      .all<CandidateRow>();
  } catch (error) {
    console.error('Orphan-org reconciliation: marker lookup unavailable, skipping.', error);
    return null;
  }
  const candidates = (marked.results ?? []).filter((row) => row.created_by !== userId);
  if (candidates.length === 0) return null;

  for (const row of candidates) {
    // 1. The recorded creator must be provably deleted. A live creator
    //    means this row belongs to someone else (e.g. two different
    //    people sharing nothing but coincidence can't happen here
    //    because the name match already ties the row to this email --
    //    but a re-created-then-restored account, or an admin
    //    recreate-then-undo sequence, would look exactly like this and
    //    must not be stolen).
    const creator = await callZitadelAsService(
      env,
      `/v2/users/${encodeURIComponent(row.created_by)}`,
      'GET'
    );
    if (creator.ok) {
      console.error('Orphan-org reconciliation skipped: creator still exists.', {
        organizationId: row.id,
        createdBy: row.created_by
      });
      continue;
    }
    let creatorMessage = '';
    try {
      const parsed = (await creator.response.json()) as { error?: { message?: string } };
      creatorMessage = parsed?.error?.message ?? '';
    } catch {
      // best-effort; an unreadable body is not proof of deletion
    }
    // Zitadel's user lookup for a deleted id 404s with e.g. "User could
    // not be found (QUERY-Dfbg2)." -- match the "not ... found" family
    // loosely (wording varies across API versions), anything else is not
    // proof of deletion.
    if (!/not(\s+\w+)?\s+found|does not exist/i.test(creatorMessage)) {
      console.error('Orphan-org reconciliation skipped: creator lookup inconclusive.', {
        organizationId: row.id,
        createdBy: row.created_by,
        upstreamMessage: creatorMessage
      });
      continue;
    }

    // 2. Nobody else may hold a grant in this org -- adoption must not
    //    leapfrog real members.
    const members = await listOrgMemberUserIds(env, row.id);
    if (members.length > 0) {
      console.error('Orphan-org reconciliation skipped: org still has members.', {
        organizationId: row.id,
        memberCount: members.length
      });
      continue;
    }

    // 3. The project grant usually survives the user deletion (it is
    //    org-scoped, not user-scoped), but the PG row can also predate
    //    a failed grant -- ensure it before authorizing, same roleKeys
    //    as the creation path so teammates can be added later.
    const grantsResult = await callZitadelProjectV2(env, 'ListProjectGrants', {
      projectId,
      pagination: { limit: 100 }
    });
    if (!grantsResult.ok) {
      console.error('Orphan-org reconciliation skipped: could not list project grants.', {
        organizationId: row.id
      });
      continue;
    }
    const grantsBody = grantsResult.data as {
      projectGrants?: Array<{
        grantedOrganizationId?: string;
        grantedOrganization?: { id?: string };
        organizationId?: string;
        state?: string;
      }>;
    };
    const hasActiveGrant = (grantsBody.projectGrants ?? []).some((grant) => {
      const grantedOrg =
        grant.grantedOrganizationId ?? grant.grantedOrganization?.id ?? grant.organizationId;
      if (grantedOrg !== row.id) return false;
      return grant.state === undefined || /ACTIVE/.test(grant.state);
    });
    if (!hasActiveGrant) {
      const grantResult = await callZitadelProjectV2(env, 'CreateProjectGrant', {
        projectId,
        grantedOrganizationId: row.id,
        roleKeys: ['org:admin', 'org:member']
      });
      if (!grantResult.ok) {
        console.error('Orphan-org reconciliation skipped: project grant repair failed.', {
          organizationId: row.id
        });
        continue;
      }
    }

    // 4. Grant the recreated user org:admin, then repoint the PG row so
    //    the created_by guard and future audits resolve to the live id.
    const authResult = await callZitadelAuthorizationV2(env, 'CreateAuthorization', {
      userId,
      projectId,
      organizationId: row.id,
      roleKeys: ['org:admin']
    });
    if (!authResult.ok) {
      console.error('Orphan-org reconciliation skipped: org:admin grant failed.', {
        organizationId: row.id,
        sub: userId
      });
      continue;
    }
    const now = new Date().toISOString();
    // Repoint the row AND stamp the R1 marker: this is the recreated
    // user's personal workspace going forward, regardless of what its
    // display name says.
    await env.DB.prepare(
      `UPDATE organizations SET created_by = ?, is_personal = 1, personal_email = ?, updated_at = ? WHERE id = ?`
    )
      .bind(userId, normalizedEmail, now, row.id)
      .run();
    console.log('Orphan personal org adopted after user re-creation.', {
      organizationId: row.id,
      previousCreatedBy: row.created_by,
      sub: userId
    });
    return { id: row.id, name: row.display_name, role: 'org:admin' };
  }

  return null;
}

export async function handleCreateOrg(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  if (!canCreateOrg(ctx))
    return failure('You do not have permission to create an organization.', 403);

  let body: { name?: unknown };
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return failure('name is required.', 400);

  const collision = await findOwnOrgNameCollision(env, ctx, name);
  if (collision) {
    return failure(
      `You are already a member of an organization named "${collision}". Please choose a different name.`,
      409
    );
  }

  const result = await createOrgAndGrantAdmin(env, ctx.sub, name);
  if (!result.ok) return result.response;
  return json({
    success: true,
    data: { organizationId: result.organizationId, name: result.name }
  });
}

/** PATCH /api/orgs/:id — rename. */
export async function handleUpdateOrg(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string
): Promise<Response> {
  if (!requireOrgAdmin(ctx, orgId))
    return failure('You are not an admin of this organization.', 403);

  let body: { name?: unknown };
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return failure('name is required.', 400);

  const collision = await findOwnOrgNameCollision(env, ctx, name, orgId);
  if (collision) {
    return failure(
      `You are already a member of an organization named "${collision}". Please choose a different name.`,
      409
    );
  }

  // Renames touch our own `organizations` table for the AUTHORITATIVE
  // value, AND resync Zitadel's own `name` field below via
  // syncDisplayNameToZitadel -- unlike the earlier orgId-only scheme,
  // Zitadel's `name` now embeds the display name itself
  // (composeZitadelName: `{name}_{organizationId}`), so a rename has to
  // update it there too, not just the metadata.
  const now = new Date().toISOString();
  const result = await env.DB.prepare(
    `UPDATE organizations SET display_name = ?, updated_at = ? WHERE id = ?`
  )
    .bind(name, now, orgId)
    .run();
  if (result.meta.changes === 0) {
    // A pre-Batch-0 org that hasn't been backfilled yet (see
    // handleBackfillOrgDisplayNames) wouldn't have a row here -- surface
    // this honestly rather than silently no-op-ing.
    return failure(
      'This organization has not been migrated to the new naming system yet. Contact support.',
      409
    );
  }

  await syncDisplayNameToZitadel(env, orgId, name);

  return json({ success: true, data: { organizationId: orgId, name } });
}

/**
 * DELETE /api/orgs/:id — permanent, immediate deletion. Endpoint path,
 * method, required permission (`org.delete`), and response shape
 * (`{ deletionDate }`) fetched directly from zitadel.com/docs on
 * 2026-08-21, not recalled from training data, per this project's
 * standing rule.
 *
 * Deliberately no soft-delete/grace-period step on our side (unlike
 * account-deletion.ts's 30-day buffer for a user deleting their OWN
 * account) -- confirmed in review this is the desired behavior for
 * organizations, and it matches how Zitadel itself behaves here as of
 * v2.37.0+: deleted organizations are no longer archived, they are fully
 * and immediately deleted (users, projects, and grants to/from the org
 * all go with it). The service account's existing IAM_OWNER role already
 * covers `org.delete` -- same as every other org-admin.ts call, no new
 * Zitadel-side permission needed.
 */
export async function handleDeleteOrg(
  env: Env,
  ctx: Identity,
  _request: Request,
  orgId: string
): Promise<Response> {
  // docs §1: with no owner role left, deleting the org is an org:admin
  // action, same as every other org-management operation. Any org:admin
  // of the org can delete it -- there is no higher-tier role that
  // protects the org from its own admins.
  if (!requireOrgAdmin(ctx, orgId))
    return failure('You are not an admin of this organization.', 403);

  const result = await callZitadelAsService(
    env,
    `/v2/organizations/${encodeURIComponent(orgId)}`,
    'DELETE'
  );
  if (!result.ok) return result.response;

  // Workspace flattening (Batch 3): cascade-delete every org-scoped row in
  // our own Postgres. Deleting the Zitadel org above revokes all access,
  // but without this the workspace's data (threads, dashboards, queries,
  // connections, models, folders, permissions, uploads, provider configs,
  // notifications, ...) would linger forever, and a re-provisioned org
  // reusing nothing would still inherit stale rows on name collision.
  //
  // Order is children-before-parents where no ON DELETE CASCADE/SET NULL
  // covers the edge (see migrations-pg/0001_init.sql FK list); everywhere
  // else the DB's own FK actions do the work. Only org_id/id-keyed
  // DELETEs -- no project_id references, so this survives the Batch 5
  // column drops unchanged. Runs AFTER the Zitadel delete (matching the
  // pre-existing order): a cascade failure is logged loudly and surfaced
  // as a 500 with the org id so an operator can reconcile, and the data
  // is no worse off than before this batch (orphaned but inaccessible).
  try {
    await cascadeDeleteOrgData(env, orgId);
  } catch (error) {
    console.error('Organization deleted in Zitadel but Postgres cascade failed.', {
      orgId,
      error: error instanceof Error ? error.message : String(error)
    });
    const body = result.data as { deletionDate?: string };
    return json(
      {
        success: false,
        error: {
          message: `Organization deleted, but cleaning up its data failed (org id: ${orgId}). Contact support.`
        },
        data: { organizationId: orgId, deletionDate: body.deletionDate }
      },
      500
    );
  }

  const body = result.data as { deletionDate?: string };
  return json({ success: true, data: { organizationId: orgId, deletionDate: body.deletionDate } });
}

/**
 * Delete every row our Postgres holds for an org (see handleDeleteOrg).
 * Exported for tests. Tables are ordered children-before-parents; FK
 * CASCADE/SET NULL handles the rest (agent_messages/tool_calls/invocations/
 * shares via agent_threads; dashboard_charts/reports/versions/
 * variables via dashboards; dashboard_charts.chart_id via charts;
 * document_chunks via documents; notification_recipients via notifications;
 * org_provider_models/tenant_provider_credentials via org_providers;
 * project_members via projects). thread_items has no FK -- deleted
 * explicitly by org_id alongside the rest.
 */
export async function cascadeDeleteOrgData(env: Env, orgId: string): Promise<void> {
  const byOrg = [
    'dashboard_folders',
    'dashboards',
    'charts',
    'queries',
    'thread_items',
    'agent_threads',
    'data_connections',
    'saved_queries',
    'semantic_models',
    'metrics',
    'documents',
    'agent_uploads',
    'resource_permissions',
    'scope_promotion_requests',
    'permission_audit_log',
    'notifications',
    'org_providers',
    'projects'
  ];
  // dashboard_versions has neither an org_id column nor a dashboards FK
  // in either database -- delete via the parent rows BEFORE the dashboards
  // rows below disappear.
  await env.DB.prepare(
    'DELETE FROM dashboard_versions WHERE dashboard_id IN (SELECT id FROM dashboards WHERE org_id = ?)'
  )
    .bind(orgId)
    .run();
  for (const table of byOrg) {
    try {
      await env.DB.prepare(`DELETE FROM ${table} WHERE org_id = ?`).bind(orgId).run();
    } catch (error) {
      // A table that doesn't exist in this database has no rows to
      // delete -- treat as a no-op (sqlite/dev lags the pg rollup for a
      // few tables, e.g. notifications). Anything else (permissions,
      // connection loss) is real and must abort loudly.
      const message = error instanceof Error ? error.message : String(error);
      if (/no such table|does not exist|undefined_table|42P01/i.test(message)) continue;
      throw error;
    }
  }
  // Odd one out: keyed by organization_id, not org_id.
  // Odd one out: keyed by organization_id, not org_id.
  await env.DB.prepare('DELETE FROM ai_organization_model_settings WHERE organization_id = ?')
    .bind(orgId)
    .run();
  await env.DB.prepare('DELETE FROM organizations WHERE id = ?').bind(orgId).run();
}

interface ZitadelAuthorization {
  id?: string;
  organization?: { id?: string };
  project?: { id?: string };
  user?: { id?: string; preferredLoginName?: string; displayName?: string; avatarUrl?: string };
  roles?: Array<{ key?: string }>;
}

function reshapeMember(authorization: ZitadelAuthorization) {
  const roleKeys = (authorization.roles ?? []).map((role) => role.key).filter(Boolean);
  return {
    // The authorization's OWN id -- required by UpdateAuthorization/
    // DeleteAuthorization, NOT the Zitadel user id. handleUpdateOrgMember/
    // handleRemoveOrgMember below take this value as :memberId.
    authorizationId: authorization.id,
    userId: authorization.user?.id,
    loginName: authorization.user?.preferredLoginName,
    displayName: authorization.user?.displayName,
    avatarUrl: authorization.user?.avatarUrl,
    // Precedence order matches browser-identity.ts's pickOrgRole() for the
    // same reason -- array order isn't guaranteed to reflect intent, so
    // pick deterministically rather than trusting roleKeys[0]. The only
    // two org roles are `org:admin` and `org:member`.
    role: roleKeys.includes('org:admin') ? 'org:admin' : 'org:member'
  };
}

/**
 * Resolves every member's Zitadel user id for an org -- shared by
 * handleListOrgMembers (below) and notifications.ts (org-wide broadcast
 * recipients, e.g. the force-MFA-changed notification). Factored out
 * rather than duplicated: it's the exact same ListAuthorizations +
 * client-side filter dance, and any future fix to that dance (see the
 * comment on handleListOrgMembers) should only need to happen once.
 *
 * `roleFilter` (added for Phase 2 trigger 4.11, permission-promotion
 * requests -- those only go to admins, not every member) narrows the
 * result to members holding ANY of the given role keys. Accepts an array
 * (not a single role) so a caller can ask for "everyone who can approve a
 * promotion request" in one call instead of two separate lookups merged
 * by hand. Omit it for the original "every member" behavior
 * org-security.ts's force-MFA broadcast relies on. Per docs §1 the
 * only meaningful filter is `['org:admin']`; `['org:member']` and
 * `['org:admin', 'org:member']` are still accepted as input shapes
 * (no error) but `org:member` has no special meaning at the recipient
 * level (they receive the same notifications as any other member when
 * the filter is omitted).
 */
export async function listOrgMemberUserIds(
  env: Env,
  orgId: string,
  roleFilter?: string[]
): Promise<string[]> {
  let projectId: string;
  try {
    projectId = requireAuthProjectId(env);
  } catch {
    return [];
  }
  const result = await callZitadelAuthorizationV2(env, 'ListAuthorizations', {
    pagination: { limit: 1000 }
  });
  if (!result.ok) return [];
  const body = result.data as { authorizations?: ZitadelAuthorization[] };
  const userIds = (body.authorizations ?? [])
    .filter(
      (authorization) =>
        authorization.organization?.id === orgId && authorization.project?.id === projectId
    )
    .filter(
      (authorization) =>
        !roleFilter ||
        (authorization.roles ?? []).some((role) => role.key && roleFilter.includes(role.key))
    )
    .map((authorization) => authorization.user?.id)
    .filter((id): id is string => Boolean(id));
  // De-duplicate -- a user can hold more than one authorization row in
  // the same org (e.g. mid-role-change), and a broadcast
  // recipient list must not contain the same user id twice (would
  // violate notification_recipients_uniq).
  return Array.from(new Set(userIds));
}

/**
 * Resolves the Zitadel user id behind a single authorization row (an
 * authorizationId, NOT a userId -- see reshapeMember's comment on why
 * those two ids are different in this codebase). Used by notifications.ts
 * to know WHO to notify after handleUpdateOrgMember/handleRemoveOrgMember,
 * which only receive the authorizationId from the URL. Reuses the same
 * ListAuthorizations + client-side filter as listOrgMemberUserIds rather
 * than guessing at a GetAuthorization-by-id endpoint that hasn't been
 * verified against zitadel.com/docs.
 */
export async function getAuthorizationUserId(
  env: Env,
  orgId: string,
  authorizationId: string
): Promise<string | null> {
  let projectId: string;
  try {
    projectId = requireAuthProjectId(env);
  } catch {
    return null;
  }
  const result = await callZitadelAuthorizationV2(env, 'ListAuthorizations', {
    pagination: { limit: 1000 }
  });
  if (!result.ok) return null;
  const body = result.data as { authorizations?: ZitadelAuthorization[] };
  const match = (body.authorizations ?? []).find(
    (authorization) =>
      authorization.id === authorizationId &&
      authorization.organization?.id === orgId &&
      authorization.project?.id === projectId
  );
  return match?.user?.id ?? null;
}

/** GET /api/orgs/:id/members */
export async function handleListOrgMembers(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string
): Promise<Response> {
  if (!requireOrgMember(ctx, orgId))
    return failure('You are not a member of this organization.', 403);
  // Server-side MFA enforcement -- closes the gap where the console's
  // own UI wall (OrganizationProvider) could be bypassed by calling this
  // endpoint directly. See auth/mfa-enforcement.ts's header comment for
  // the full "why here, why not org-security.ts, why not baked into
  // every request" rationale.
  const mfaBlock = await requireMfaCompliance(env, ctx, request, orgId);
  if (mfaBlock) return mfaBlock;

  let projectId: string;
  try {
    projectId = requireAuthProjectId(env);
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Not configured.', 500);
  }

  const result = await callZitadelAuthorizationV2(env, 'ListAuthorizations', {
    // Deliberately NOT passing `filters` for organizationId/projectId here
    // -- that request-side filter shape was guessed (see the removed
    // comment in git history) and confirmed wrong in testing (a real org
    // with real members came back empty). Rather than guess a second time,
    // this fetches with an empty body (the exact shape zitadel.com/docs'
    // own curl example uses, so guaranteed valid) and filters client-side
    // in reshapeMember's caller below using `organization.id`/`project.id`
    // on each result -- both CONFIRMED present in the response body per
    // the docs' example JSON, unlike the request filter shape. The service
    // account is IAM_OWNER (instance-wide), so an unfiltered call returns
    // every authorization on the instance; that's fine since this never
    // leaves the gateway process -- only the filtered-down subset for this
    // org gets sent back to the browser. Revisit if the instance ever has
    // enough orgs/authorizations for this to matter for latency; nowhere
    // close to that today.
    pagination: { limit: 1000 }
  });
  if (!result.ok) return result.response;
  const body = result.data as { authorizations?: ZitadelAuthorization[] };
  const members = (body.authorizations ?? [])
    .filter(
      (authorization) =>
        authorization.organization?.id === orgId && authorization.project?.id === projectId
    )
    .map(reshapeMember);
  return json({ success: true, data: { members } });
}

/**
 * POST /api/orgs/:id/members — grant access + send an invitation email +
 * write a Notification Center entry for the invited user (Phase 1
 * trigger 4.1, see notification-center-backend-design.md).
 *
 * Phase 1 scope (confirmed in review): existing Zitadel users only --
 * inviting a brand-new user (no account yet) still isn't supported (see
 * the 501 below), that part is still deferred to a later phase.
 *
 * The email itself is sent directly via Brevo's API (src/lib/brevo.ts),
 * NOT through Zitadel's own notification system -- Zitadel's
 * CreateAuthorization (the actual access grant below) doesn't trigger
 * any notification on its own by design, and even if it did, Zitadel
 * only supports one active SMTP sender identity for everything it sends
 * natively, not a per-feature one like invitations@example.com.
 */
export async function handleAddOrgMember(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string
): Promise<Response> {
  if (!requireOrgAdmin(ctx, orgId))
    return failure('You are not an admin of this organization.', 403);
  const mfaBlock = await requireMfaCompliance(env, ctx, request, orgId);
  if (mfaBlock) return mfaBlock;

  // Usage-based billing: block invites once the workspace hit its seat
  // limit (402 with upgrade hint).
  const quotaBlock = await checkQuotaExceeded(env, orgId, 'seats', 1);
  if (quotaBlock) return quotaBlock;

  let body: { email?: unknown; role?: unknown };
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (!email) return failure('email is required.', 400);
  // Default to `org:member` (less privilege than `org:admin`) when
  // unspecified. Matches the Clerk-era default -- inviting someone as
  // an `org:admin` is an explicit, deliberate action; bulk-importing an
  // existing team's worth of people as admins is a footgun.
  const role = body.role === 'org:admin' ? 'org:admin' : 'org:member';

  let projectId: string;
  try {
    projectId = requireAuthProjectId(env);
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Not configured.', 500);
  }

  const searchResult = await callZitadelAsService(env, '/v2/users', 'POST', {
    queries: [{ emailQuery: { emailAddress: email, method: 'TEXT_QUERY_METHOD_EQUALS' } }]
  });
  if (!searchResult.ok) return searchResult.response;
  type ZitadelUserSummary = { userId?: string; human?: { profile?: { displayName?: string } } };
  const searchBody = searchResult.data as { result?: Array<ZitadelUserSummary> };
  const matchedUser = searchBody.result?.[0];
  const matchedUserId = matchedUser?.userId;
  if (!matchedUserId) {
    return failure(
      "No existing Zitadel account found for that email. Inviting a brand-new user isn't supported yet -- see chainlake-gateway's src/api/org-admin.ts.",
      501
    );
  }

  const grantResult = await callZitadelAuthorizationV2(env, 'CreateAuthorization', {
    userId: matchedUserId,
    projectId,
    organizationId: orgId,
    roleKeys: [role]
  });
  if (!grantResult.ok) return grantResult.response;

  // Best-effort invitation email (invitations@example.com). A failed send does NOT
  // fail this request: the actual access grant above already succeeded.
  const orgRow = await env.DB.prepare(`SELECT display_name FROM organizations WHERE id = ?`)
    .bind(orgId)
    .first<{ display_name: string }>();
  const orgName = orgRow?.display_name ?? 'a SemaQuery organization';
  const inviteDisplayName = matchedUser?.human?.profile?.displayName ?? email;
  const emailResult = await sendBrevoEmail(env, {
    senderEmail: 'invitations@example.com',
    senderName: 'SemaQuery',
    toEmail: email,
    toName: inviteDisplayName,
    subject: `You've been added to ${orgName} on SemaQuery`,
    htmlContent: orgInviteHtml(inviteDisplayName, orgName, role, appBaseUrl(env))
  });
  if (!emailResult.ok) {
    console.error('Org invitation email failed to send (access grant itself succeeded).', {
      orgId,
      email,
      error: emailResult.error
    });
  }

  // Notification Center Phase 1, trigger 4.1 (see
  // notification-center-backend-design.md section 4) -- best-effort, same
  // reasoning as the email above: the access grant already succeeded,
  // which is what matters functionally.
  await notifyBestEffort(env, {
    type: 'org.invite.received',
    title: `You've been added to ${orgName}`,
    body: `You now have ${role === 'org:admin' ? 'admin' : 'viewer'} access to ${orgName}.`,
    actions: [
      {
        id: 'view-org',
        label: 'Open organization',
        type: 'redirect',
        style: 'primary',
        href: `/organizations/${orgId}/projects`
      }
    ],
    orgId,
    createdBy: ctx.sub,
    recipientUserIds: [matchedUserId]
  });

  return json({ success: true, data: { userId: matchedUserId, role } });
}

/**
 * PATCH /api/orgs/:id/members/:authorizationId — change role.
 *
 * Straightforward single-call role change. The only two valid target roles
 * are `org:admin` and `org:member` (docs §1); no other value is accepted.
 * There is no longer an "ownership transfer" path -- there is no owner
 * role. A regular `org:admin` can promote a member to `org:admin` or
 * demote an `org:admin` to `org:member`; the latter is reversible by
 * the same call, so no special compensation is needed.
 */
export async function handleUpdateOrgMember(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string,
  authorizationId: string
): Promise<Response> {
  if (!requireOrgAdmin(ctx, orgId))
    return failure('You are not an admin of this organization.', 403);
  if (!authorizationId) return failure('Missing member id.', 400);
  const mfaBlock = await requireMfaCompliance(env, ctx, request, orgId);
  if (mfaBlock) return mfaBlock;

  let body: { role?: unknown };
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  const role =
    body.role === 'org:admin' ? 'org:admin' : body.role === 'org:member' ? 'org:member' : null;
  if (!role) return failure('role must be "org:admin" or "org:member".', 400);

  const orgRow = await env.DB.prepare(`SELECT display_name FROM organizations WHERE id = ?`)
    .bind(orgId)
    .first<{ display_name: string }>();
  const orgName = orgRow?.display_name ?? 'your organization';

  const result = await callZitadelAuthorizationV2(env, 'UpdateAuthorization', {
    id: authorizationId,
    roleKeys: [role]
  });
  if (!result.ok) return result.response;

  // Notification Center Phase 1, trigger 4.2. Resolves authorizationId ->
  // userId AFTER the update succeeds (not before) -- if the role change
  // itself failed, there is nothing to notify about.
  const memberUserId = await getAuthorizationUserId(env, orgId, authorizationId);
  if (memberUserId) {
    await notifyBestEffort(env, {
      type: 'org.member.role_changed',
      title: `Your role in ${orgName} has changed`,
      body: `You are now ${role === 'org:admin' ? 'an admin' : 'a member'} of this organization.`,
      actions: [
        {
          id: 'view-team',
          label: 'View team',
          type: 'redirect',
          style: 'default',
          href: `/organizations/${orgId}/team`
        }
      ],
      orgId,
      createdBy: ctx.sub,
      recipientUserIds: [memberUserId]
    });
    // Best-effort role-change email (notifications@example.com).
    const userResult = await callZitadelAsService(
      env,
      `/v2/users/${encodeURIComponent(memberUserId)}`,
      'GET'
    );
    if (userResult.ok) {
      type ZitadelUser = {
        user?: { human?: { profile?: { displayName?: string }; email?: { email?: string } } };
      };
      const userData = userResult.data as ZitadelUser;
      const toEmail = userData.user?.human?.email?.email;
      const displayName = userData.user?.human?.profile?.displayName ?? toEmail ?? 'there';
      if (toEmail) {
        const roleEmailResult = await sendBrevoEmail(env, {
          senderEmail: 'notifications@example.com',
          senderName: 'SemaQuery',
          toEmail,
          toName: displayName,
          subject: `Your role in ${orgName} has changed`,
          htmlContent: roleChangedHtml(displayName, orgName, role, appBaseUrl(env))
        });
        if (!roleEmailResult.ok) {
          console.error('Role-changed email failed to send.', {
            orgId,
            toEmail,
            error: roleEmailResult.error
          });
        }
      }
    }
  }

  return json({ success: true, data: { authorizationId, role } });
}

/** DELETE /api/orgs/:id/members/:authorizationId — remove member. */
export async function handleRemoveOrgMember(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string,
  authorizationId: string
): Promise<Response> {
  if (!requireOrgAdmin(ctx, orgId))
    return failure('You are not an admin of this organization.', 403);
  if (!authorizationId) return failure('Missing member id.', 400);
  const mfaBlock = await requireMfaCompliance(env, ctx, request, orgId);
  if (mfaBlock) return mfaBlock;

  // Must resolve BEFORE deleting -- unlike handleUpdateOrgMember, the
  // authorization row this looks up WON'T EXIST anymore once
  // DeleteAuthorization succeeds, so there'd be nothing left to resolve
  // the userId from afterwards.
  const memberUserId = await getAuthorizationUserId(env, orgId, authorizationId);

  const result = await callZitadelAuthorizationV2(env, 'DeleteAuthorization', {
    id: authorizationId
  });
  if (!result.ok) return result.response;

  // Notification Center Phase 1, trigger 4.3.
  if (memberUserId) {
    const orgRow = await env.DB.prepare(`SELECT display_name FROM organizations WHERE id = ?`)
      .bind(orgId)
      .first<{ display_name: string }>();
    const removedOrgName = orgRow?.display_name ?? 'an organization';
    await notifyBestEffort(env, {
      type: 'org.member.removed',
      title: `You've been removed from ${removedOrgName}`,
      body: 'You no longer have access to this organization.',
      orgId,
      createdBy: ctx.sub,
      recipientUserIds: [memberUserId]
    });
    // Best-effort removal email (notifications@example.com).
    const userResult = await callZitadelAsService(
      env,
      `/v2/users/${encodeURIComponent(memberUserId)}`,
      'GET'
    );
    if (userResult.ok) {
      type ZitadelUser = {
        user?: { human?: { profile?: { displayName?: string }; email?: { email?: string } } };
      };
      const userData = userResult.data as ZitadelUser;
      const toEmail = userData.user?.human?.email?.email;
      const displayName = userData.user?.human?.profile?.displayName ?? toEmail ?? 'there';
      if (toEmail) {
        const removeEmailResult = await sendBrevoEmail(env, {
          senderEmail: 'notifications@example.com',
          senderName: 'SemaQuery',
          toEmail,
          toName: displayName,
          subject: `You've been removed from ${removedOrgName}`,
          htmlContent: memberRemovedHtml(displayName, removedOrgName, appBaseUrl(env))
        });
        if (!removeEmailResult.ok) {
          console.error('Member-removed email failed to send.', {
            orgId,
            toEmail,
            error: removeEmailResult.error
          });
        }
      }
    }
  }

  return json({ success: true, data: { authorizationId } });
}

/**
 * POST /api/admin/orgs/backfill-display-names — ONE-TIME migration
 * endpoint for Batch 0 (org name/URL migration), platform operator org only.
 *
 * For every organization that existed BEFORE this batch shipped, Zitadel's
 * own `name` field still holds the real, customer-chosen display name
 * (that's what customers typed when they created the org, before this
 * batch started writing an opaque placeholder there instead -- see
 * handleCreateOrg's comment). This copies that current Zitadel `name`
 * into our own `organizations` table as `display_name`, for every org
 * that doesn't already have a row there (i.e. every pre-Batch-0 org).
 * Newly-created orgs already get a row at creation time and are skipped.
 *
 * Also now calls syncDisplayNameToZitadel for each backfilled org (added
 * after review noticed pre-Batch-0 orgs show their real name in Zitadel's
 * own console while post-Batch-0 orgs show a meaningless UUID, and asked
 * for consistency) -- this repoints Zitadel's `name` field at the
 * organizationId itself and writes the display name into org metadata,
 * matching exactly what new orgs get at creation time. The ORIGINAL
 * human-chosen name string these orgs used to occupy on Zitadel's
 * instance-wide unique `name` index is freed up by this rename, same as
 * it would have been if the org had been created after this batch
 * shipped in the first place.
 *
 * Meant to be triggered manually, once, after this batch deploys --
 * safe to re-run (skips orgs that already have a row in our table; the
 * Zitadel-side sync calls are themselves idempotent no-ops if already
 * pointing at the right values), not on any schedule or automatic
 * trigger.
 */
export async function handleBackfillOrgDisplayNames(env: Env, ctx: Identity): Promise<Response> {
  // Internal-ops tooling: no platform tier anymore, so this migration
  // endpoint is gated on org admin like every other admin surface.
  try {
    requireOrganizationAdmin(ctx);
  } catch {
    return failure('Organization administrator access required.', 403);
  }

  const listResult = await callZitadelAsService(env, '/v2/organizations/_search', 'POST', {});
  if (!listResult.ok) return listResult.response;
  const body = listResult.data as { result?: Array<{ id?: string; name?: string }> };
  const allOrgs = (body.result ?? []).filter((org): org is { id: string; name: string } =>
    Boolean(org.id && org.name)
  );

  const existingRows = await env.DB.prepare(`SELECT id FROM organizations`).all<{ id: string }>();
  const alreadyBackfilled = new Set((existingRows.results ?? []).map((row) => row.id));

  const toBackfill = allOrgs.filter((org) => !alreadyBackfilled.has(org.id));
  const now = new Date().toISOString();
  let inserted = 0;
  for (const org of toBackfill) {
    await env.DB.prepare(
      `INSERT INTO organizations (id, display_name, created_by, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?) ON CONFLICT (id) DO NOTHING`
    )
      .bind(org.id, org.name, now, now)
      .run();
    await syncDisplayNameToZitadel(env, org.id, org.name);
    inserted++;
  }

  return json({
    success: true,
    data: {
      totalOrgsOnInstance: allOrgs.length,
      alreadyBackfilled: alreadyBackfilled.size,
      newlyBackfilled: inserted
    }
  });
}
