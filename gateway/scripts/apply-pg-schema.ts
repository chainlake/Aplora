// Applies migrations-pg/0001_init.sql to Postgres.
//
// Two ways to point this at a database:
//   1. In-cluster (used by the gateway Deployment's migration
//      initContainer, and matches what the running gateway itself
//      connects to): reads the same split env vars server.ts does
//      (DATABASE_HOST/PORT/NAME/USER from the plain ConfigMap,
//      CHAINLAKE_DB_PASSWORD from the Secret) via
//      buildDatabaseUrlFromEnv() -- same envFrom as the main container,
//      no separate secret to keep in sync.
//   2. Manual/local, or a direct (non-PgBouncer) connection such as
//      Aiven's own URL: set CHAINLAKE_PG_URL explicitly and it takes
//      precedence. This path forces `ssl: 'require'` since it's assumed
//      to be leaving the cluster network.
//
//   CHAINLAKE_PG_URL='postgres://user:pass@host:port/dbname?sslmode=require' bun run migrate
//
// The init script is the hand-merged final schema of the legacy D1
// migrations and is idempotent (all statements are IF NOT EXISTS / ON
// CONFLICT DO NOTHING), so re-running it on every gateway deploy is safe
// and is exactly what the compose `migrate` service does -- see compose.yaml.
import postgres from 'postgres';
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
  // `simple: true` lets the server run the multi-statement init file in one
  // round trip (the extended query protocol would reject multiple statements).
  await sql.file(join(import.meta.dir, '..', 'migrations-pg', '0001_init.sql'), [], { simple: true });
  console.log('Postgres schema applied (migrations-pg/0001_init.sql).');
} finally {
  await sql.end();
}
