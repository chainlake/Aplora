/**
 * Minimal SKILL.md frontmatter parser + validator.
 *
 * The gateway has no YAML dependency, and skills only need the Agent Skills
 * spec subset (name, description, license, compatibility, metadata,
 * allowed-tools). This parser supports exactly that subset: top-level
 * `key: value` scalars (plain, single/double-quoted, block `>`/`|` folds)
 * plus one-level `metadata:` string maps. Anything else is rejected
 * rather than guessed.
 */

import {
  SKILL_COMPATIBILITY_MAX,
  SKILL_DESCRIPTION_MAX,
  SKILL_NAME_MAX,
  SKILL_NAME_RE,
} from './types';

export interface ParsedSkillFile {
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  body: string;
}

function stripQuotes(value: string): string {
  const t = value.trim();
  if (t.length >= 2) {
    const first = t[0];
    const last = t[t.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      const inner = t.slice(1, -1);
      if (first === '"') return inner.replace(/\\"/g, '"').replace(/\\n/g, '\n');
      return inner.replace(/''/g, "'");
    }
  }
  return t;
}

function unfoldBlock(lines: string[], start: number): { text: string; next: number } {
  const parts: string[] = [];
  let i = start;
  const first = (lines[i] ?? '').trim();
  const folded = first.startsWith('>');
  // `description: >-` marker line itself carries no content.
  i += 1;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === '') {
      parts.push('');
      i += 1;
      continue;
    }
    if (!/^[ \t]/.test(line)) break;
    parts.push(line.trim());
    i += 1;
  }
  const text = folded ? parts.join(' ') : parts.join('\n');
  return { text, next: i };
}

/**
 * Parse `---\n<frontmatter>\n---\n<body>`. Throws on any malformed input —
 * callers convert to `{ error }` tool results / registry skips.
 */
export function parseSkillFile(raw: string, sourceLabel = 'SKILL.md'): ParsedSkillFile {
  const text = raw.replace(/^\uFEFF/, '');
  const match = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/);
  if (!match) throw new Error(`${sourceLabel}: missing YAML frontmatter (expected --- block followed by Markdown).`);
  const front = match[1] ?? '';
  const body = (match[2] ?? '').trim();
  if (!body) throw new Error(`${sourceLabel}: SKILL.md body is empty.`);

  const lines = front.split(/\r?\n/);
  const fields = new Map<string, string>();
  let metadata: Record<string, string> | undefined;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim() || line.trim().startsWith('#')) {
      i += 1;
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+):[ \t]*(.*)$/);
    if (!kv) throw new Error(`${sourceLabel}: invalid frontmatter line: ${line.trim().slice(0, 80)}`);
    const key = kv[1]!;
    let value = (kv[2] ?? '').trim();
    if (value === '>' || value === '>- ' || value.startsWith('>') || value.startsWith('|')) {
      const unfolded = unfoldBlock(lines, i);
      value = unfolded.text;
      i = unfolded.next;
      fields.set(key, value);
      continue;
    }
    if (key === 'metadata' && value === '') {
      metadata = {};
      i += 1;
      while (i < lines.length && /^[ \t]+/.test(lines[i]!)) {
        const sub = lines[i]!.trim();
        if (sub && !sub.startsWith('#')) {
          const sm = sub.match(/^([A-Za-z0-9_-]+):[ \t]*(.*)$/);
          if (!sm) throw new Error(`${sourceLabel}: invalid metadata line: ${sub.slice(0, 80)}`);
          metadata[sm[1]!] = stripQuotes(sm[2] ?? '');
        }
        i += 1;
      }
      continue;
    }
    fields.set(key, stripQuotes(value));
    i += 1;
  }

  const name = (fields.get('name') ?? '').trim();
  const description = (fields.get('description') ?? '').trim();
  if (!name) throw new Error(`${sourceLabel}: frontmatter.name is required.`);
  if (!description) throw new Error(`${sourceLabel}: frontmatter.description is required.`);
  validateSkillName(name, sourceLabel);
  if (description.length > SKILL_DESCRIPTION_MAX) {
    throw new Error(`${sourceLabel}: frontmatter.description exceeds ${SKILL_DESCRIPTION_MAX} chars.`);
  }
  const compatibility = fields.get('compatibility');
  if (compatibility !== undefined && (compatibility.trim().length === 0 || compatibility.length > SKILL_COMPATIBILITY_MAX)) {
    throw new Error(`${sourceLabel}: frontmatter.compatibility must be 1-${SKILL_COMPATIBILITY_MAX} chars.`);
  }
  return {
    name,
    description,
    ...(fields.get('license') ? { license: fields.get('license')!.trim() } : {}),
    ...(compatibility ? { compatibility: compatibility.trim() } : {}),
    ...(metadata ? { metadata } : {}),
    body,
  };
}

export function validateSkillName(name: string, sourceLabel = 'skill'): void {
  if (name.length === 0 || name.length > SKILL_NAME_MAX) {
    throw new Error(`${sourceLabel}: skill name must be 1-${SKILL_NAME_MAX} chars.`);
  }
  if (!SKILL_NAME_RE.test(name) || name.startsWith('-') || name.endsWith('-') || name.includes('--')) {
    throw new Error(
      `${sourceLabel}: invalid skill name "${name}" (lowercase alphanumeric + hyphens, no leading/trailing/double hyphens).`
    );
  }
}
