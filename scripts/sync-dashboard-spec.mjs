#!/usr/bin/env node
// Re-sync the console Spec v2 mirror files from the gateway canonical source.
// Usage: npm run sync:dashboard-spec
// The gateway repo must be checked out as a sibling of this repo:
//   <root>/chainlake-console  +  <root>/chainlake-gateway
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const gatewayAgents = resolve(root, '..', 'chainlake-gateway', 'src', 'agents');
const destDir = join(root, 'src', 'features', 'ai-agent', 'dashboard');

const HEADER = (name, canonical) => `/**
 * Unified Chart/Dashboard Spec v2 — CONSOLE MIRROR.
 *
 * Canonical source: chainlake-gateway \`src/agents/${canonical}\`.
 * This file MUST stay semantically identical to the canonical file (only this
 * header and import paths/extensions differ); the consistency test
 * (\`spec-v2.consistency.test.ts\`) compares both schemas structurally and
 * fails on any drift. To change: edit the gateway canonical first, then run
 * \`npm run sync:dashboard-spec\`.
 */
`;

function sync(canonicalName, mirrorName) {
  const src = readFileSync(join(gatewayAgents, canonicalName), 'utf8');
  const idx = src.indexOf('import { z }');
  if (idx < 0) throw new Error(`no zod import found in ${canonicalName}`);
  let body = src.slice(idx);
  body = body.replaceAll("from './dashboard-spec'", "from './spec-v2.ts'");
  body = body.replaceAll("from './dashboard-spec.ts'", "from './spec-v2.ts'");
  writeFileSync(join(destDir, mirrorName), `${HEADER(mirrorName, canonicalName)}\n${body}`);
  console.log(`synced ${mirrorName} <- ${canonicalName}`);
}

sync('dashboard-spec.ts', 'spec-v2.ts');
sync('dashboard-ops.ts', 'spec-ops.ts');
