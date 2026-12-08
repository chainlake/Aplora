'use client';

import { gatewayApiUrl } from '@/lib/gateway-client';

/** Attachment kind. The `kind` returned by the upload response is the source
 * of truth once the file is on the server; the client-side `kindOf()` below
 * is pre-upload UI only (thumbnail vs. chip). */
export type AgentAttachmentKind = 'image' | 'document' | 'table' | 'audio' | 'other';

export interface AgentAttachmentSheet {
  name: string;
  columns: string[];
  rowCount: number;
  previewRows: unknown[][];
  derivedKey: string | null;
}

export interface AgentAttachment {
  fileId: string;
  name: string;
  mime: string;
  sizeBytes: number;
  kind: AgentAttachmentKind;
  /** P2: document page count from the Gateway (null when unknown). */
  pages?: number | null;
  /** Plan 009: per-sheet table metadata from the upload/list response (absent = legacy single raw table). */
  sheets?: AgentAttachmentSheet[];
  /** Plan 009 P3: workbook capped at the first 20 sheets server-side. */
  sheetsTruncated?: boolean;
  /** Plan 009: server-reported expiry (list + 201 carry `expired`). */
  expired?: boolean;
  expiresAt?: string;
  /** Plan 009: client-selected sheet name (sent as `sheet` with the turn). */
  sheet?: string;
}

/** Fail-fast client cap. Duplicates the backend `AGENT_UPLOAD_MAX_BYTES`
 * ConfigMap (25MB) — raise both together.
 * ClickHouse path (future, comment only): very large table files could
 * bypass this client cap via a presigned direct-to-storage upload and be
 * registered server-side — the gateway 413 (`file_too_large` + limitBytes)
 * stays the enforcement point either way. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

/** MIME allowlist for the composer. Subset of the backend allowlist
 * (backend also accepts text/*, msword, x-m4a, …); HEIC is deliberately
 * excluded — rejected with a toast in v1 (see `isHeicFile`). */
export const ACCEPT_MAP: Record<string, string[]> = {
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/webp': ['.webp'],
  'image/gif': ['.gif'],
  'application/pdf': ['.pdf'],
  'text/plain': ['.txt'],
  'text/markdown': ['.md', '.markdown'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['.pptx'],
  'text/html': ['.html', '.htm'],
  'text/csv': ['.csv'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
  'application/vnd.ms-excel': ['.xls'],
  'audio/webm': ['.webm'],
  'audio/mp4': ['.mp4', '.m4a'],
  'audio/mpeg': ['.mp3'],
  'audio/ogg': ['.ogg']
};

const ACCEPT_EXTENSIONS = new Set(
  Object.values(ACCEPT_MAP)
    .flat()
    .map((ext) => ext.toLowerCase())
);

/** `accept` string for the hidden `<input type=file>`. */
export const ACCEPT_STRING = Object.entries(ACCEPT_MAP)
  .flatMap(([mime, extensions]) => [mime, ...extensions])
  .join(',');

/** Pre-upload UI hint only — the upload response `kind` wins afterwards. */
export function kindOf(mime: string): AgentAttachmentKind {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (
    mime === 'text/csv' ||
    mime === 'application/vnd.ms-excel' ||
    mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ) {
    return 'table';
  }
  if (
    mime === 'application/pdf' ||
    mime.startsWith('text/') ||
    mime === 'application/msword' ||
    mime.includes('wordprocessing') ||
    mime.includes('presentationml')
  ) {
    return 'document';
  }
  return 'other';
}

/** HEIC input is rejected with a toast in v1 (see plan 007 scope). */
export function isHeicFile(file: File): boolean {
  if (file.type === 'image/heic' || file.type === 'image/heif') return true;
  const name = file.name.toLowerCase();
  return name.endsWith('.heic') || name.endsWith('.heif');
}

/** True when the file matches the allowlist by MIME or by extension
 * (some systems report e.g. `.xlsx` as `application/zip` or `.csv` with an
 * empty MIME, so the extension fallback matters). */
export function isSupportedFile(file: File): boolean {
  if (file.type && ACCEPT_MAP[file.type]) return true;
  const name = file.name.toLowerCase();
  for (const ext of ACCEPT_EXTENSIONS) {
    if (name.endsWith(ext)) return true;
  }
  return false;
}

const MAX_IMAGE_SIDE_PX = 2048;
const JPEG_QUALITY = 0.85;
const PNG_PASSTHROUGH_BYTES = 5 * 1024 * 1024;

/** Downscale large images via canvas before upload. PNG screenshots stay
 * PNG when under 5MB; GIFs are never recompressed (keeps animation);
 * everything else becomes JPEG 0.85 capped at 2048px on the long side.
 * Non-images pass through untouched. Never throws — falls back to the
 * original file when the browser can't decode it. */
export async function compressImage(file: File): Promise<File> {
  try {
    if (!file.type.startsWith('image/')) return file;
    if (file.type === 'image/gif') return file;
    if (file.type === 'image/png' && file.size < PNG_PASSTHROUGH_BYTES) return file;
    if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return file;

    const bitmap = await createImageBitmap(file).catch(() => null);
    if (!bitmap) return file;
    const scale = Math.min(1, MAX_IMAGE_SIDE_PX / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.type === 'image/jpeg') {
      bitmap.close();
      return file;
    }
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) {
      bitmap.close();
      return file;
    }
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY)
    );
    if (!blob) return file;
    const name = file.name.replace(/\.(png|webp|jpeg)$/i, '.jpg');
    return new File([blob], name, { type: 'image/jpeg' });
  } catch {
    return file;
  }
}

/** Browser URL for an uploaded file's bytes (thumbnails, message images). */
export function attachmentContentUrl(fileId: string): string {
  return gatewayApiUrl(`/api/ai-chat/files/${encodeURIComponent(fileId)}/content`);
}
