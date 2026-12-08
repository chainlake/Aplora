'use client';

// Gateway-backed attachment adapter for the assistant-ui composer.
//
// Uploads go to the existing `POST /api/ai-chat/files` endpoint (MinIO +
// `agent_uploads`); the returned file id travels to the stream call inside
// a `data/gateway-file` content part, which `convert.ts` extracts back into
// the Gateway `{fileId, kind}` shape. Validation mirrors the original
// composer limits (`MAX_FILE_BYTES`, allowlist, HEIC rejection).

import type { AttachmentAdapter, PendingAttachment } from '@assistant-ui/react';

import { deleteAgentFile, uploadAgentFile, type AgentFileUpload } from '../utils/api';
import {
  ACCEPT_STRING,
  MAX_FILE_BYTES,
  attachmentContentUrl,
  compressImage,
  isHeicFile,
  isSupportedFile,
  kindOf
} from '../utils/attachments';

function auiTypeFor(mime: string): 'image' | 'document' | 'file' {
  const kind = kindOf(mime);
  if (kind === 'image') return 'image';
  if (kind === 'document' || kind === 'table') return 'document';
  return 'file';
}

/** Upload metadata keyed by the LOCAL attachment id (stable across the
 * whole flow): the live File only carries size, page counts come from the
 * Gateway 201 — both ride to the stream call in the `data/gateway-file`
 * content part (also read by the attachment UI). The Gateway file id lives
 * here too, since `add` yields progress states long before the 201 responds.
 * Local ids also keep validation rejections and user-cancelled uploads
 * server-clean: no Gateway row exists until the 201 lands. */
const metaById = new Map<
  string,
  { gatewayId: string | null; sizeBytes: number; pages: number | null }
>();

/** In-flight XHR abort per local id, so removing a tile mid-upload cancels it. */
const abortById = new Map<string, AbortController>();

/** In-flight `add()` uploads across all composers (the adapter is a module
 * singleton shared by the full-page view and the docked panel). Backs the
 * runtime-level `isSendDisabled` so Enter — which bypasses the Send button —
 * is a no-op while anything uploads (Claude/ChatGPT behavior: the text
 * stays, nothing is dispatched early). Per-composer UI hints (button state,
 * submit toast) read the finer-grained `useAuiState` selector instead.
 * Uploads are short-lived; cross-composer over-blocking errs safe. */
let busyCount = 0;
const busyListeners = new Set<() => void>();

function setBusy(delta: 1 | -1): void {
  const next = Math.max(0, busyCount + delta);
  if (next === busyCount) return;
  busyCount = next;
  for (const listener of busyListeners) listener();
}

export function subscribeAttachmentBusy(listener: () => void): () => void {
  busyListeners.add(listener);
  return () => {
    busyListeners.delete(listener);
  };
}

export function getAttachmentBusySnapshot(): boolean {
  return busyCount > 0;
}

/**
 * Upload metadata for a composer attachment's LOCAL id (set once the 201
 * lands). Read by the attachment tile to resolve the Gateway file id for
 * index-status polling before `send()` embeds it in the content part.
 * Returns null while the upload is still in flight or was rejected.
 */
export function getGatewayFileMeta(localId: string): {
  gatewayId: string | null;
  sizeBytes: number;
  pages: number | null;
} | null {
  return metaById.get(localId) ?? null;
}

function incomplete(id: string, file: File, message: string): PendingAttachment {
  return {
    id,
    name: file.name,
    type: auiTypeFor(file.type),
    contentType: file.type,
    file,
    content: [],
    status: { type: 'incomplete', reason: 'error', message }
  };
}

function running(id: string, file: File, progress: number): PendingAttachment {
  return {
    id,
    name: file.name,
    type: auiTypeFor(file.type),
    contentType: file.type,
    file,
    content: [],
    status: { type: 'running', reason: 'uploading', progress }
  };
}

export const gatewayAttachmentAdapter: AttachmentAdapter = {
  accept: ACCEPT_STRING,

  // Async generator (the official progress pattern): the first yield lands
  // instantly so the tile + live preview appear with a spinner, then every
  // XHR progress tick wakes the loop below for a re-yield the runtime
  // actually sees. Every yield shares the local id (the runtime only
  // accepts the first one); the Gateway file id is attached to `metaById`
  // (and later to the `send()` content) once the 201 responds. Validation
  // failures return before the first yield, so nothing flashes.
  //
  // Why the bridge: the runtime drains generators with `for await` (pull),
  // so a bare `onProgress` callback can never yield — ticks would fire
  // while suspended at `await upload` and be swallowed. The version
  // counter turns each tick into a wake-up the loop awaits instead.
  async *add({ file }): AsyncGenerator<PendingAttachment, void> {
    const id = `pending-${crypto.randomUUID()}`;
    if (isHeicFile(file)) {
      yield incomplete(id, file, 'HEIC photos are not supported. Export as JPEG or PNG first.');
      return;
    }
    if (!isSupportedFile(file)) {
      yield incomplete(id, file, `“${file.name}” is not a supported file type.`);
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      yield incomplete(id, file, `“${file.name}” exceeds the 25MB limit.`);
      return;
    }
    // Validation passed: a real upload is starting. Count it busy until the
    // generator settles (success, failure, or cancellation) so the runtime
    // can refuse sends while anything is in flight.
    setBusy(1);
    yield running(id, file, 0);
    const controller = new AbortController();
    abortById.set(id, controller);
    let version = 0;
    let seen = 0;
    let progress = 0;
    const waiters = new Set<() => void>();
    const emit = () => {
      version += 1;
      // Deleting the current entry mid-iteration is safe for Sets; each
      // wake removes itself again, which is a harmless no-op.
      for (const wake of waiters) {
        waiters.delete(wake);
        wake();
      }
    };
    const nextTick = (): Promise<void> => {
      if (seen < version) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const wake = () => {
          waiters.delete(wake);
          resolve();
        };
        waiters.add(wake);
      });
    };
    let settled = false;
    const completion = (async (): Promise<
      { ok: true; upload: AgentFileUpload } | { ok: false; error: unknown }
    > => {
      try {
        const prepared = await compressImage(file);
        const upload = await uploadAgentFile(
          prepared,
          (percent) => {
            // XHR ticks fire rapidly; only wake on visible steps.
            if (percent === progress || (percent - progress < 2 && percent < 100)) return;
            progress = percent;
            emit();
          },
          { signal: controller.signal }
        );
        return { ok: true, upload };
      } catch (error) {
        return { ok: false, error };
      } finally {
        settled = true;
        emit();
      }
    })();
    try {
      while (!settled) {
        await nextTick();
        if (settled) break;
        seen = version;
        yield running(id, file, progress);
      }
      const result = await completion;
      if (!result.ok) {
        if (controller.signal.aborted) yield incomplete(id, file, 'Upload cancelled.');
        else {
          const reason = result.error;
          yield incomplete(id, file, reason instanceof Error ? reason.message : 'Upload failed.');
        }
        return;
      }
      const { upload } = result;
      metaById.set(id, {
        gatewayId: upload.id,
        sizeBytes: upload.sizeBytes,
        pages: typeof upload.pages === 'number' ? upload.pages : null
      });
      yield {
        id,
        name: upload.name || file.name,
        type: auiTypeFor(upload.mime || file.type),
        contentType: upload.mime || file.type,
        file,
        content: [],
        status: { type: 'requires-action', reason: 'composer-send' }
      };
      return;
    } finally {
      abortById.delete(id);
      setBusy(-1);
    }
  },

  async remove(attachment) {
    abortById.get(attachment.id)?.abort();
    abortById.delete(attachment.id);
    const meta = metaById.get(attachment.id);
    metaById.delete(attachment.id);
    // Only rows that reached the 201 need server cleanup.
    if (meta?.gatewayId) {
      await deleteAgentFile(meta.gatewayId).catch(() => {});
    }
  },

  async send(attachment) {
    const kind = kindOf(attachment.contentType ?? '');
    const isImage = attachment.type === 'image';
    const meta = metaById.get(attachment.id);
    // The runtime waits for in-flight `add()` uploads before calling send,
    // so reaching here without upload metadata means the upload never
    // succeeded (rejected type, over-limit file, failed request, or a
    // user-cancelled tile). Falling back to the local pending id would ship
    // a bogus `fileId` the gateway cannot resolve and silently drop the
    // file. Throw instead: the runtime returns the whole submission
    // (text + attachments) to the draft so the user can remove the bad tile
    // and retry, for both the Send button and the Enter key.
    if (!meta?.gatewayId) {
      throw new Error(
        attachment.status?.type === 'incomplete'
          ? 'Attachment upload did not complete.'
          : 'Attachment is still uploading.'
      );
    }
    const gatewayId = meta.gatewayId;
    const sizeBytes = meta?.sizeBytes ?? attachment.file?.size ?? 0;
    return {
      ...attachment,
      status: { type: 'complete' },
      content: [
        // Gateway content URL (persistent across reloads); the live `file`
        // is kept for instant preview via `useAttachmentSrc`.
        ...(isImage ? [{ type: 'image' as const, image: attachmentContentUrl(gatewayId) }] : []),
        {
          type: 'data' as const,
          name: 'gateway-file' as const,
          data: { fileId: gatewayId, kind, sizeBytes, pages: meta?.pages ?? null }
        }
      ]
    };
  }
};
