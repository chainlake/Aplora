// DB <-> LiteLLM model parity check (D3, option b).
//
// Every enabled row in ai_shared_models is sent to LiteLLM verbatim as
// `model` (= LiteLLM model_name). LiteLLM 400s unknown ids, so any active
// DB model without a model_list entry is a live 400 for that model.
// Run in-cluster (same env as the gateway: DATABASE_* + CHAINLAKE_DB_PASSWORD)
// or locally with CHAINLAKE_PG_URL (same convention as scripts/migrate):
//
//   bun run scripts/check-litellm-model-parity.ts <path/to/litellm-config.yaml>
//
// The LiteLLM config path must be passed explicitly (it lives with the
// LiteLLM deployment, outside this repo).
// Exit 0 = parity, 1 = at least one active DB model has no LiteLLM entry.
import postgres from 'postgres';
import { readFileSync, existsSync } from 'node:fs';
import { buildDatabaseUrlFromEnv } from '../src/lib/db-postgres-adapter';

function litellmModelNames(configPath: string): string[] {
  const raw = readFileSync(configPath, 'utf-8');
  const names: string[] = [];
  // The ConfigMap wraps config.yaml in a `config.yaml: |` block; entries are
  // `- model_name: <id>` lines. A line regex is enough — no YAML dep needed.
  for (const line of raw.split('\n')) {
    const match = line.match(/^\s*-\s*model_name:\s*["']?([^"'\s]+)["']?\s*$/);
    if (match) names.push(match[1]);
  }
  return [...new Set(names)];
}

const configPath = process.argv[2];
if (!configPath) {
  console.error('Usage: bun run scripts/check-litellm-model-parity.ts <path/to/litellm-config.yaml>');
  process.exit(2);
}
if (!existsSync(configPath)) {
  console.error(`LiteLLM config not found: ${configPath}`);
  process.exit(2);
}

const explicitUrl = process.env.CHAINLAKE_PG_URL;
const sql = explicitUrl
  ? postgres(explicitUrl, { ssl: 'require', max: 1 })
  : postgres(buildDatabaseUrlFromEnv(), { max: 1 });

const rows = await sql<{ model: string; name: string }[]>`
  SELECT m.model AS model, m.name AS name
  FROM ai_shared_models m WHERE m.enabled = 1 ORDER BY m.name`;
await sql.end();

const configured = litellmModelNames(configPath);
const configuredSet = new Set(configured);
const missing = rows.filter((row) => !configuredSet.has(row.model));
const dbSet = new Set(rows.map((row) => row.model));
const stale = configured.filter((name) => !dbSet.has(name));

console.log(`DB active platform models: ${rows.length}, LiteLLM entries: ${configured.length}`);
for (const row of rows) {
  console.log(`  ${configuredSet.has(row.model) ? 'OK     ' : 'MISSING'} ${row.model} (${row.name})`);
}
if (stale.length) {
  console.log('Stale LiteLLM entries (no active DB model — harmless, consider pruning):');
  for (const name of stale) console.log(`  STALE   ${name}`);
}
if (missing.length) {
  console.error(
    `\nFAIL: ${missing.length} active DB model(s) would 400 via LiteLLM. ` +
      'Add model_list entries to your LiteLLM config.'
  );
  process.exit(1);
}
console.log('\nPASS: every active platform model has a LiteLLM entry.');
