/**
 * Logto real-tenant verification for billing + audit wiring (read-only by
 * default; writes only with --write-test plus an explicit org).
 *
 * Usage:
 *   LOGTO_VERIFY=1 LOGTO_ENDPOINT=https://... LOGTO_MANAGEMENT_CLIENT_ID=... \
 *     LOGTO_MANAGEMENT_CLIENT_SECRET=... bun run billing:verify-logto [--write-test --org <orgId>]
 *
 * Without LOGTO_VERIFY=1 the script exits 0 ("skipped") so CI stays green
 * with no tenant configured. With --write-test it additionally round-trips
 * a namespaced customData key on the given org and removes it afterwards.
 */

import { getIdentityProvider } from '../src/identity';
import type { Env } from '../src/types';

function env(): Env {
  return {
    AUTH_PROVIDER: 'logto',
    LOGTO_ENDPOINT: process.env.LOGTO_ENDPOINT,
    LOGTO_INTERNAL_URL: process.env.LOGTO_INTERNAL_URL,
    LOGTO_MANAGEMENT_CLIENT_ID: process.env.LOGTO_MANAGEMENT_CLIENT_ID,
    LOGTO_MANAGEMENT_CLIENT_SECRET: process.env.LOGTO_MANAGEMENT_CLIENT_SECRET,
    LOGTO_MANAGEMENT_RESOURCE: process.env.LOGTO_MANAGEMENT_RESOURCE
  } as unknown as Env;
}

function required(name: string): string {
  const value = (process.env[name] ?? '').trim();
  if (!value) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(2);
  }
  return value;
}

async function main(): Promise<void> {
  if (process.env.LOGTO_VERIFY !== '1') {
    console.log('LOGTO_VERIFY!=1: skipping live Logto verification.');
    return;
  }
  for (const name of ['LOGTO_ENDPOINT', 'LOGTO_MANAGEMENT_CLIENT_ID', 'LOGTO_MANAGEMENT_CLIENT_SECRET']) {
    required(name);
  }
  const writeTest = process.argv.includes('--write-test');
  const writeOrg = process.argv[process.argv.indexOf('--org') + 1];
  if (writeTest && !writeOrg) {
    console.error('Refusing --write-test without an explicit --org <orgId>.');
    process.exit(2);
  }

  const provider = getIdentityProvider(env());
  if (provider.kind !== 'logto') throw new Error('Expected the Logto identity provider.');

  // 1. Management token + audit log listing (what GET /api/profile/activity uses).
  const logs = await provider.listAuditLogs(env(), 5);
  console.log(`audit-logs: ok, received ${logs.length} entr${logs.length === 1 ? 'y' : 'ies'}.`);
  const sample = logs.find((log) => log.userId) ?? logs[0];
  if (sample) {
    console.log(`audit-log sample: id=${sample.id} key=${sample.key} createdAt=${sample.createdAt} userId=${sample.userId ?? '(none)'}`);
  }

  // 2. User resolution (what the Changed-by column uses).
  const targetUserId = sample?.userId;
  if (targetUserId) {
    const user = await provider.getUser(env(), targetUserId);
    console.log(`getUser: ok (${user?.displayName ?? user?.email ?? targetUserId}).`);
  } else {
    console.log('getUser: skipped (no userId in sampled logs).');
  }

  // 3. customData roundtrip (what billing:set-plan --logto-custom-data does).
  if (writeTest && writeOrg) {
    const before = await provider.getWorkspaceCustomData(env(), writeOrg);
    const probeKey = '__chainlake_verify__';
    await provider.setWorkspaceCustomData(env(), writeOrg, { ...before, [probeKey]: new Date().toISOString() });
    const after = await provider.getWorkspaceCustomData(env(), writeOrg);
    if (typeof (after as Record<string, unknown>)[probeKey] !== 'string') {
      throw new Error('customData roundtrip failed: probe key missing after write.');
    }
    const { [probeKey]: _dropped, ...restored } = after as Record<string, unknown>;
    await provider.setWorkspaceCustomData(env(), writeOrg, restored);
    console.log('customData roundtrip: ok (probe key written and removed).');
  } else {
    console.log('customData roundtrip: skipped (pass --write-test --org <orgId> to exercise writes).');
  }

  console.log('Logto verification passed.');
}

await main().catch((error) => {
  console.error('Logto verification failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
