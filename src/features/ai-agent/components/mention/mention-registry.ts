'use client';

import type { OutgoingMention } from '../../utils/workspace';

/**
 * P3 @ mention registry: label -> wire target. The composer keeps `@label`
 * as plain text (per spec); the send path resolves labels back to
 * {type,id|ref} here. Last-write-wins on collisions; chip removal
 * unregisters so stale `@name` text degrades to plain text (never a
 * wrong pin).
 */

const registry = new Map<string, OutgoingMention>();

export function registerMention(label: string, target: OutgoingMention): void {
  registry.set(label, target);
}

export function unregisterMention(label: string): void {
  registry.delete(label);
}

/** Longest-label-first substring match against the outgoing prompt. */
export function resolveMentions(prompt: string): OutgoingMention[] {
  const labels = [...registry.keys()].toSorted((a, b) => b.length - a.length);
  const out: OutgoingMention[] = [];
  const seen = new Set<string>();
  for (const label of labels) {
    if (!label || !prompt.includes(`@${label}`)) continue;
    const target = registry.get(label);
    if (!target) continue;
    const key = JSON.stringify(target);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(target);
  }
  return out.slice(0, 10);
}
