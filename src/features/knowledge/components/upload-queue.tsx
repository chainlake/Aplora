'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';

import { checkKnowledgeUpload, uploadKnowledgeFile } from '../api/service';
import type { DedupCheck } from '../api/types';
import { userFacingError } from '@/lib/user-error';

export type QueueStatus = 'checking' | 'needs-decision' | 'uploading' | 'done' | 'error';
export type DedupChoice = 'replace' | 'keep-both' | 'cancel';

export interface QueueItem {
  id: string;
  file: File;
  name: string;
  progress: number;
  status: QueueStatus;
  error?: string;
  match?: DedupCheck;
  controller: AbortController;
  /** Caller upload options (e.g. Volume's autoIndex: false). Survives
      dedup decisions — replace/keep-both re-uploads keep the same intent. */
  uploadOpts?: { autoIndex?: boolean };
}

const MAX_QUEUE_FILES = 20;

async function sha256Hex(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Bottom-right upload queue (Drive-style): dedup check, per-file progress,
 * inline failures, dismissible. Progress never goes through toasts (they
 * cover the header actions). Returns the queue state + an `upload(files)`
 * starter + a `decide(id, choice)` resolver for dedup conflicts.
 */
export function useUploadQueue(onSettled: () => void) {
  const [items, setItemsState] = React.useState<QueueItem[]>([]);
  const [open, setOpen] = React.useState(false);
  const settledRef = React.useRef(onSettled);
  settledRef.current = onSettled;
  const itemsRef = React.useRef<QueueItem[]>([]);
  const setAll = React.useCallback((next: QueueItem[]) => {
    itemsRef.current = next;
    setItemsState(next);
  }, []);

  const patch = React.useCallback(
    (id: string, patch: Partial<QueueItem>) => {
      setAll(itemsRef.current.map((item) => (item.id === id ? { ...item, ...patch } : item)));
    },
    [setAll]
  );

  const remove = React.useCallback(
    (id: string) => {
      setAll(itemsRef.current.filter((entry) => entry.id !== id));
    },
    [setAll]
  );

  const startUpload = React.useCallback(
    (item: QueueItem, opts?: { replaceFileId?: string; forceNew?: boolean }) => {
      patch(item.id, { status: 'uploading', progress: 0, error: undefined });
      void uploadKnowledgeFile(item.file, (progress) => patch(item.id, { progress }), {
        signal: item.controller.signal,
        ...(item.uploadOpts?.autoIndex === false ? { autoIndex: false as const } : {}),
        ...opts
      })
        .then((results) => {
          const failed = results.find((result) => !result.ok);
          if (failed) {
            patch(item.id, {
              status: 'error',
              error: failed.error ?? 'Upload failed.',
              progress: 100
            });
          } else {
            patch(item.id, { status: 'done', progress: 100 });
          }
        })
        .catch((error: unknown) => {
          if (error instanceof DOMException && error.name === 'AbortError') {
            remove(item.id);
            return;
          }
          patch(item.id, {
            status: 'error',
            error: userFacingError(error),
            progress: 100
          });
        })
        .finally(() => settledRef.current());
    },
    [patch, remove]
  );

  const upload = React.useCallback(
    (files: File[], opts?: { autoIndex?: boolean }) => {
      const batch = files.slice(0, MAX_QUEUE_FILES);
      if (batch.length === 0) return;
      setOpen(true);
      for (const file of batch) {
        const id = `upload-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const controller = new AbortController();
        const item: QueueItem = {
          id,
          file,
          name: file.name,
          progress: 0,
          status: 'checking',
          controller,
          ...(opts?.autoIndex === false ? { uploadOpts: { autoIndex: false as const } } : {})
        };
        setAll([...itemsRef.current, item]);
        void sha256Hex(file)
          .then((sha256) => checkKnowledgeUpload(file.name, file.size, sha256))
          .then((match) => {
            if (match.match === 'none') {
              startUpload(item);
            } else {
              patch(id, { status: 'needs-decision', match });
            }
          })
          .catch(() => {
            // Dedup probe failed (offline?) — upload anyway; the server
            // UPSERT still prevents same-name duplicates.
            startUpload(item);
          });
      }
    },
    [patch, setAll, startUpload]
  );

  const decide = React.useCallback(
    (id: string, choice: DedupChoice) => {
      const item = itemsRef.current.find((entry) => entry.id === id);
      if (!item) return;
      if (choice === 'cancel') {
        remove(id);
        return;
      }
      if (choice === 'replace') {
        const target = item.match?.file?.fileId;
        startUpload(item, target ? { replaceFileId: target } : undefined);
      } else {
        startUpload(item, { forceNew: true });
      }
    },
    [remove, startUpload]
  );

  const clear = React.useCallback(() => {
    for (const item of itemsRef.current) {
      if (item.status === 'uploading' || item.status === 'checking') item.controller.abort();
    }
    setAll([]);
    setOpen(false);
  }, [setAll]);

  return { items, open, setOpen, upload, decide, clear };
}

export function UploadQueuePanel({ items, onClose }: { items: QueueItem[]; onClose: () => void }) {
  const { t } = useTranslation();
  if (items.length === 0) return null;
  const active = items.filter(
    (item) => item.status === 'uploading' || item.status === 'checking'
  ).length;
  const done = items.length - active;
  return (
    <div className='bg-popover text-popover-foreground fixed right-5 bottom-5 z-50 w-80 overflow-hidden rounded-xl border shadow-lg'>
      <div className='flex items-center justify-between border-b px-3.5 py-2.5'>
        <h5 className='text-sm font-semibold'>
          {active > 0
            ? t('knowledge.uploadingCount', { done, total: items.length })
            : t('knowledge.uploadsComplete', { count: items.length })}
        </h5>
        <Button
          variant='ghost'
          size='icon'
          aria-label={t('knowledge.closePanel')}
          onClick={onClose}
          className='size-6'
        >
          <Icons.close className='size-3.5' />
        </Button>
      </div>
      <div className='max-h-64 overflow-y-auto'>
        {items.map((item) => (
          <div key={item.id} className='flex flex-col gap-1.5 px-3.5 py-2.5'>
            <div className='flex items-center justify-between gap-2 text-sm'>
              <span title={item.name} className='min-w-0 flex-1 truncate'>
                {item.name}
              </span>
              <span
                className={cn(
                  'shrink-0 tabular-nums',
                  item.status === 'error' ? 'text-destructive' : 'text-muted-foreground'
                )}
              >
                {item.status === 'done' ? (
                  <Icons.check className='size-3.5' />
                ) : item.status === 'error' ? (
                  <span title={item.error}>{item.error ?? 'Failed'}</span>
                ) : item.status === 'needs-decision' ? (
                  t('knowledge.dedupWaiting')
                ) : item.status === 'checking' ? (
                  '…'
                ) : (
                  `${Math.round(item.progress)}%`
                )}
              </span>
            </div>
            {(item.status === 'uploading' || item.status === 'checking') && (
              <Progress value={item.status === 'checking' ? null : item.progress} className='h-1' />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
