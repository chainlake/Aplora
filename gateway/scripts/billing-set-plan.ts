/**
 * Manual plan management (usage-based billing MVP).
 *
 * There is no checkout yet, so plan changes are an explicit operator
 * action. This script is the convenient entry point:
 *
 *   bun run billing:set-plan --org <orgId> --plan free|pro|team [--provider zitadel|logto] [--logto-custom-data] [--dry-run]
 *
 * What it does:
 * 1. Always writes `organizations.plan` in Postgres (the runtime source
 *    of truth the gateway reads on every request).
 * 2. Zitadel tenants: also sets org metadata `chainlake_plan` (the legacy
 *    manual knob; kept in sync so both reads agree).
 * 3. Logto tenants with --logto-custom-data: merges `{ plan }` into the
 *    Logto organization's customData (visible in the Logto dashboard;
 *    future Paddle webhooks will write the same key).
 *
 * Env: CHAINLAKE_PG_URL (or DATABASE_HOST/PORT/NAME/USER + CHAINLAKE_DB_PASSWORD);
 * for Zitadel metadata: ZITADEL_AUTHORITY (+INTERNAL), ZITADEL_SERVICE_ACCOUNT_PAT,
 * ZITADEL_AUTH_PROJECT_ID; for Logto customData: LOGTO_ENDPOINT, LOGTO_INTERNAL_URL?,
 * LOGTO_MANAGEMENT_CLIENT_ID, LOGTO_MANAGEMENT_CLIENT_SECRET.
 */

import postgres from 'postgres';
import { buildDatabaseUrlFromEnv } from '../src/lib/db-postgres-adapter';
import { setOrgMetadataValue } from '../src/api/org-admin';
import { getIdentityProvider } from '../src/identity';
import type { Env } from '../src/types';

const KNOWN_PLANS = ['free', 'pro', 'team'] as const;

function usage(): never {
  console.error(
    'Usage: bun run billing:set-plan --org <orgId> --plan free|pro|team [--provider zitadel|logto] [--logto-custom-data] [--dry-run]'
  );
  process.exit(2);
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const orgId = arg('--org');
const plan = arg('--plan');
const providerName = arg('--provider') ?? 'logto';
const withCustomData = process.argv.includes('--logto-custom-data');
const dryRun = process.argv.includes('--dry-run');

if (!orgId || !plan || !(KNOWN_PLANS as readonly string[]).includes(plan)) usage();
if (providerName !== 'zitadel' && providerName !== 'logto') usage();
if (withCustomData && providerName !== 'logto') {
  console.error('--logto-custom-data only applies to --provider logto.');
  process.exit(2);
}

const explicitUrl = process.env.CHAINLAKE_PG_URL?.trim();
let sql: ReturnType<typeof postgres> | undefined;
let sqlOpened = false;

function db(): ReturnType<typeof postgres> {
  // Lazy: --dry-run (and arg validation) must work without DB credentials.
  if (!sql) {
    sql = explicitUrl
      ? postgres(explicitUrl, { max: 1 })
      : postgres(buildDatabaseUrlFromEnv(), { max: 1 });
    sqlOpened = true;
  }
  return sql;
}

async function main(): Promise<void> {
  console.log(`[dry-run=${dryRun}] setting org ${orgId} plan to ${plan} (provider: ${providerName})`);

  if (!dryRun) {
    const updated = await db()`
      UPDATE organizations SET plan = ${plan as string}, updated_at = ${new Date().toISOString()}
      WHERE id = ${orgId as string}
    `;
    if (updated.count === 0) {
      console.error(`No organizations row for id ${orgId}. Refusing to create one implicitly.`);
      process.exit(1);
    }
    console.log('Postgres organizations.plan updated.');
  } else {
    console.log(`Would run: UPDATE organizations SET plan = '${plan}' WHERE id = '${orgId}'`);
  }

  if (providerName === 'zitadel') {
    const env = {
      AUTH_PROVIDER: 'zitadel',
      ZITADEL_AUTHORITY: process.env.ZITADEL_AUTHORITY,
      ZITADEL_INTERNAL_URL: process.env.ZITADEL_INTERNAL_URL,
      ZITADEL_SERVICE_ACCOUNT_PAT: process.env.ZITADEL_SERVICE_ACCOUNT_PAT,
      ZITADEL_AUTH_PROJECT_ID: process.env.ZITADEL_AUTH_PROJECT_ID
    } as unknown as Env;
    if (!dryRun) {
      await setOrgMetadataValue(env, orgId as string, 'chainlake_plan', plan as string);
      console.log('Zitadel org metadata chainlake_plan updated.');
    } else {
      console.log(`Would set Zitadel org metadata chainlake_plan='${plan}'.`);
    }
  }

  if (withCustomData) {
    const env = {
      AUTH_PROVIDER: 'logto',
      LOGTO_ENDPOINT: process.env.LOGTO_ENDPOINT,
      LOGTO_INTERNAL_URL: process.env.LOGTO_INTERNAL_URL,
      LOGTO_MANAGEMENT_CLIENT_ID: process.env.LOGTO_MANAGEMENT_CLIENT_ID,
      LOGTO_MANAGEMENT_CLIENT_SECRET: process.env.LOGTO_MANAGEMENT_CLIENT_SECRET,
      LOGTO_MANAGEMENT_RESOURCE: process.env.LOGTO_MANAGEMENT_RESOURCE
    } as unknown as Env;
    const provider = getIdentityProvider(env);
    const current = await provider.getWorkspaceCustomData(env, orgId as string);
    const merged = { ...current, plan };
    if (dryRun) {
      console.log(`Would PATCH Logto org customData to ${JSON.stringify(merged)}.`);
    } else {
      await provider.setWorkspaceCustomData(env, orgId as string, merged);
      console.log(`Logto org customData merged: ${JSON.stringify(merged)}.`);
    }
  }
}

await main().catch((error) => {
  console.error('billing:set-plan failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
if (sqlOpened) await sql?.end({ timeout: 5 }).catch(() => {});
