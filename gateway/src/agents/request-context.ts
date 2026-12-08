import type { Env, Identity } from '../types';
import type { VerifiedAttachment } from '../api/agent';
import { buildUploadsPromptSection } from '../api/uploads-query';
import { buildUploadDocumentsSection, listUploadDocuments } from './attachment-docs';
import {
  getDefaultConnection,
  isNoDataSourceConfiguredError
} from '../connectors/connector';

/**
 * Request context probes (extracted from service.ts, zero behavior change).
 *
 * Resolves the default connection and the file-answerability probes once
 * per turn. Both the mode decision (file-only vs conversational fallback)
 * and the system-prompt assembly consume this — resolved here so the
 * catalog is never read twice.
 */
export interface AgentRequestContext {
  conn: Awaited<ReturnType<typeof getDefaultConnection>> | null;
  uploadsProbe: string;
  documentsProbe: string;
  fileOnlyMode: boolean;
}

export async function resolveRequestContext(
  env: Env,
  ctx: Identity,
  input: { attachments: VerifiedAttachment[] }
): Promise<AgentRequestContext> {
  const attachments = input.attachments;
  let conn: Awaited<ReturnType<typeof getDefaultConnection>> | null;
try {
  conn = await getDefaultConnection(env, ctx);
} catch (connError) {
  if (!isNoDataSourceConfiguredError(connError)) throw connError;
  conn = null;
}
// File-only answerability with no live source comes from two
// conn-independent origins: freshly attached table files (read via
// `query_file` through DuckDB) and the caller's persistent upload
// tables (read via the `__uploads__` data tools). Probe the uploads
// catalog here — `buildUploadsPromptSection` only touches D1/MinIO
// metadata — so turns about previously uploaded files (no fresh
// attachment) also continue to the file-only main path below
// instead of the conversational fallback. Anything with neither
// keeps that fallback (greetings, capabilities questions, etc.).
let uploadsProbe = '';
if (conn === null) {
  try {
    uploadsProbe = await buildUploadsPromptSection(env, ctx);
  } catch {
    uploadsProbe = '';
  }
}
// Uploaded documents (PDFs/Word, …) are answerable too, via the
// `read_upload_document` tool — a document-only turn must reach the
// main path, not the conversational fallback. Listed for the model
// further below; probed here for the mode decision.
let documentsProbe = '';
if (conn === null) {
  try {
    documentsProbe = buildUploadDocumentsSection(await listUploadDocuments(env, ctx));
  } catch {
    documentsProbe = '';
  }
}
const fileOnlyMode =
  conn === null &&
  (attachments.some((attachment) => attachment.kind === 'table') || uploadsProbe !== '' || documentsProbe !== '');
  return { conn, uploadsProbe, documentsProbe, fileOnlyMode };
}
