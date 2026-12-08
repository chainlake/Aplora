import type { Env, Identity } from '../types';
import type { VerifiedAttachment } from '../api/agent';
import { resolveWorkspaceItems, type WorkspaceItem, type WorkspaceUploadItem } from '../api/thread-items';
import { hasIndexedDocuments } from './attachment-docs';
import { parseDigest } from './file-digest';

/**
 * P2 per-turn file manifest: ONE section listing every file the agent can
 * use this turn, grouped by recency. Replaces and integrates the old
 * `buildAttachmentsPromptSection` "this turn / history images" paragraphs
 * and the `buildUploadDocumentsSection` upload-documents paragraph, so a
 * file never appears twice with contradictory instructions.
 *
 * Prompt language is English throughout (the reply language is controlled
 * separately by the request locale); quoted digests/summaries keep their
 * own language.
 *
 * Groups: new this turn (current attachments) / earlier in this thread
 * (thread uploads) / generated (dashboards, charts) / Knowledge hint.
 * Each entry: name, type, fileId, size or pages, status (needs_ocr),
 * one-line summary, how to read it.
 */

// Manifest budget (env-overridable, default ~6k chars of entries).
export const DEFAULT_MANIFEST_MAX_CHARS = 6000;
export function manifestMaxChars(env: Env): number {
  const raw = Number((env.AGENT_MANIFEST_MAX_CHARS ?? '').toString().trim());
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MANIFEST_MAX_CHARS;
}

// Small current-turn documents inline as before (avoid a tool round-trip);
// cap is intentionally smaller than ATTACHMENT_DOC_TEXT_CAP — the manifest
// + full read path covers the rest.
export const DEFAULT_MANIFEST_INLINE_DOC_CHARS = 4000;
export function manifestInlineDocChars(env: Env): number {
  const raw = Number((env.AGENT_MANIFEST_INLINE_DOC_CHARS ?? '').toString().trim());
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MANIFEST_INLINE_DOC_CHARS;
}

function formatBytes(size: number | null | undefined): string {
  if (typeof size !== 'number' || size <= 0) return 'size unknown';
  if (size < 1024) return `${size} B`;
  if (size < 1048576) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1048576).toFixed(1)} MB`;
}

function digestOneLiner(item: WorkspaceUploadItem): string {
  const digest = parseDigest({ digest_json: item.digestJson ?? null });
  if (!digest) {
    if (item.digestStatus === 'failed') return 'Digest generation failed; read via tools.';
    return 'Digest generating; read via tools or schema.';
  }
  // Scanned files: never invent content. Point the user at the in-context
  // "extract text" action (the button label follows the UI language —
  // e.g. 'Extract text'), then wait for them to ask again after OCR.
  if (digest.needsOcr) return 'Appears to be a scanned file (needs_ocr) with no readable text. Tell the user this in their own language and point them at the "extract text" action on the file card (the button label follows the UI language); do not retry reading on your own.';
  if (digest.summary) return digest.summary;
  const parts: string[] = [];
  if (digest.kind === 'table' && digest.sheets?.length) {
    const names = digest.sheets.map((s) => `${s.name} (${s.rows} rows)`).join(', ');
    parts.push(`${digest.sheets.length} sheet(s): ${names}`);
  } else {
    if (digest.pages) parts.push(`${digest.pages} pages`);
    if (digest.chars) parts.push(`${digest.chars} chars`);
    if (digest.title && digest.title !== item.name) parts.push(`"${digest.title}"`);
  }
  if (digest.caption) parts.push(`Image: ${digest.caption.slice(0, 80)}`);
  if (digest.outline?.length) parts.push(`Outline: ${digest.outline.slice(0, 3).join(' / ')}`);
  return parts.join('; ') || (digest.kind === 'table' ? 'Table; describe via describe_file.' : 'Read via read_file.');
}

/**
 * Build the manifest section. `current` = this turn's verified attachments
 * (also the referent of a bare "this/these"); everything else comes from
 * `thread_items` (resolveWorkspaceItems already filters removed rows).
 * in_context = 0 items stay out — unless explicitly @ mentioned this turn
 * (`mentionRefs`), which temporarily re-enables them for this round only.
 */
export async function buildThreadFilesManifest(
  env: Env,
  ctx: Identity,
  threadId: string,
  current: VerifiedAttachment[],
  historyImageNames: string[] = [],
  mentionRefs: string[] = []
): Promise<string> {
  const maxChars = manifestMaxChars(env);
  let items: WorkspaceItem[] = [];
  try {
    items = await resolveWorkspaceItems(env, ctx, threadId);
  } catch {
    items = [];
  }
  const currentIds = new Set(current.map((a) => a.fileId));
  const mentioned = new Set(mentionRefs);
  // in_context = 0 stays out unless @ mentioned this turn (temporary).
  const inContext = items.filter((i) => i.inContext !== false);
  const outOfContextMentioned = items.filter((i) => i.inContext === false && mentioned.has(i.refId));

  // Current-turn files: one pointer line each. Full per-turn detail
  // (pixels note, table schema/samples, inlined doc text) lives in
  // buildAttachmentsPromptSection + the user-message prefix — the
  // manifest must not repeat it with different wording.
  const newLines: string[] = [];
  for (const a of current) {
    const label = a.kind === 'image' ? 'image (pixels attached)' : a.kind === 'table' ? 'table' : 'document';
    newLines.push(`- "${a.name}" (${label}, fileId \`${a.fileId}\`) — see "Attached files (this turn)".`);
  }

  const earlierLines: string[] = [];
  for (const item of [...inContext, ...outOfContextMentioned]) {
    if (item.itemType !== 'upload' || currentIds.has(item.refId)) continue;
    const oneLiner = digestOneLiner(item);
    const temp = item.inContext === false ? ' (mentioned this turn, temporarily in context)' : '';
    const access =
      item.kind === 'table'
        ? 'describe with `describe_file` first, then query with `query_file`'
        : item.kind === 'image'
          ? 'read the summary first, use `view_image` for details'
          : 'read with `read_file` by page or keyword';
    const status = item.expiresInDays != null ? ` (temporary, expires in ${item.expiresInDays} day(s))` : '';
    earlierLines.push(
      `- "${item.name}" (${item.kind === 'table' ? 'table' : item.kind === 'image' ? 'image' : item.kind === 'audio' ? 'audio' : 'document'}, fileId \`${item.refId}\`${status}${temp}) — ${oneLiner} ${access}.`
    );
  }

  // P3 pinned items: user-fixed context, preferred over search. Unavailable
  // (revoked/deleted) pins render as such without content — never leak.
  const pinnedLines: string[] = [];
  for (const item of [...inContext, ...outOfContextMentioned]) {
    if (item.itemType === 'knowledge_doc') {
      pinnedLines.push(
        item.available
          ? `- "${item.name}" (Knowledge document, fileId \`${item.refId}\`) — ${item.summary ?? `${item.pages ?? '?'} pages`}. Read with \`read_file\` by page/keyword, or locate passages with \`search_knowledge\`.`
          : `- "${item.name}" (Knowledge document, fileId \`${item.refId}\`) — **unavailable (access revoked or deleted)**; do not cite its content, tell the user the document is unavailable.`
      );
    } else if (item.itemType === 'db_table') {
      const cols = item.columns.slice(0, 12).map((c) => `${c.name} (${c.type})`).join(', ');
      const more = item.columns.length > 12 ? `… +${item.columns.length - 12} more columns` : '';
      const at = `${item.connectionName ?? item.connectionId}.${item.database}${item.schema ? `.${item.schema}` : ''}.${item.table}`;
      pinnedLines.push(
        item.available
          ? `- table ${at} (refId \`${item.refId}\`) columns: ${cols}${more} — fetch rows with the existing data tools (a pin is a hint, not an authorization).`
          : `- table ${at} (refId \`${item.refId}\`) — **unavailable (access revoked or deleted)**; do not query it, tell the user the table is unavailable.`
      );
    }
  }

  const generatedLines: string[] = [];
  for (const item of inContext) {
    if (item.itemType === 'dashboard') {
      generatedLines.push(`- dashboard "${item.title}" (refId \`${item.refId}\`) — answer from its content directly, or adjust it with the dashboard tools.`);
    } else if (item.itemType === 'chart') {
      generatedLines.push(`- chart "${item.title ?? item.refId}" (refId \`${item.refId}\`) — an already generated asset, cite it directly.`);
    }
  }

  let knowledgeLine = '';
  try {
    if (await hasIndexedDocuments(env, ctx)) {
      knowledgeLine =
        'Some Knowledge documents are indexed for search: for whole-library questions use `search_knowledge` (cite title + section) instead of reading files one by one with `read_file`.';
    }
  } catch {
    knowledgeLine = '';
  }

  const toolGuide =
    'Tool choice: tables → `describe_file` then `query_file`; documents → `describe_file` then `read_file` (by page/keyword); images → summary first, `view_image` for details; whole-library questions → `search_knowledge`; list all session files with `list_session_files`; on failure, answer from the summary first.';

  const sections: string[] = ['## Thread files (this conversation)', toolGuide];
  if (newLines.length) sections.push(`### New this turn\n${newLines.join('\n')}`);
  if (pinnedLines.length) sections.push(`### User-pinned context (prefer these)\n${pinnedLines.join('\n')}`);
  if (earlierLines.length) sections.push(`### Earlier in this thread\n${earlierLines.join('\n')}`);
  if (generatedLines.length) sections.push(`### Generated\n${generatedLines.join('\n')}`);
  if (knowledgeLine) sections.push(`### Knowledge\n${knowledgeLine}`);
  if (historyImageNames.length) {
    sections.push(
      `### Pixels attached below\n${historyImageNames.map((n) => `- "${n}" (pixels attached to the user message below; answer from them directly)`).join('\n')}`
    );
  }
  if (!newLines.length && !earlierLines.length && !generatedLines.length && !pinnedLines.length) {
    return '';
  }
  let out = sections.join('\n\n');
  if (out.length <= maxChars) return out;
  // Over budget: keep new this turn + generated, fold earlier behind list_session_files.
  const folded = [
    '## Thread files (this conversation)',
    toolGuide,
    ...(newLines.length ? [`### New this turn\n${newLines.join('\n')}`] : []),
    ...(generatedLines.length ? [`### Generated\n${generatedLines.join('\n')}`] : []),
    `${earlierLines.length} more thread file(s) not listed — use \`list_session_files\` to see them.`,
    ...(knowledgeLine ? [`### Knowledge\n${knowledgeLine}`] : [])
  ].join('\n\n');
  if (folded.length <= maxChars) return folded;
  return `${folded.slice(0, maxChars)}…[truncated, use list_session_files]`;
}
