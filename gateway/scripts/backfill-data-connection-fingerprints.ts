// One-time backfill for the new `data_connections.fingerprint` column
// (migration 0029). For every existing data_connections row this script:
//   1. parses config_json,
//   2. computes the connection fingerprint (connection string + account) via
//      computeConnectionFingerprint,
//   3. UPDATEs the row's fingerprint.
// It then prints a "same-org duplicate" report grouped by (org_id, fingerprint)
// so an operator can manually review / clean up pre-existing duplicates
// before a UNIQUE constraint is ever introduced. The script NEVER deletes or
// merges any rows — it only reports.
//
// Connection: this runs against the local D1 sqlite file that wrangler uses in
// dev. Point D1_LOCAL_PATH at the file explicitly, otherwise we auto-discover
// it under .wrangler/state/v3/d1. For a remote/prod backfill, run this through
// `wrangler d1 execute` (or adapt the connection) — this script is scoped to
// the local dev database by default.
import { Database } from 'bun:sqlite';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { computeConnectionFingerprint } from '../src/connectors/connection-fingerprint';

const DB_NAME = 'chainlake-gateway';

function resolveDbPath(): string {
  const explicit = process.env.D1_LOCAL_PATH;
  if (explicit) {
    if (!existsSync(explicit)) {
      console.error(`D1_LOCAL_PATH set but file not found: ${explicit}`);
      process.exit(1);
    }
    return explicit;
  }
  const stateRoot = join(import.meta.dir, '..', '.wrangler', 'state', 'v3', 'd1');
  if (existsSync(stateRoot)) {
    const matches: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (entry === `${DB_NAME}.sqlite`) matches.push(full);
      }
    };
    walk(stateRoot);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      console.error(`Multiple ${DB_NAME}.sqlite files found; set D1_LOCAL_PATH to disambiguate:`, matches);
      process.exit(1);
    }
  }
  console.error(
    `Could not locate the local D1 sqlite for "${DB_NAME}". Set D1_LOCAL_PATH to the .sqlite file ` +
      `(e.g. D1_LOCAL_PATH=.wrangler/state/v3/d1/<id>/${DB_NAME}.sqlite bun scripts/backfill-data-connection-fingerprints.ts).`
  );
  process.exit(1);
}

const db = new Database(resolveDbPath());

// Ensure the schema from migration 0029 is present (idempotent). If the
// migration has not been applied to this local DB yet, apply just the column +
// index so the backfill has somewhere to write.
db.exec(
  `CREATE TABLE IF NOT EXISTS _tmp_fingerprint_probe (id TEXT);
   DROP TABLE _tmp_fingerprint_probe;`
);
const hasColumn = db
  .query<{ name: string }, []>("PRAGMA table_info(data_connections)")
  .all()
  .some((c) => c.name === 'fingerprint');
if (!hasColumn) {
  console.log('fingerprint column missing — applying migration 0029 schema locally...');
  db.exec('ALTER TABLE data_connections ADD COLUMN fingerprint TEXT;');
  db.exec('CREATE INDEX IF NOT EXISTS data_connections_org_fingerprint_idx ON data_connections (org_id, fingerprint);');
}

const rows = db
  .query<{ id: string; org_id: string; name: string; db_type: string; config_json: string }, []>(
    'SELECT id, org_id, name, db_type, config_json FROM data_connections'
  )
  .all();

console.log(`Backfilling fingerprint for ${rows.length} data_connections rows...`);
let updated = 0;
for (const row of rows) {
  let config: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.config_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed as Record<string, unknown>;
  } catch {
    config = {};
  }
  const fingerprint = computeConnectionFingerprint(row.db_type, config);
  db.exec(`UPDATE data_connections SET fingerprint = '${fingerprint.replace(/'/g, "''")}' WHERE id = '${row.id.replace(/'/g, "''")}'`);
  updated++;
}

console.log(`Updated ${updated} rows.`);

// Duplicate report: group by (org_id, fingerprint), show groups with > 1 row.
const duplicates = db
  .query<{ org_id: string; fingerprint: string; n: number }, []>(
    `SELECT org_id, fingerprint, COUNT(*) AS n
       FROM data_connections
      WHERE fingerprint IS NOT NULL
      GROUP BY org_id, fingerprint
     HAVING COUNT(*) > 1
      ORDER BY n DESC, org_id`
  )
  .all();

if (duplicates.length === 0) {
  console.log('No same-org duplicate connections found.');
} else {
  console.log(`\n=== ${duplicates.length} duplicate fingerprint group(s) found ===`);
  for (const group of duplicates) {
    const members = db
      .query<{ id: string; name: string }, [string, string]>(
        'SELECT id, name FROM data_connections WHERE org_id = ? AND fingerprint = ? ORDER BY name'
      )
      .all(group.org_id, group.fingerprint);
    console.log(`\norg_id=${group.org_id}  (${group.n} connections):`);
    for (const m of members) {
      console.log(`  - ${m.id}  "${m.name}"`);
    }
  }
  console.log('\nThese are pre-existing duplicates. Clean them up manually before adding a UNIQUE(org_id, fingerprint) constraint.');
}

console.log('Backfill complete.');
