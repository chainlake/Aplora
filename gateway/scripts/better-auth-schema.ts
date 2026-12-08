/**
 * `auth` CLI configuration (schema generate/migrate only).
 *
 * Points at the shared options builder with dummy credentials. Importing
 * this file has no side effects (no pool connections, no env reads), so
 * server code and unit tests that import the auth module stay unaffected.
 * Generate with:
 *
 *   bunx auth generate --config ./scripts/better-auth-schema.ts \
 *     --adapter kysely --dialect postgresql \
 *     --output ./migrations-pg/0002_better_auth.sql -y
 */
import { Pool } from 'pg';

import { createAuth } from '../src/auth/better-auth';

const auth = createAuth({
  baseURL: 'http://localhost:8080/api/auth',
  secret: process.env.BETTER_AUTH_SECRET ?? 'cli-dummy-secret-please-ignore-0000000000000000',
  pool: new Pool({ connectionString: process.env.BETTER_AUTH_SCHEMA_DB_URL ?? 'postgres://cli:cli@localhost:1/cli.example.invalid/cli' }),
  appBaseURL: 'http://localhost:8080'
});

export default auth;
