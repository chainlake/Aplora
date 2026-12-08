'use client';

// Index-status polling for composer/history attachment tiles.
//
// After upload (201) a document/image starts async indexing (parse ->
// chunk -> embed -> ready, minutes for large files) while the tile
// previously showed nothing. This module polls
// `GET /api/knowledge/files/:fileId` with a shared per-fileId poller +
// exponential backoff, so N tiles on one file share one request chain.
// Sending is never gated: the turn path inlines parsed text live, vectors
// only power cross-turn `search_knowledge`.

import { useSyncExternalStore } from 'react';

import { getKnowledgeFile, reindexKnowledgeFile } from '@/features/knowledge/api/service';

export type IndexState =
  | { state: 'unknown' }
  | { state: 'indexing'; status: string }
  | { state: 'ready' }
  | { state: 'failed'; error: string | null }
  | { state: 'ephemeral' };

interface Entry {
  current: IndexState;
  /** Registry id once known (null while pending) — used for re-index. */
  documentId: string | null;
  /** Knowledge promotion flag from the detail payload (drives Save to Knowledge). */
  isEphemeral: boolean | null;
  listeners: Set<() => void>;
  timer: ReturnType<typeof setTimeout> | null;
  polls: number;
  inflight: boolean;
}

/** Backoff ladder between polls; terminal states stop the chain. */
const POLL_DELAYS = [2000, 2000, 5000, 5000, 15000];
/** ~12min coverage — past the 10-min orphan cutoff, then park as-is. */
const MAX_POLLS = 40;

const entries = new Map<string, Entry>();

const UNKNOWN: IndexState = { state: 'unknown' };

function delayFor(polls: number): number {
  return POLL_DELAYS[Math.min(polls, POLL_DELAYS.length - 1)]!;
}

function emit(fileId: string): void {
  const entry = entries.get(fileId);
  if (entry) {
    for (const listener of entry.listeners) listener();
  }
}

function schedule(fileId: string, delay: number): void {
  const entry = entries.get(fileId);
  if (!entry) return;
  if (entry.timer !== null) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => void poll(fileId), delay);
}

function stop(fileId: string): void {
  const entry = entries.get(fileId);
  if (entry?.timer !== null && entry?.timer !== undefined) {
    clearTimeout(entry!.timer!);
    entry!.timer = null;
  }
}

async function poll(fileId: string): Promise<void> {
  const entry = entries.get(fileId);
  if (!entry) return;
  if (entry.listeners.size === 0) {
    stop(fileId);
    entries.delete(fileId);
    return;
  }
  if (entry.inflight) return;
  entry.inflight = true;
  entry.polls += 1;
  try {
    const detail = await getKnowledgeFile(fileId);
    if (detail.documentId) entry.documentId = detail.documentId;
    entry.isEphemeral = detail.isEphemeral;
    if (detail.status === 'ephemeral') {
      // Conversation-only file, never indexed: terminal, no polling.
      // (Save flips it server-side; the save path re-kicks explicitly.)
      entry.current = { state: 'ephemeral' };
      stop(fileId);
    } else if (detail.status === 'ready') {
      entry.current = { state: 'ready' };
      stop(fileId);
    } else if (detail.status === 'failed') {
      entry.current = { state: 'failed', error: detail.error };
      stop(fileId);
    } else {
      entry.current = { state: 'indexing', status: detail.status };
      if (entry.polls < MAX_POLLS) schedule(fileId, delayFor(entry.polls));
    }
  } catch (error) {
    // 404 = upload gone/expired (terminal); anything else is transient
    // (rolling update, blip) — keep polling within budget.
    const message = error instanceof Error ? error.message : String(error);
    if (/404/.test(message)) {
      entry.current = { state: 'failed', error: 'Upload expired or was removed.' };
      stop(fileId);
    } else if (entry.polls < MAX_POLLS) {
      schedule(fileId, delayFor(entry.polls));
    }
  } finally {
    entry.inflight = false;
  }
  emit(fileId);
}

function ensureEntry(fileId: string): Entry {
  let entry = entries.get(fileId);
  if (!entry) {
    entry = {
      current: UNKNOWN,
      documentId: null,
      isEphemeral: null,
      listeners: new Set(),
      timer: null,
      polls: 0,
      inflight: false
    };
    entries.set(fileId, entry);
  }
  return entry;
}

/**
 * Retry a failed (or stuck) index, then resume polling from the top of the
 * backoff ladder. Resolves with the registry status the gateway accepted.
 */
export async function retryDocumentIndex(fileId: string): Promise<void> {
  const entry = ensureEntry(fileId);
  // The Knowledge reindex endpoint takes the file id (it resolves tables
  // vs documents itself); registry ids are tracked only for debugging.
  await reindexKnowledgeFile(fileId);
  entry.polls = 0;
  entry.current = { state: 'indexing', status: 'parsing' };
  emit(fileId);
  schedule(fileId, delayFor(0));
}

function subscribe(fileId: string, listener: () => void): () => void {
  const entry = ensureEntry(fileId);
  entry.listeners.add(listener);
  // (Re)kick the chain when nothing is scheduled and the state isn't
  // terminal — covers first mount and a parked-at-budget entry that gains
  // a new subscriber.
  if (
    entry.timer === null &&
    !entry.inflight &&
    (entry.current.state === 'unknown' || entry.current.state === 'indexing')
  ) {
    if (entry.polls >= MAX_POLLS) entry.polls = 0;
    void poll(fileId);
  }
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0) {
      stop(fileId);
      entries.delete(fileId);
    }
  };
}

function snapshotOf(fileId: string): IndexState {
  return entries.get(fileId)?.current ?? UNKNOWN;
}

/**
 * Live index state for one Gateway file id. Pass null for non-indexable
 * kinds (tables/audio) — returns `unknown` and polls nothing.
 */
export function useDocumentStatus(fileId: string | null): IndexState {
  return useSyncExternalStore(
    (listener) => (fileId ? subscribe(fileId, listener) : () => undefined),
    () => (fileId ? snapshotOf(fileId) : UNKNOWN),
    () => UNKNOWN
  );
}

/**
 * Whether the file is an ephemeral composer upload (hidden from Knowledge
 * until saved). Subscribes through the same shared poller.
 */
export function useKnowledgeFileEphemeral(fileId: string | null): boolean | null {
  useDocumentStatus(fileId);
  if (!fileId) return null;
  return entries.get(fileId)?.isEphemeral ?? null;
}

/** Mark a file saved after "Save to Knowledge" so the button hides instantly. */
export function markKnowledgeSaved(fileId: string): void {
  const entry = entries.get(fileId);
  if (entry) {
    entry.isEphemeral = false;
    emit(fileId);
  }
}

/**
 * Restart index polling for a file whose backend state changed out of band
 * (Save to Knowledge flips ephemeral → indexed). Resets the terminal
 * ephemeral/parked state so the tile reflects "indexing" again.
 */
export function refreshDocumentStatus(fileId: string): void {
  // No entry (never polled or already cleaned up): nothing to reset, the
  // next mount starts fresh. Do NOT create a listener-less entry here.
  const entry = entries.get(fileId);
  if (!entry) return;
  entry.polls = 0;
  entry.current = UNKNOWN;
  emit(fileId);
  if (entry.listeners.size > 0 && entry.timer === null && !entry.inflight) {
    void poll(fileId);
  }
}
