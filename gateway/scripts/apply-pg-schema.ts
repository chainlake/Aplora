// Applies every migrations-pg/*.sql file to Postgres, in filename order.
//
// Two ways to point this at a database:
//   1. Compose/K8s (used by the `migrate` service and the gateway
//      Deployment's migration initContainer, and matches what the running
//      gateway itself connects to): reads the same split env vars server.ts
//      does (DATABASE_HOST/PORT/NAME/USER + CHAINLAKE_DB_PASSWORD) via
//      buildDatabaseUrlFromEnv() -- same env as the main container,
//      no separate secret to keep in sync.
//   2. Manual/local, or a direct connection such as Aiven's own URL: set
//      CHAINLAKE_PG_URL explicitly and it takes precedence. This path
//      forces `ssl: 'require'` since it's assumed to be leaving the
//      cluster network.
//
//   CHAINLAKE_PG_URL='postgres://user:pass@host:port/dbname?sslmode=require' bun run migrate
//
// Every file must stay idempotent (IF NOT EXISTS / ON CONFLICT DO NOTHING),
// so re-running the whole directory on every gateway deploy is safe
// and is exactly what the compose `migrate` service does -- see compose.yaml.
import postgres from 'postgres';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { buildDatabaseUrlFromEnv } from '../src/lib/db-postgres-adapter';

const explicitUrl = process.env.CHAINLAKE_PG_URL;

let sql: ReturnType<typeof postgres>;
try {
  sql = explicitUrl
    ? postgres(explicitUrl, { ssl: 'require', max: 1 })
    : postgres(buildDatabaseUrlFromEnv(), { max: 1 });
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  console.error(
    'Set either CHAINLAKE_PG_URL directly, or the in-cluster split vars (DATABASE_HOST/PORT/NAME/USER + CHAINLAKE_DB_PASSWORD).'
  );
  process.exit(1);
}

try {
  // `simple: true` lets the server run multi-statement files in one
  // round trip (the extended query protocol would reject multiple statements).
  const dir = join(import.meta.dir, '..', 'migrations-pg');
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  for (const file of files) {
    await sql.file(join(dir, file), [], { simple: true });
    console.log(`Postgres schema applied (migrations-pg/${file}).`);
  }
} finally {
  await sql.end();
}
