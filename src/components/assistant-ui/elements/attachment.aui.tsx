'use client';

// Icon exception: assistant-ui fork, see DESIGN §2.4

import {
  type PropsWithChildren,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  isValidElement
} from 'react';
import { XIcon, Loader2Icon, AlertCircleIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  AttachmentPrimitive,
  ComposerPrimitive,
  MessagePrimitive,
  useAuiState,
  useAui,
  type Attachment
} from '@assistant-ui/react';
import { useShallow } from 'zustand/react/shallow';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { Dialog, DialogTitle, DialogContent, DialogTrigger } from '@/components/ui/dialog';
import { Avatar, AvatarImage, AvatarFallback } from '@/components/ui/avatar';
import { TooltipIconButton } from '@/components/assistant-ui/elements/tooltip-icon-button';
import { Icons } from '@/components/icons';
import { useAttachmentSrc } from '@/hooks/use-attachment-src';
import { getGatewayFileMeta } from '@/features/ai-agent/aui/gateway-attachments';
import {
  markKnowledgeSaved,
  refreshDocumentStatus,
  retryDocumentIndex,
  useDocumentStatus,
  useKnowledgeFileEphemeral
} from '@/features/ai-agent/utils/document-status';
import { saveKnowledgeFile } from '@/features/knowledge/api/service';
import Image from '@/spa/image';
import { cn, formatBytes } from '@/lib/utils';

interface GatewayFileMeta {
  fileId: string | null;
  kind: string;
  sizeBytes: number;
  pages: number | null;
}

/** Gateway upload metadata carried on the `data/gateway-file` content part
 * (composer uploads write it in gateway-attachments.ts, history rows in
 * convert.ts). Null for legacy rows that predate the metadata. */
function useGatewayFileMeta(): GatewayFileMeta | null {
  return useAuiState(
    useShallow((s): GatewayFileMeta | null => {
      const parts = (s.attachment.content ?? []) as Array<Record<string, unknown>>;
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'data' && part.name === 'gateway-file') {
          const data = (part.data ?? {}) as Record<string, unknown>;
          return {
            fileId: typeof data.fileId === 'string' ? data.fileId : null,
            kind: typeof data.kind === 'string' ? data.kind : 'other',
            sizeBytes: typeof data.sizeBytes === 'number' ? data.sizeBytes : 0,
            pages: typeof data.pages === 'number' ? data.pages : null
          };
        }
      }
      return null;
    })
  );
}

/**
 * Gateway file id for the current tile. Content part first (post-send +
 * history); pre-send composer tiles fall back to the adapter's upload map
 * keyed by local attachment id.
 */
function useGatewayFileId(partFileId: string | null): string | null {
  const localId = useAuiState((s) => s.attachment?.id);
  return useMemo(() => {
    if (partFileId) return partFileId;
    if (localId) return getGatewayFileMeta(localId)?.gatewayId ?? null;
    return null;
  }, [partFileId, localId]);
}

/** `1.2 MB · 14 pages`-style meta line. Null when nothing is known. */
function metaLine(kind: string, sizeBytes: number, pages: number | null): string | null {
  const bits: string[] = [];
  if (sizeBytes > 0) bits.push(formatBytes(sizeBytes, { decimals: 1 }));
  if (typeof pages === 'number' && pages > 0) bits.push(`${pages} pages`);
  return bits.length > 0 ? bits.join(' · ') : null;
}

function KindIcon({
  kind,
  contentType,
  className
}: {
  kind: string;
  contentType?: string;
  className?: string;
}) {
  const mime = contentType ?? '';
  if (kind === 'table') return <Icons.table className={className} />;
  if (kind === 'audio') return <Icons.music className={className} />;
  if (mime === 'application/pdf') return <Icons.fileTypePdf className={className} />;
  if (mime.includes('wordprocessing') || mime === 'application/msword')
    return <Icons.fileTypeDoc className={className} />;
  if (mime.includes('spreadsheet') || mime === 'application/vnd.ms-excel')
    return <Icons.fileTypeXls className={className} />;
  if (mime === 'application/zip') return <Icons.fileZip className={className} />;
  if (kind === 'document' || kind === 'other') return <Icons.page className={className} />;
  return <Icons.paperclip className={className} />;
}

type AttachmentPreviewProps = {
  src: string;
  name: string;
};

const AttachmentPreview: FC<AttachmentPreviewProps> = ({ src, name }) => {
  const { t } = useTranslation();
  const [isLoaded, setIsLoaded] = useState(false);
  return (
    <Image
      src={src}
      alt={t('agent.attachmentPreview', { name })}
      className={cn(
        'block h-auto max-h-[80vh] w-auto max-w-full rounded-sm object-contain transition-opacity duration-300 motion-reduce:transition-none',
        isLoaded
          ? 'aui-attachment-preview-image-loaded opacity-100'
          : 'aui-attachment-preview-image-loading opacity-0'
      )}
      onLoad={() => setIsLoaded(true)}
    />
  );
};

type GalleryImage = { id: string; src: string; name: string };

/** Object URLs for a set of live Files, revoked when files leave the set. */
function useFileObjectUrls(files: readonly (File | undefined)[]): (string | undefined)[] {
  const cacheRef = useRef(new Map<File, string>());
  const [, bump] = useState(0);
  useEffect(() => {
    const cache = cacheRef.current;
    const alive = new Set<File>();
    for (const file of files) if (file) alive.add(file);
    let changed = false;
    for (const file of alive) {
      if (!cache.has(file)) {
        cache.set(file, URL.createObjectURL(file));
        changed = true;
      }
    }
    let doomed: File[] | null = null;
    for (const file of cache.keys()) {
      if (!alive.has(file)) {
        const url = cache.get(file);
        if (url) URL.revokeObjectURL(url);
        (doomed ??= []).push(file);
        changed = true;
      }
    }
    if (doomed) for (const file of doomed) cache.delete(file);
    if (changed) bump((n) => n + 1);
    // eslint-disable-next-line react-hooks/set-state-in-effect
  });
  return files.map((file) => (file ? cacheRef.current.get(file) : undefined));
}

/**
 * All previewable sibling images around the current attachment, oldest
 * first: composer attachments while composing, the owning message's
 * attachments in history. The official element has no gallery — this is
 * the custom layer on top of its dialog pattern.
 */
function useGalleryImages(currentId: string): { images: GalleryImage[]; index: number } {
  const aui = useAui();
  const isComposer = aui.attachment.source !== 'message';
  const siblings = useAuiState((s): readonly Attachment[] => {
    if (isComposer) return s.composer.attachments ?? [];
    const messageAttachments = (s.message as unknown as { attachments?: readonly Attachment[] })
      .attachments;
    return messageAttachments ?? [];
  });
  const imageAttachments = useMemo(
    () => siblings.filter((attachment) => attachment != null && attachment.type === 'image'),
    [siblings]
  );
  const liveFiles = useMemo(
    () => imageAttachments.map((attachment) => attachment?.file),
    [imageAttachments]
  );
  const objectUrls = useFileObjectUrls(liveFiles);
  const images = useMemo<GalleryImage[]>(
    () =>
      imageAttachments.flatMap((attachment, i) => {
        if (attachment == null) return [];
        const part = attachment.content?.find(
          (c) => !!c && typeof c === 'object' && c.type === 'image'
        );
        const src = (part && 'image' in part ? part.image : undefined) ?? objectUrls[i];
        return src ? [{ id: attachment.id, src, name: attachment.name }] : [];
      }),
    [imageAttachments, objectUrls]
  );
  const index = images.findIndex((image) => image.id === currentId);
  return { images, index: Math.max(0, index) };
}

type AttachmentPreviewDialogProps = PropsWithChildren<{
  src: string | undefined;
  name: string;
}>;

const AttachmentPreviewDialog: FC<AttachmentPreviewDialogProps> = ({ children, src, name }) => {
  const currentId = useAuiState((s) => s.attachment?.id ?? '');
  const { images, index } = useGalleryImages(currentId);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(index);
  const { t } = useTranslation();
  if (!src) return children;

  const list = images.length > 0 ? images : [{ id: currentId, src, name }];
  const clamped = Math.min(Math.max(active, 0), list.length - 1);
  const current = list[clamped] ?? { id: currentId, src, name };
  const hasMany = list.length > 1;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        // Re-anchor on the clicked tile every time it opens.
        if (next) setActive(index);
      }}
    >
      <DialogTrigger
        nativeButton={false}
        className='aui-attachment-preview-trigger cursor-zoom-in'
        render={isValidElement(children) ? children : <button type='button'>{children}</button>}
      />
      <DialogContent className='aui-attachment-preview-dialog-content [&>button]:bg-foreground/60 [&>button]:hover:bg-foreground/80 [&_svg]:text-background p-2 sm:max-w-3xl [&>button]:rounded-full [&>button]:p-1 [&>button]:opacity-100 [&>button]:ring-0!'>
        <DialogTitle className='aui-sr-only sr-only'>
          {t('common.preview')} {current.name}
        </DialogTitle>
        <div className='aui-attachment-preview bg-background relative mx-auto flex max-h-[80dvh] w-full items-center justify-center overflow-hidden rounded-sm'>
          <AttachmentPreview key={current.src} src={current.src} name={current.name} />
          {hasMany && (
            <>
              <button
                type='button'
                aria-label={t('common.previousImage')}
                disabled={clamped === 0}
                onClick={() => setActive((i) => Math.max(0, i - 1))}
                className='absolute top-1/2 left-2 flex size-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full bg-black/50 text-white transition-colors hover:bg-black/70 disabled:cursor-default disabled:opacity-40 disabled:hover:bg-black/50 motion-reduce:transition-none'
              >
                <Icons.chevronLeft className='size-4' />
              </button>
              <button
                type='button'
                aria-label={t('common.nextImage')}
                disabled={clamped === list.length - 1}
                onClick={() => setActive((i) => Math.min(list.length - 1, i + 1))}
                className='absolute top-1/2 right-2 flex size-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full bg-black/50 text-white transition-colors hover:bg-black/70 disabled:cursor-default disabled:opacity-40 disabled:hover:bg-black/50 motion-reduce:transition-none'
              >
                <Icons.chevronRight className='size-4' />
              </button>
              <span
                aria-hidden
                className='absolute bottom-2 left-1/2 -translate-x-1/2 rounded-full bg-black/60 px-2 py-0.5 text-dense tabular-nums text-white'
              >
                {clamped + 1} / {list.length}
              </span>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};

const AttachmentUI: FC = () => {
  const { t } = useTranslation();
  const aui = useAui();
  const isComposer = aui.attachment.source !== 'message';
  const src = useAttachmentSrc();
  const meta = useGatewayFileMeta();

  const isImage = useAuiState((s) => s.attachment?.type === 'image');
  const name = useAuiState((s) => s.attachment?.name ?? '');
  const contentType = useAuiState((s) => s.attachment?.contentType);
  const liveSize = useAuiState((s) =>
    typeof s.attachment?.file?.size === 'number' ? s.attachment.file.size : 0
  );

  // An attachment on a submission is still being prepared, whether or not the
  // adapter reports progress while it uploads.
  const uploadState = useAuiState((s) =>
    s.attachment?.status?.type === 'incomplete' && s.attachment.status.reason === 'error'
      ? 'error'
      : s.attachment?.status?.type === 'running' ||
          (s.optional.message?.submission !== undefined &&
            s.attachment?.status?.type !== 'complete')
        ? 'uploading'
        : undefined
  );
  const isUploading = uploadState === 'uploading';
  const isError = uploadState === 'error';
  // Live percent while the Gateway adapter streams XHR progress ticks
  // (`running/uploading`); null once settled or when the adapter only
  // reports a binary uploading state.
  const uploadProgress = useAuiState((s) =>
    s.attachment?.status?.type === 'running' && s.attachment.status.reason === 'uploading'
      ? s.attachment.status.progress
      : null
  );

  const errorMessage = useAuiState((s) =>
    s.attachment?.status?.type === 'incomplete' && s.attachment.status.reason === 'error'
      ? (s.attachment.status.message ?? 'Upload failed')
      : undefined
  );

  const kind = meta?.kind ?? (isImage ? 'image' : 'document');
  const sizeBytes = meta?.sizeBytes || liveSize || 0;
  const detail = metaLine(kind, sizeBytes, meta?.pages ?? null);

  // RAG index status (documents + images only): resolved from the content
  // part post-send / in history, else the adapter's upload map pre-send.
  // Tables/audio never index. Uploading/error tiles keep their own overlay.
  const fileId = useGatewayFileId(meta?.fileId ?? null);
  const indexable = kind === 'document' || kind === 'image';
  const indexState = useDocumentStatus(indexable && !isUploading && !isError ? fileId : null);
  const isIndexing = indexState.state === 'indexing';
  const isIndexed = indexState.state === 'ready';
  const isEphemeralFile = indexState.state === 'ephemeral';
  const indexError = indexState.state === 'failed' ? indexState.error : null;
  const isIndexFailed = indexError !== null;
  const statusNote = isIndexing
    ? 'indexing…'
    : isIndexed
      ? 'indexed'
      : isEphemeralFile
        ? t('agentV2.ephemeralOnly')
        : isIndexFailed
          ? 'index failed'
          : null;
  const rowDetail = [detail, !isComposer ? statusNote : null].filter(Boolean).join(' · ') || null;

  const typeLabel =
    kind === 'image'
      ? 'Image'
      : kind === 'table'
        ? 'Table'
        : kind === 'audio'
          ? 'Audio'
          : 'Document';

  const tileRef = useRef<HTMLDivElement | null>(null);
  // Clicking a composer tile locates the file in the session workspace
  // panel (which opens it if closed). Pre-upload tiles have no gateway id
  // yet and are ignored — they appear in the workspace once sent.
  const locateInWorkspace = useCallback(() => {
    if (fileId) {
      window.dispatchEvent(new CustomEvent('chainlake:workspace-locate', { detail: { fileId } }));
    }
  }, [fileId]);
  const [leaving, setLeaving] = useState(false);
  const [ghost, setGhost] = useState<{ x: number; y: number; w: number } | null>(null);
  const removeTimer = useRef<number | null>(null);
  const flipsRef = useRef(new Map<HTMLElement, Animation>());
  useEffect(
    () => () => {
      if (removeTimer.current !== null) window.clearTimeout(removeTimer.current);
      for (const anim of flipsRef.current.values()) anim.cancel();
      flipsRef.current.clear();
    },
    []
  );

  // Delete choreography (all motion starts in the same frame, ~200ms
  // total): the tile lifts into an overlay ghost and fades left while its
  // layout slot collapses underneath, so siblings FLIP into place
  // immediately instead of waiting. `aui.attachment.remove()` awaits the
  // Gateway DELETE before the runtime unmounts the row, which used to
  // leave a blank gap for seconds on slow networks. Collapsing the row
  // here (not on unmount) also keeps the shell's `gap-2` from collapsing
  // in a second visible step — the row is only `:empty`-hidden after the
  // runtime drops it, and the ghost keeps it non-empty meanwhile.
  // Instant path when the tile is already gone or the user prefers reduced
  // motion; a failed delete restores everything.
  //
  // The ghost is absolutely positioned against the attachments row (made
  // `relative` below) with row-relative coordinates, NOT fixed against the
  // viewport: any transformed ancestor (e.g. the welcome footer's
  // translate-y-1/2) hijacks a fixed element's containing block and flings
  // the ghost elsewhere on screen. Row-relative math cancels ancestor
  // transforms out by construction.
  const handleRemove = () => {
    if (leaving) return;
    const tile = tileRef.current;
    const reduceMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!tile || reduceMotion) {
      void aui.attachment.remove().catch(() => undefined);
      return;
    }
    const row = tile.parentElement;
    const peers = row
      ? [...row.children].filter(
          (child): child is HTMLElement => child instanceof HTMLElement && child !== tile
        )
      : [];
    // Last tile: the ghost is out of flow but still a DOM child, so the
    // row is not `:empty` and the shell keeps both `gap-2` slots until the
    // runtime unmount lands — a second visible shrink. Hide the row now so
    // the whole collapse happens in this frame; the safety net in
    // ComposerAttachments clears this if anything re-renders the row.
    if (peers.length === 0 && row) row.style.display = 'none';
    const fromLeft = new Map(peers.map((el) => [el, el.getBoundingClientRect().left] as const));
    const tileRect = tile.getBoundingClientRect();
    const rowRect = row?.getBoundingClientRect();
    setGhost({
      x: tileRect.left - (rowRect?.left ?? 0),
      y: tileRect.top - (rowRect?.top ?? 0),
      w: tileRect.width
    });
    setLeaving(true);
    requestAnimationFrame(() => {
      for (const el of peers) {
        if (!el.isConnected) continue;
        const prev = fromLeft.get(el);
        if (prev === undefined) continue;
        const dx = prev - el.getBoundingClientRect().left;
        if (dx === 0) continue;
        flipsRef.current.get(el)?.cancel();
        const anim = el.animate(
          [{ transform: `translateX(${dx}px)` }, { transform: 'translateX(0px)' }],
          { duration: 200, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }
        );
        flipsRef.current.set(el, anim);
        anim.onfinish = () => {
          if (flipsRef.current.get(el) === anim) flipsRef.current.delete(el);
        };
      }
    });
    removeTimer.current = window.setTimeout(() => {
      void aui.attachment.remove().then(
        () => undefined,
        () => {
          // Removal failed: put the row and tile back (the runtime surfaces
          // the error state on the tile itself).
          if (row) row.style.display = '';
          setGhost(null);
          setLeaving(false);
        }
      );
    }, 150);
  };

  if (!isComposer) {
    return (
      <MessageAttachmentRow
        isImage={isImage}
        src={src}
        name={name}
        icon={<KindIcon kind={kind} contentType={contentType} className='size-3.5' />}
        detail={rowDetail}
        fileId={fileId}
      />
    );
  }

  return (
    <TooltipProvider>
      <Tooltip>
        <AttachmentPrimitive.Root
          ref={tileRef}
          // Ghost positioning is inline (never a utility class) so it can
          // never lose a cascade fight: row-relative `absolute` keeps the
          // tile glued to its slot no matter what transformed ancestors
          // exist above (a viewport-fixed ghost would be hijacked by any
          // of them and flung elsewhere on screen).
          style={
            ghost
              ? {
                  position: 'absolute',
                  left: ghost.x,
                  top: ghost.y,
                  width: ghost.w,
                  zIndex: 50,
                  pointerEvents: 'none'
                }
              : undefined
          }
          className={cn(
            'aui-attachment-root group relative',
            isComposer &&
              !leaving &&
              'animate-in fade-in-0 zoom-in-95 duration-200 motion-reduce:animate-none',
            leaving && 'animate-[aui-attachment-leave_140ms_ease-out_forwards]'
          )}
        >
          <AttachmentPreviewDialog src={src} name={name}>
            <TooltipTrigger
              render={
                <div
                  className={cn(
                    'aui-attachment-tile bg-muted hover:after:bg-foreground/10 focus-visible:ring-ring/50 relative size-14 overflow-hidden rounded-[calc(var(--composer-radius,1rem)-var(--composer-padding,8px))] transition-transform outline-none after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:ring-1 after:ring-black/10 after:transition-colors after:ring-inset focus-visible:ring-1 motion-reduce:transition-none dark:after:ring-white/10',
                    src ? 'cursor-zoom-in active:scale-[0.96]' : 'cursor-default',
                    isError && 'after:ring-destructive/60 dark:after:ring-destructive/60'
                  )}
                  role='button'
                  tabIndex={0}
                  onClick={locateInWorkspace}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      locateInWorkspace();
                    }
                  }}
                  aria-label={`${src ? `Preview ${name}` : `${typeLabel} attachment ${name}`}${
                    detail ? `, ${detail}` : ''
                  }${
                    isError
                      ? ', upload failed'
                      : isUploading
                        ? `, uploading${uploadProgress === null ? '' : ` ${uploadProgress}%`}`
                        : statusNote
                          ? `, ${statusNote}`
                          : ''
                  }`}
                />
              }
            >
              <Avatar className='aui-attachment-tile-avatar h-full w-full rounded-none after:hidden'>
                <AvatarImage
                  src={src}
                  alt=''
                  className='aui-attachment-tile-image rounded-none object-cover'
                />
                <AvatarFallback>
                  <KindIcon
                    kind={kind}
                    contentType={contentType}
                    className='aui-attachment-tile-fallback-icon text-muted-foreground/80 size-6 stroke-[1.5]'
                  />
                </AvatarFallback>
              </Avatar>
              {isUploading && (
                <div
                  aria-hidden='true'
                  className='aui-attachment-tile-uploading bg-background/60 animate-in fade-in-0 absolute inset-0 flex items-center justify-center backdrop-blur-[2px] motion-reduce:animate-none'
                >
                  <Loader2Icon className='text-muted-foreground size-4 animate-spin' />
                </div>
              )}
              {isUploading && uploadProgress !== null && (
                <div
                  aria-hidden='true'
                  className='aui-attachment-tile-progress bg-foreground/15 absolute inset-x-1.5 bottom-1.5 h-[3px] overflow-hidden rounded-full'
                >
                  <div
                    className='bg-primary-strong h-full rounded-full transition-[width] duration-150 ease-out motion-reduce:transition-none'
                    style={{ width: `${Math.max(0, Math.min(100, uploadProgress))}%` }}
                  />
                </div>
              )}
              {isError && (
                <div
                  aria-hidden='true'
                  className='aui-attachment-tile-error bg-background/70 animate-in fade-in-0 absolute inset-0 flex items-center justify-center backdrop-blur-[2px] motion-reduce:animate-none'
                >
                  <AlertCircleIcon className='text-destructive size-4' />
                </div>
              )}
              {isIndexFailed && (
                <div
                  aria-hidden='true'
                  title={t('common.indexingFailed')}
                  className='aui-attachment-tile-index-error bg-background/70 animate-in fade-in-0 absolute inset-0 flex items-center justify-center backdrop-blur-[2px] motion-reduce:animate-none'
                >
                  <AlertCircleIcon className='text-destructive size-4' />
                </div>
              )}
              {isIndexing && (
                <div
                  aria-hidden='true'
                  title={t('agent.indexingForSearch')}
                  className='aui-attachment-tile-indexing bg-background/85 absolute right-1 bottom-1 flex size-4 items-center justify-center rounded-full motion-reduce:animate-none'
                >
                  <Loader2Icon className='text-muted-foreground size-3 animate-spin motion-reduce:animate-none' />
                </div>
              )}
            </TooltipTrigger>
          </AttachmentPreviewDialog>
          <AttachmentRemove
            name={name}
            onRemove={(event) => {
              // Don't let the click bubble to the preview trigger tile.
              event.stopPropagation();
              handleRemove();
            }}
          />
        </AttachmentPrimitive.Root>
        <TooltipContent side='top'>
          <AttachmentPrimitive.Name />
          {detail && <p className='aui-attachment-meta font-mono text-dense'>{detail}</p>}
          {errorMessage && <p className='aui-attachment-error-message'>{errorMessage}</p>}
          {isIndexing && (
            <p className='aui-attachment-index-status'>{t('agent.indexingForSearch')}</p>
          )}
          {isIndexed && (
            <p className='aui-attachment-index-status'>{t('agent.indexedSearchable')}</p>
          )}
          {isEphemeralFile && (
            <p className='aui-attachment-index-status'>{t('agentV2.ephemeralOnly')}</p>
          )}
          {isIndexFailed && (
            <>
              <p className='aui-attachment-index-error text-destructive'>
                Indexing failed{indexError ? `: ${indexError}` : ''}
              </p>
              {fileId && <IndexRetryButton fileId={fileId} />}
            </>
          )}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
};

/** History (message) attachment: official row card with adaptive icon +
 * `size · pages` meta instead of the composer tile. Ephemeral composer
 * uploads offer Save to Knowledge inline. */
const MessageAttachmentRow: FC<{
  isImage: boolean;
  src: string | undefined;
  name: string;
  icon: React.ReactNode;
  detail: string | null;
  fileId: string | null;
}> = ({ isImage, src, name, icon, detail, fileId }) => {
  const { t } = useTranslation();
  const isEphemeral = useKnowledgeFileEphemeral(fileId);
  const [saving, setSaving] = useState(false);
  const handleSave = () => {
    if (!fileId || saving) return;
    setSaving(true);
    void saveKnowledgeFile(fileId)
      .then(() => {
        markKnowledgeSaved(fileId);
        // The file just entered the RAG index: restart polling so the tile
        // flips from ephemeral to indexing/indexed.
        refreshDocumentStatus(fileId);
      })
      .catch(() => undefined)
      .finally(() => setSaving(false));
  };
  const body =
    isImage && src ? (
      <>
        <span
          aria-hidden
          className='size-12 shrink-0 rounded-xl bg-cover bg-center'
          style={{ backgroundImage: `url("${src}")`, backgroundColor: 'var(--color-foreground)' }}
        />
        <span className='flex min-w-0 flex-1 flex-col gap-0.5 pe-2'>
          <span className='text-foreground/90 truncate text-[13.5px]' title={name}>
            {name}
          </span>
          {detail && (
            <span className='text-muted-foreground font-mono text-dense tracking-tight'>
              {detail}
            </span>
          )}
        </span>
      </>
    ) : (
      <>
        <span className='bg-background/70 text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-lg'>
          {icon}
        </span>
        <span className='flex min-w-0 flex-1 flex-col gap-0.5'>
          <span className='text-foreground/90 truncate text-[13.5px]' title={name}>
            {name}
          </span>
          {detail && (
            <span className='text-muted-foreground font-mono text-dense tracking-tight'>
              {detail}
            </span>
          )}
        </span>
      </>
    );

  // Images keep the zoom preview; documents render as a static card.
  const saveAction = isEphemeral ? (
    <button
      type='button'
      disabled={saving}
      onClick={handleSave}
      className='text-primary-strong mt-0.5 shrink-0 text-xs font-medium hover:underline disabled:opacity-60'
    >
      {saving ? '…' : t('knowledge.saveToKnowledge')}
    </button>
  ) : null;
  if (isImage && src) {
    return (
      <AttachmentPrimitive.Root
        data-slot='aui-attachment-row'
        className='aui-attachment-row bg-foreground/[0.04] fade-in animate-in fill-mode-both group flex w-full items-center gap-3 overflow-hidden rounded-lg p-2 text-start duration-300'
      >
        <AttachmentPreviewDialog src={src} name={name}>
          <button
            type='button'
            className='flex w-full cursor-zoom-in items-center gap-3'
            aria-label={`Preview ${name}`}
          >
            {body}
          </button>
        </AttachmentPreviewDialog>
        {saveAction}
      </AttachmentPrimitive.Root>
    );
  }
  return (
    <AttachmentPrimitive.Root
      data-slot='aui-attachment-row'
      className='aui-attachment-row bg-foreground/[0.04] fade-in animate-in fill-mode-both flex w-full items-center gap-2.5 rounded-2xl px-3 py-2.5 text-start duration-300'
    >
      {body}
      {saveAction}
    </AttachmentPrimitive.Root>
  );
};

/** Re-run indexing for a failed file, then resume status polling. */
const IndexRetryButton: FC<{ fileId: string }> = ({ fileId }) => {
  const [retrying, setRetrying] = useState(false);
  return (
    <button
      type='button'
      disabled={retrying}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        if (retrying) return;
        setRetrying(true);
        void retryDocumentIndex(fileId)
          .catch(() => undefined)
          .finally(() => setRetrying(false));
      }}
      className='aui-attachment-index-retry text-primary-strong mt-1 text-xs font-medium underline-offset-2 hover:underline disabled:opacity-60'
    >
      {retrying ? 'Retrying…' : 'Retry indexing'}
    </button>
  );
};

const AttachmentRemove: FC<{ name: string; onRemove: (event: ReactMouseEvent) => void }> = ({
  name,
  onRemove
}) => {
  return (
    <TooltipIconButton
      tooltip={`Remove ${name}`}
      onClick={onRemove}
      className='aui-attachment-tile-remove absolute end-1 top-1 size-5 rounded-full bg-black/50! text-white after:absolute after:-inset-1.5 hover:bg-black/70! hover:text-white! active:scale-[0.96] motion-reduce:transition-none [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 focus-visible:opacity-100 transition-opacity duration-150 ease-out'
      side='top'
    >
      <XIcon className='aui-attachment-remove-icon size-3 stroke-[2.5]' />
    </TooltipIconButton>
  );
};

export const UserMessageAttachments: FC = () => {
  return (
    // Same grid column as the user bubble (col-start-2, right side): the
    // previous `col-span-full col-start-1` stretched the card across the
    // whole row from the left, reading as an agent-side attachment.
    // `justify-self-end` pins it right when the bubble column is wider than
    // max-w-sm; otherwise it fills the bubble width like ChatGPT/Claude.
    <div className='aui-user-message-attachments-end col-start-2 row-start-1 flex w-full max-w-sm flex-col gap-1.5 justify-self-end empty:hidden'>
      <MessagePrimitive.Attachments>{() => <AttachmentUI />}</MessagePrimitive.Attachments>
    </div>
  );
};

export const ComposerAttachments: FC = () => {
  const rowRef = useRef<HTMLDivElement | null>(null);
  // Safety net for the imperative row hide in AttachmentUI.handleRemove:
  // if the row re-renders with attachments again (added one mid-delete,
  // removal failed after unmount racing, etc.), drop the inline override
  // so the CSS `empty:hidden` rule owns visibility again.
  const attachmentCount = useAuiState((s) => s.composer.attachments.length);
  useEffect(() => {
    rowRef.current?.style.removeProperty('display');
  }, [attachmentCount]);
  return (
    // `relative`: containing block for the delete ghost (row-relative
    // absolute positioning, immune to transformed ancestors above).
    <div
      ref={rowRef}
      className='aui-composer-attachments relative flex w-full flex-row items-center gap-2 overflow-x-auto empty:hidden'
    >
      <ComposerPrimitive.Attachments>{() => <AttachmentUI />}</ComposerPrimitive.Attachments>
    </div>
  );
};
