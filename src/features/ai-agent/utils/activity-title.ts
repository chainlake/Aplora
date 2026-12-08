/**
 * Activity titles: one-line, action-first labels for a run's thinking rows.
 *
 * Deliberately dependency-free (no imports at all) so the node unit suite can
 * cover it — same pattern as official-seeds / dashboard-card-select.
 */

/**
 * Strip a third-person / first-person subject and a "plans to / will" preamble
 * from an activity title so it starts with the action itself
 * ("Agent plans to inspect the schema" → "Inspect the schema").
 *
 * Root cause it guards: the gateway summarizer used to be told to summarize
 * "an AI agent's private thinking", so models echoed that framing and every
 * row read "Agent plans to …". The prompt now asks for a bare action, and this
 * keeps already-persisted summaries clean too. Mirrors the gateway's
 * `normalizeActivitySummary` — keep the two in sync.
 */
/**
 * Strip markdown emphasis delimiters for one-line trace titles while keeping
 * snake_case identifiers intact (`bsc_dex_swap` must survive: a blanket `_`
 * removal collapsed it to `bscdexswap`). Double markers first so `**bold**`
 * is not eaten as two single-`*` pairs; the single underscore pair only
 * fires at non-word boundaries.
 */
export function stripMarkdownEmphasis(raw: string): string {
  return raw
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__([^_]+?)__/g, '$1')
    .replace(/\*([^*\n]+?)\*/g, '$1')
    .replace(/(?<!\w)_([^_\n]+?)_(?!\w)/g, '$1');
}

export function stripActivitySubject(raw: string): string {
  let title = raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'“‘]+|["'”’]+$/g, '')
    .replace(/[.\u3002]+$/, '')
    .trim();
  if (!title) return '';
  // Subject the model echoed from being told it summarizes "an AI agent".
  title = title.replace(/^(?:the\s+)?(?:ai\s+|assistant\s+)?(?:agent|assistant|model)\b\s*/i, '');
  // Planning preamble — the action follows it.
  title = title.replace(
    /^(?:plans?\s+to|is\s+planning\s+to|is\s+going\s+to|will|wants?\s+to|needs?\s+to|intends?\s+to|aims?\s+to)(?:\s+|$)/i,
    ''
  );
  // First person ("I will…", "I'm going to…").
  title = title.replace(/^(?:i(?:'m| am)\s+going\s+to|i\s+will|i(?:'ll)?)(?:\s+|$)/i, '');
  title = title.trim();
  if (!title) return '';
  return title.charAt(0).toUpperCase() + title.slice(1);
}
