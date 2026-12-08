import type { WebSourceFile } from './types';

/**
 * Web-ingested sources (`GET /api/web/sources`). The Knowledge list/detail
 * APIs do not carry `origin_url`, so web attribution is joined client-side
 * by `fileId` — no Gateway shape change, no new query on the critical path
 * (the query below is cached and shared by list + detail).
 */

/**
 * Display host for the origin badge. Returns null when the URL is missing
 * or unparseable — callers fall back to a generic "Web" label.
 */
export function webSourceDomain(originUrl: string | null | undefined): string | null {
  if (!originUrl) return null;
  try {
    const host = new URL(originUrl).hostname.trim().toLowerCase();
    return host || null;
  } catch {
    return null;
  }
}

export function buildWebSourceMap(files: WebSourceFile[]): Map<string, WebSourceFile> {
  return new Map(files.map((file) => [file.fileId, file]));
}
