/**
 * Regenerate the embedded skill bundle:
 *
 *   bun run scripts/generate-skills.ts
 *
 * Reads <gateway-root>/skills/*\/SKILL.md (+ references|scripts|assets)
 * and writes src/agents/skill-runtime/skills.generated.ts as a checked-in
 * string map. The gateway runtime (Workers-compatible, no node:fs) serves
 * skills from that bundle; the skills/ directory stays the source of truth.
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const skillsDir = join(root, 'skills');
const outFile = join(root, 'src', 'agents', 'skill-runtime', 'skills.generated.ts');

const ALLOWED_TOP = new Set(['references', 'scripts', 'assets']);

function walk(dir: string, rel: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(join(dir, rel));
  } catch {
    return;
  }
  for (const entry of entries.sort()) {
    if (entry.startsWith('.')) continue;
    const relPath = rel ? `${rel}/${entry}` : entry;
    const abs = join(dir, relPath);
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      const top = relPath.split('/')[0]!;
      if (rel === '' && !ALLOWED_TOP.has(top)) continue;
      walk(dir, relPath, out);
    } else if (st.isFile()) {
      const top = relPath.split('/')[0]!;
      if (relPath !== 'SKILL.md' && !ALLOWED_TOP.has(top)) continue;
      if (Buffer.byteLength(readFileSync(abs, 'utf-8'), 'utf-8') > 128 * 1024) {
        console.warn(`skip oversize skill file (kept on disk, not bundled): ${relPath}`);
        continue;
      }
      out.push(relPath);
    }
  }
}

const files: Record<string, string[]> = {};
for (const skill of readdirSync(skillsDir).sort()) {
  if (skill.startsWith('.')) continue;
  const abs = join(skillsDir, skill);
  try {
    if (!statSync(abs).isDirectory()) continue;
    if (!statSync(join(abs, 'SKILL.md')).isFile()) {
      console.warn(`skip ${skill}: missing SKILL.md`);
      continue;
    }
  } catch {
    continue;
  }
  const rels: string[] = [];
  walk(abs, '', rels);
  files[skill] = rels;
}

const bundle: Record<string, string> = {};
for (const [skill, rels] of Object.entries(files)) {
  for (const rel of rels) {
    const content = readFileSync(join(skillsDir, skill, rel), 'utf-8');
    bundle[`${skill}/${rel}`] = content;
  }
}

const header = `/**
 * GENERATED — do not edit by hand.
 * Source of truth: <gateway-root>/skills/.
 * Regenerate: bun run scripts/generate-skills.ts
 */
`;
const body = `export const SKILL_FILES: Record<string, string> = ${JSON.stringify(bundle, null, 2)};\n`;
writeFileSync(outFile, header + body);
const names = Object.keys(files).sort();
console.log(`bundled ${Object.keys(bundle).length} files across ${names.length} skills: ${names.join(', ')}`);
