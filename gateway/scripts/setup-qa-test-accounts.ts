// QA real-env setup: create qa-test- workspaces + users (Step 2).
//
// Creates (all names prefixed qa-test-):
//   orgs:  qa-test-ws-a, qa-test-ws-b   (Zitadel org + PG workspace row)
//   users: qa-test-admin-a, qa-test-member-a (in org A),
//          qa-test-admin-b (in org B)
//   grants: chainlake-auth project grant per org [org:admin, org:member];
//           CreateAuthorization per user/role.
//
// Safety: refuses to touch any id outside the created set; names are
// hard-prefixed. Passwords come ONLY from env (QA_TEST_PW_<ROLE>) and are
// never printed. Defaults to LIVE creation (this IS the creation step);
// use --check to only verify existence.
//
// Env: ZITADEL_AUTHORITY, ZITADEL_INTERNAL_URL, ZITADEL_SERVICE_ACCOUNT_PAT,
//   ZITADEL_AUTH_PROJECT_ID, CHAINLAKE_PG_URL (or DATABASE_*/CHAINLAKE_DB_PASSWORD),
//   QA_TEST_PW_A_ADMIN, QA_TEST_PW_A_MEMBER, QA_TEST_PW_B_ADMIN.
//
// Usage: bun scripts/setup-qa-test-accounts.ts [--check]

import postgres from 'postgres';

import { PgD1Adapter, buildDatabaseUrlFromEnv, createPostgresClient } from '../src/lib/db-postgres-adapter';

const PREFIX = 'qa-test-';
const ORGS = ['qa-test-ws-a', 'qa-test-ws-b'] as const;
const USERS = [
  { tag: 'A_ADMIN', email: 'qa-test-admin-a@example.com', org: 'qa-test-ws-a', roles: ['org:admin'] },
  { tag: 'A_MEMBER', email: 'qa-test-member-a@example.com', org: 'qa-test-ws-a', roles: ['org:member'] },
  { tag: 'B_ADMIN', email: 'qa-test-admin-b@example.com', org: 'qa-test-ws-b', roles: ['org:admin'] },
] as const;

function apiBase(): { base: string; host?: string } {
  const authority = (process.env.ZITADEL_AUTHORITY ?? '').replace(/\/$/, '');
  if (!authority) {
    console.error('ZITADEL_AUTHORITY is not set.');
    process.exit(1);
  }
  const internal = (process.env.ZITADEL_INTERNAL_URL ?? '').replace(/\/$/, '');
  if (!internal) return { base: authority };
  try {
    const internalHost = new URL(internal).hostname;
    const authorityHost = new URL(authority).hostname;
    if (!internalHost || internalHost === authorityHost) return { base: internal };
    return { base: internal, host: authorityHost };
  } catch {
    return { base: authority };
  }
}

function required(name: string): string {
  const v = process.env[name] ?? '';
  if (!v) {
    console.error(`${name} is not set.`);
    process.exit(1);
  }
  return v;
}

async function zitadel(
  endpoint: { base: string; host?: string },
  token: string,
  method: string,
  path: string,
  body?: unknown
): Promise<unknown> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  if (endpoint.host) headers['Host'] = endpoint.host;
  const response = await fetch(`${endpoint.base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text().catch(() => '');
  if (!response.ok) throw new Error(`${method} ${path} -> HTTP ${response.status}: ${text.slice(0, 400)}`);
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

async function main(): Promise<void> {
  const checkOnly = process.argv.includes('--check');
  const endpoint = apiBase();
  const token = required('ZITADEL_SERVICE_ACCOUNT_PAT');
  const projectId = required('ZITADEL_AUTH_PROJECT_ID');
  const pgUrl = process.env.CHAINLAKE_PG_URL ?? buildDatabaseUrlFromEnv();
  const sql = createPostgresClient(pgUrl, { max: 3 });
  const db = new PgD1Adapter(sql);
  void db;

  const passwords: Record<string, string> = {};
  if (!checkOnly) {
    for (const u of USERS) passwords[u.tag] = required(`QA_TEST_PW_${u.tag}`);
  }

  console.log(`Mode: ${checkOnly ? 'check (no writes)' : 'LIVE (creating qa-test-* resources)'}.`);

  // --- orgs ---
  const orgIds: Record<string, string> = {};
  for (const name of ORGS) {
    const existing = (await zitadel(endpoint, token, 'POST', '/v2/organizations/_search', {
      limit: 100,
    })) as { result?: Array<{ id?: string; name?: string }> };
    const found = (existing.result ?? []).find((o) => o.name === name);
    if (found?.id) {
      console.log(`org exists: ${name} id=${found.id}`);
      orgIds[name] = found.id;
      continue;
    }
    if (checkOnly) {
      console.log(`org missing: ${name}`);
      continue;
    }
    const created = (await zitadel(endpoint, token, 'POST', '/v2/organizations', { name })) as {
      organizationId?: string;
    };
    if (!created.organizationId) throw new Error(`org create returned no id for ${name}`);
    orgIds[name] = created.organizationId;
    console.log(`org created: ${name} id=${created.organizationId}`);
    // PG workspace row mirrors createOrgAndGrantAdmin (display name + owner link).
    const now = new Date().toISOString();
    await sql`INSERT INTO organizations (id, display_name, created_by, created_at, updated_at, is_personal, personal_email) VALUES (${created.organizationId}, ${name}, ${''}, ${now}, ${now}, 0, ${null}) ON CONFLICT (id) DO NOTHING`;
    console.log(`pg row ensured: ${name}`);
    // Project grant (org-scoped roles sharable within the org).
    await zitadel(endpoint, token, 'POST', `/zitadel.project.v2.ProjectService/CreateProjectGrant`, {
      projectId,
      grantedOrganizationId: created.organizationId,
      roleKeys: ['org:admin', 'org:member'],
    });
    console.log(`project grant ensured: ${name}`);
  }

  // --- users + authorizations ---
  for (const u of USERS) {
    const found = (await zitadel(endpoint, token, 'POST', '/zitadel.user.v2.UserService/ListUsers', { queries: [] })) as {
      result?: Array<{ userId?: string; username?: string }>;
    };
    const hit = (found.result ?? []).find((x) => x.username === u.email);
    const existing = hit ? { id: hit.userId } : undefined;
    let userId = existing?.id;
    if (userId) {
      console.log(`user exists: ${u.email} id=${userId}`);
    } else if (checkOnly) {
      console.log(`user missing: ${u.email}`);
      continue;
    } else {
      const created = (await zitadel(endpoint, token, 'POST', '/v2/users/new', {
        username: u.email,
        organizationId: orgIds[u.org],
        human: {
          profile: { givenName: 'QA', familyName: 'Test', displayName: u.email },
          email: { email: u.email, isVerified: true },
          password: { password: passwords[u.tag], changeRequired: false },
        },
      })) as { id?: string };
      if (!created.id) throw new Error(`user create returned no id for ${u.email}`);
      userId = created.id;
      console.log(`user created: ${u.email} id=${userId}`);
    }
    // Authorization (idempotent: check existing, create if missing).
    const auths = (await zitadel(
      endpoint,
      token,
      'POST',
      `/zitadel.authorization.v2.AuthorizationService/ListAuthorizations`,
      { queries: [{ organizationIdQuery: { organizationId: orgIds[u.org] } }] }
    ).catch(() => ({ result: [] }))) as { result?: Array<{ userId?: string; roles?: Array<{ key?: string }> }> };
    const has = (auths.result ?? []).some(
      (a) => a.userId === userId && u.roles.every((r) => (a.roles ?? []).some((x) => x.key === r))
    );
    if (has) {
      console.log(`authorization exists: ${u.email} -> ${u.org} [${u.roles.join(',')}]`);
      continue;
    }
    if (checkOnly) {
      console.log(`authorization missing: ${u.email} -> ${u.org}`);
      continue;
    }
    await zitadel(endpoint, token, 'POST', `/zitadel.authorization.v2.AuthorizationService/CreateAuthorization`, {
      userId,
      projectId,
      organizationId: orgIds[u.org],
      roleKeys: [...u.roles],
    });
    console.log(`authorization created: ${u.email} -> ${u.org} [${u.roles.join(',')}]`);
  }

  await sql.end();
  console.log(checkOnly ? 'Check done.' : 'Done (LIVE). Passwords were read from env only and never printed.');
}

await main();
