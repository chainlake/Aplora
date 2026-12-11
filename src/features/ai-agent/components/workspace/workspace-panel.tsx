'use client';

/**
 * Session workspace panel: the conversation's files + generated dashboards
 * (Claude-style Files panel). Data comes from GET workspace + SSE
 * increments — never derived from messages. Sections: "已生成" (dashboards
 * only — individual charts are part of their dashboard and are never
 * listed separately), "文件" (upload cards), empty state with drop zone
 * when there is nothing.
 */

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { Icons } from '@/components/icons';
import { cn, formatBytes } from '@/lib/utils';
import { gatewayApiUrl } from '@/lib/gateway-client';
import type { AgentMessage } from '../../utils/types';
import {
  attachWorkspaceFile,
  extendWorkspaceItem,
  removeWorkspaceItem,
  retryWorkspaceDigest,
  setWorkspaceItemInContext,
  threadWorkspaceQueryOptions,
  triggerFileOcr,
  workspaceKeys,
  type WorkspaceDashboardItem,
  type WorkspaceDbTableItem,
  type WorkspaceAppItem,
  type WorkspaceItem,
  type WorkspaceKnowledgeDocItem,
  type WorkspaceUploadItem
} from '../../utils/workspace';
import { KnowledgePinDialog, RecentPinDialog, TablePinDialog } from './pin-dialogs';
import { WorkspaceThumb } from './workspace-thumb';
import { uploadAgentFile } from '../../utils/api';
import { saveKnowledgeFile } from '@/features/knowledge/api/service';
import { WorkspaceDetail, type WorkspaceDetailTarget } from './workspace-detail';
import { userFacingError } from '@/lib/user-error';

export type { WorkspaceDetailTarget };

function useThreadWorkspace(workspaceId: string, threadId: string | null) {
  const query = useQuery({
    ...threadWorkspaceQueryOptions(workspaceId, threadId),
    // Live tick: "Reading attached file(s)" style indexing flips ready
    // without any message change, so keep polling while something settles.
    refetchInterval: (q) => {
      const items = (q.state.data ?? []) as WorkspaceItem[];
      return items.some(
        (item) =>
          item.itemType === 'upload' &&
          (item.indexStatus === 'queued' ||
            item.indexStatus === 'running' ||
            item.ocrStatus === 'queued' ||
            item.ocrStatus === 'running')
      )
        ? 3000
        : false;
    }
  });
  const items = (query.data ?? []) as WorkspaceItem[];
  return { ...query, items };
}

function FileKindIcon({
  kind,
  mime,
  className
}: {
  kind: string;
  mime: string;
  className?: string;
}) {
  if (kind === 'table') return <Icons.table className={className} />;
  if (kind === 'image') return <Icons.media className={className} />;
  if (kind === 'audio') return <Icons.music className={className} />;
  if (mime === 'application/pdf') return <Icons.fileTypePdf className={className} />;
  if (mime.includes('wordprocessing') || mime === 'application/msword')
    return <Icons.fileTypeDoc className={className} />;
  if (mime.includes('spreadsheet') || mime === 'application/vnd.ms-excel')
    return <Icons.fileTypeXls className={className} />;
  if (mime === 'application/zip') return <Icons.fileZip className={className} />;
  return <Icons.page className={className} />;
}

function KindLabel({ kind }: { kind: string }): React.ReactElement {
  const { t } = useTranslation();
  if (kind === 'table') return <>{t('workspace.kindTable')}</>;
  if (kind === 'image') return <>{t('workspace.kindImage')}</>;
  if (kind === 'audio') return <>{t('workspace.kindAudio')}</>;
  if (kind === 'other') return <>{t('workspace.kindOther')}</>;
  return <>{t('workspace.kindDocument')}</>;
}

function isExpiredUpload(item: WorkspaceUploadItem): boolean {
  if (!item.isEphemeral) return false;
  const ms = Date.parse(item.expiresAt);
  return Number.isFinite(ms) && ms <= Date.now();
}

function StatusPill({ item }: { item: WorkspaceUploadItem }): React.ReactElement | null {
  const { t } = useTranslation();
  if (item.isEphemeral) {
    if (isExpiredUpload(item)) {
      return (
        <span className='text-destructive inline-flex items-center gap-1 rounded-full border border-destructive/40 px-2 py-0.5 text-dense'>
          {t('workspace.statusExpired')}
        </span>
      );
    }
    if (typeof item.expiresInDays === 'number' && item.expiresInDays <= 3) {
      return (
        <span className='inline-flex items-center gap-1 rounded-full border border-amber-500/50 px-2 py-0.5 text-dense text-amber-600 dark:text-amber-400'>
          {t('workspace.statusTempDays', { count: item.expiresInDays })}
        </span>
      );
    }
    return (
      <span className='text-muted-foreground inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-dense'>
        {typeof item.expiresInDays === 'number'
          ? t('workspace.statusTempDays', { count: item.expiresInDays })
          : t('workspace.statusTemp')}
      </span>
    );
  }
  if (item.indexStatus === 'running' || item.indexStatus === 'queued') {
    return (
      <span className='inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-dense text-foreground'>
        <Icons.spinner className='size-3 animate-spin' />
        {t('workspace.statusIndexing')}
      </span>
    );
  }
  if (item.indexStatus === 'failed') {
    return (
      <span className='text-destructive inline-flex items-center gap-1 rounded-full border border-destructive/40 px-2 py-0.5 text-dense'>
        {t('workspace.statusIndexFailed')}
      </span>
    );
  }
  return (
    <span className='inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-dense text-emerald-600 dark:text-emerald-400'>
      <Icons.check className='size-3' />
      {t('workspace.statusSaved')}
    </span>
  );
}

function metaLine(item: WorkspaceUploadItem): string | null {
  const bits: string[] = [];
  if (item.sizeBytes > 0) bits.push(formatBytes(item.sizeBytes, { decimals: 1 }));
  if (item.kind === 'table' && item.sheets.length > 0) {
    const sheets = item.sheets.length;
    const rows = item.sheets.reduce((sum, s) => sum + (s.rowCount || 0), 0);
    bits.push(`${sheets} sheet${sheets > 1 ? 's' : ''} · ${rows.toLocaleString()} rows`);
  }
  if (typeof item.pages === 'number' && item.pages > 0) bits.push(`${item.pages} pages`);
  return bits.length > 0 ? bits.join(' · ') : null;
}

function FileCard({
  workspaceId,
  threadId,
  item,
  onOpen,
  onChanged,
  onReupload
}: {
  workspaceId: string;
  threadId: string;
  item: WorkspaceUploadItem;
  onOpen: () => void;
  onChanged: () => void;
  onReupload: () => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = React.useState(false);
  const meta = metaLine(item);
  const digest = React.useMemo(() => {
    try {
      return item.digestJson
        ? (JSON.parse(item.digestJson) as { needsOcr?: unknown; ocr?: { status?: unknown } })
        : null;
    } catch {
      return null;
    }
  }, [item.digestJson]);
  const needsOcr = digest?.needsOcr === true;
  const ocrStatus =
    typeof digest?.ocr?.status === 'string' ? digest.ocr.status : (item.ocrStatus ?? 'none');
  const ocrActive = ocrStatus === 'queued' || ocrStatus === 'running';
  const expired = isExpiredUpload(item);

  const handleSave = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await saveKnowledgeFile(item.refId);
      toast.success(t('workspace.savedToast'));
      onChanged();
    } catch (error) {
      toast.error(userFacingError(error, t('workspace.saveFailed')));
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await removeWorkspaceItem(workspaceId, threadId, item.id);
      onChanged();
    } catch (error) {
      toast.error(userFacingError(error, t('workspace.removeFailed')));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleContext = async (next: boolean) => {
    try {
      await setWorkspaceItemInContext(workspaceId, threadId, item.id, next);
      onChanged();
    } catch (error) {
      toast.error(userFacingError(error, t('workspace.toggleFailed')));
    }
  };

  const handleDownload = () => {
    window.open(
      gatewayApiUrl(`/api/ai-chat/files/${encodeURIComponent(item.refId)}/content`),
      '_blank',
      'noopener'
    );
  };

  const handleExtend = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const out = await extendWorkspaceItem(workspaceId, threadId, item.id);
      if (out.atCap) toast.info(t('workspace.extendCapped'));
      else toast.success(t('workspace.extendedToast'));
      onChanged();
    } catch (error) {
      toast.error(userFacingError(error, t('workspace.extendFailed')));
    } finally {
      setBusy(false);
    }
  };

  const handleRetryDigest = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await retryWorkspaceDigest(workspaceId, threadId, item.id);
      toast.success(t('workspace.retryDigestToast'));
      onChanged();
    } catch (error) {
      toast.error(userFacingError(error, t('workspace.retryDigestFailed')));
    } finally {
      setBusy(false);
    }
  };

  const handleOcr = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const out = await triggerFileOcr(item.refId);
      if (out.ocrStatus === 'ready') toast.success(t('workspace.ocrReadyToast'));
      else toast.info(t('workspace.ocrQueuedToast'));
      onChanged();
    } catch (error) {
      toast.error(userFacingError(error, t('workspace.ocrFailed')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-workspace-file-id={item.refId}
      className={cn(
        'group flex gap-3 rounded-xl border border-border bg-card p-3 shadow-sm',
        !item.inContext && 'opacity-70'
      )}
    >
      <button
        type='button'
        onClick={onOpen}
        aria-label={t('workspace.previewWithName', { name: item.name })}
        className='flex size-12 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-lg bg-muted text-muted-foreground transition-colors hover:text-foreground'
      >
        {item.kind === 'image' ? (
          <WorkspaceThumb fileId={item.refId} alt='' className='h-full w-full object-cover' />
        ) : (
          <FileKindIcon kind={item.kind} mime={item.mime} className='size-5' />
        )}
      </button>
      <div className='min-w-0 flex-1'>
        <button
          type='button'
          onClick={onOpen}
          title={item.name}
          className='block max-w-full cursor-pointer truncate text-left text-[13.5px] font-medium text-foreground/90 hover:underline'
        >
          {item.name}
        </button>
        {(meta || !item.inContext) && (
          <div className='text-muted-foreground mt-0.5 truncate font-mono text-dense tracking-tight'>
            {[meta, !item.inContext ? t('workspace.notInContext') : null]
              .filter(Boolean)
              .join(' · ')}
          </div>
        )}
        <div className='mt-1 flex items-center gap-2'>
          <KindLabel kind={item.kind} />
          <StatusPill item={item} />
        </div>
        {item.isEphemeral &&
          typeof item.expiresInDays === 'number' &&
          item.expiresInDays <= 3 &&
          !expired && (
            <p className='mt-1.5 text-dense text-amber-600 dark:text-amber-400'>
              {t('workspace.expiringHint')}
            </p>
          )}
        {item.digestStatus === 'failed' && !expired && (
          <p className='mt-1.5 text-dense text-muted-foreground'>
            {t('workspace.digestFailedHint')}
          </p>
        )}
        <div className='mt-2 flex flex-wrap items-center gap-1.5'>
          {item.isEphemeral && !expired && (
            <Button
              type='button'
              size='sm'
              variant='default'
              className='h-7 px-2.5 text-xs'
              disabled={busy}
              onClick={handleSave}
            >
              <Icons.save className='size-3.5' />
              {t('knowledge.saveToKnowledge')}
            </Button>
          )}
          {item.isEphemeral && !expired && (
            <Button
              type='button'
              size='sm'
              variant='ghost'
              className='h-7 px-2 text-xs'
              disabled={busy}
              onClick={handleExtend}
            >
              <Icons.clock className='size-3.5' />
              {t('workspace.extend')}
            </Button>
          )}
          {expired && (
            <Button
              type='button'
              size='sm'
              variant='default'
              className='h-7 px-2.5 text-xs'
              disabled={busy}
              onClick={onReupload}
            >
              <Icons.upload className='size-3.5' />
              {t('workspace.reupload')}
            </Button>
          )}
          {item.digestStatus === 'failed' && !expired && (
            <Button
              type='button'
              size='sm'
              variant='outline'
              className='h-7 px-2 text-xs'
              disabled={busy}
              onClick={handleRetryDigest}
            >
              <Icons.refresh className='size-3.5' />
              {t('workspace.retryDigest')}
            </Button>
          )}
          {needsOcr && !ocrActive && ocrStatus !== 'ready' && (
            <Button
              type='button'
              size='sm'
              variant='outline'
              className='h-7 px-2 text-xs'
              disabled={busy}
              onClick={handleOcr}
            >
              <Icons.sparkles className='size-3.5' />
              {t('workspace.extractText')}
            </Button>
          )}
          {ocrActive && (
            <span className='inline-flex items-center gap-1 px-1 text-dense text-muted-foreground'>
              <Icons.spinner className='size-3 animate-spin' />
              {t('workspace.ocrRunning')}
            </span>
          )}
          {ocrStatus === 'ready' && needsOcr === false && item.kind === 'document' && (
            <span className='inline-flex items-center gap-1 px-1 text-dense text-emerald-600 dark:text-emerald-400'>
              <Icons.check className='size-3' />
              {t('workspace.ocrReady')}
            </span>
          )}
          <Button
            type='button'
            size='sm'
            variant='ghost'
            className='h-7 px-2 text-xs'
            onClick={onOpen}
          >
            <Icons.eye className='size-3.5' />
            {t('workspace.preview')}
          </Button>
          <Button
            type='button'
            size='sm'
            variant='ghost'
            className='h-7 px-2 text-xs'
            onClick={handleDownload}
          >
            <Icons.download className='size-3.5' />
            {t('workspace.download')}
          </Button>
          <Button
            type='button'
            size='sm'
            variant='ghost'
            className='text-muted-foreground hover:text-destructive h-7 px-2 text-xs'
            disabled={busy}
            onClick={handleRemove}
          >
            <Icons.close className='size-3.5' />
            {t('workspace.remove')}
          </Button>
          <label className='text-muted-foreground ml-auto flex cursor-pointer items-center gap-1.5 text-xs'>
            <input
              type='checkbox'
              checked={item.inContext}
              onChange={(event) => void handleToggleContext(event.target.checked)}
              className='size-3.5 accent-primary'
            />
            {t('workspace.inContext')}
          </label>
        </div>
      </div>
    </div>
  );
}

function DashboardCard({ item, onOpen }: { item: WorkspaceDashboardItem; onOpen: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type='button'
      onClick={onOpen}
      data-workspace-dashboard-id={item.refId}
      className='group flex w-full cursor-pointer gap-3 rounded-xl border border-border bg-card p-3 text-left shadow-sm transition-colors hover:border-foreground/25'
    >
      <span className='bg-primary/10 text-primary-strong flex size-12 shrink-0 items-center justify-center rounded-lg'>
        <Icons.dashboard className='size-5' />
      </span>
      <span className='min-w-0 flex-1'>
        <span className='block truncate text-[13.5px] font-medium text-foreground/90'>
          {item.title}
        </span>
        {/* No "Generated" badge: every card in this section is agent-generated,
            so the pill repeated the section heading on every row. */}
        <span className='text-muted-foreground mt-0.5 block text-xs'>
          {t('workspace.dashboardMeta', { count: item.chartCount })}
        </span>
      </span>
      <Icons.chevronRight className='size-4 shrink-0 self-center text-muted-foreground transition-transform group-hover:translate-x-0.5' />
    </button>
  );
}

function AppCard({ item, onOpen }: { item: WorkspaceAppItem; onOpen: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type='button'
      onClick={onOpen}
      data-workspace-app-id={item.refId}
      className='group flex w-full cursor-pointer gap-3 rounded-xl border border-border bg-card p-3 text-left shadow-sm transition-colors hover:border-foreground/25'
    >
      <span className='bg-violet-500/15 text-violet-600 dark:text-violet-400 flex size-12 shrink-0 items-center justify-center rounded-lg'>
        <Icons.gridView className='size-5' />
      </span>
      <span className='min-w-0 flex-1'>
        <span className='block truncate text-[13.5px] font-medium text-foreground/90'>
          {item.title}
        </span>
        <span className='text-muted-foreground mt-0.5 block text-xs'>
          {item.kind === 'chart'
            ? t('agent.appKindChart')
            : item.kind === 'dashboard'
              ? t('agent.appKindDashboard')
              : t('agent.appKindCustom')}
        </span>
      </span>
      <Icons.chevronRight className='size-4 shrink-0 self-center text-muted-foreground transition-transform group-hover:translate-x-0.5' />
    </button>
  );
}

function PinnedCard({
  workspaceId,
  threadId,
  item,
  onChanged
}: {
  workspaceId: string;
  threadId: string;
  item: WorkspaceKnowledgeDocItem | WorkspaceDbTableItem;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = React.useState(false);
  const isTable = item.itemType === 'db_table';
  const label = isTable
    ? `${item.database}${item.schema ? `.${item.schema}` : ''}.${item.table}`
    : item.name;
  const detailLine = isTable
    ? item.available
      ? item.columns
          .slice(0, 6)
          .map((c) => c.name)
          .join(', ') + (item.columns.length > 6 ? ` (+${item.columns.length - 6})` : '')
      : (item.connectionName ?? item.connectionId)
    : item.available
      ? [
          typeof item.pages === 'number' ? t('workspace.pagesCount', { count: item.pages }) : null,
          item.summary
        ]
          .filter(Boolean)
          .join(' · ')
      : t('workspace.pinUnavailable');

  const handleRemove = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await removeWorkspaceItem(workspaceId, threadId, item.id);
      onChanged();
    } catch (error) {
      toast.error(userFacingError(error, t('workspace.removeFailed')));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleContext = async (next: boolean) => {
    try {
      await setWorkspaceItemInContext(workspaceId, threadId, item.id, next);
      onChanged();
    } catch (error) {
      toast.error(userFacingError(error, t('workspace.toggleFailed')));
    }
  };

  return (
    <div
      className={cn(
        'group flex gap-3 rounded-xl border border-border bg-card p-3 shadow-sm',
        !item.inContext && 'opacity-70'
      )}
    >
      <div className='flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted text-muted-foreground'>
        {isTable ? <Icons.database className='size-5' /> : <Icons.page className='size-5' />}
      </div>
      <div className='min-w-0 flex-1'>
        <p
          title={label}
          className='block max-w-full truncate text-left text-[13.5px] font-medium text-foreground/90'
        >
          {label}
        </p>
        <div className='text-muted-foreground mt-0.5 truncate font-mono text-dense tracking-tight'>
          {[
            isTable ? t('workspace.kindPinnedTable') : t('workspace.kindPinnedDoc'),
            !item.available ? t('workspace.pinUnavailableShort') : null,
            !item.inContext ? t('workspace.notInContext') : null
          ]
            .filter(Boolean)
            .join(' · ')}
        </div>
        {detailLine ? (
          <p className='text-muted-foreground mt-0.5 line-clamp-2 text-xs leading-snug'>
            {detailLine}
          </p>
        ) : null}
        <div className='mt-2 flex flex-wrap items-center gap-1.5'>
          <Button
            type='button'
            size='sm'
            variant='ghost'
            className='text-muted-foreground hover:text-destructive h-7 px-2 text-xs'
            disabled={busy}
            onClick={handleRemove}
          >
            <Icons.close className='size-3.5' />
            {t('workspace.remove')}
          </Button>
          <label className='text-muted-foreground ml-auto flex cursor-pointer items-center gap-1.5 text-xs'>
            <input
              type='checkbox'
              checked={item.inContext}
              onChange={(event) => void handleToggleContext(event.target.checked)}
              className='size-3.5 accent-primary'
            />
            {t('workspace.inContext')}
          </label>
        </div>
      </div>
    </div>
  );
}

function AddMenu({
  disabled,
  workspaceId,
  threadId,
  onUploadFiles,
  onChanged
}: {
  disabled?: boolean;
  workspaceId: string;
  threadId: string | null;
  onUploadFiles: (files: File[]) => void;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const [dialog, setDialog] = React.useState<'knowledge' | 'table' | 'recent' | null>(null);
  return (
    <>
      <input
        ref={inputRef}
        type='file'
        multiple
        className='hidden'
        aria-hidden
        tabIndex={-1}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = '';
          if (files.length > 0) onUploadFiles(files);
        }}
      />
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type='button'
              disabled={disabled}
              aria-label={t('workspace.addFile')}
              className='text-muted-foreground hover:text-foreground inline-flex cursor-pointer items-center gap-1 text-xs disabled:cursor-default disabled:opacity-60'
            >
              <Icons.add className='size-3.5' />
              {t('workspace.add')}
            </button>
          }
        />
        <DropdownMenuContent align='end' className='w-52'>
          <DropdownMenuItem
            className='cursor-pointer text-sm'
            onClick={() => inputRef.current?.click()}
          >
            <Icons.upload className='text-muted-foreground size-3.5' />
            {t('workspace.addUpload')}
          </DropdownMenuItem>
          <DropdownMenuItem
            className='cursor-pointer text-sm'
            onClick={() => setDialog('knowledge')}
          >
            <Icons.folderOpen className='text-muted-foreground size-3.5' />
            {t('workspace.addFromKnowledge')}
          </DropdownMenuItem>
          <DropdownMenuItem className='cursor-pointer text-sm' onClick={() => setDialog('table')}>
            <Icons.database className='text-muted-foreground size-3.5' />
            {t('workspace.addTable')}
          </DropdownMenuItem>
          <DropdownMenuItem className='cursor-pointer text-sm' onClick={() => setDialog('recent')}>
            <Icons.clock className='text-muted-foreground size-3.5' />
            {t('workspace.addRecent')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <KnowledgePinDialog
        workspaceId={workspaceId}
        threadId={threadId}
        open={dialog === 'knowledge'}
        onClose={() => setDialog(null)}
        onPinned={onChanged}
      />
      <TablePinDialog
        workspaceId={workspaceId}
        threadId={threadId}
        open={dialog === 'table'}
        onClose={() => setDialog(null)}
        onPinned={onChanged}
      />
      <RecentPinDialog
        workspaceId={workspaceId}
        threadId={threadId}
        open={dialog === 'recent'}
        onClose={() => setDialog(null)}
        onPinned={onChanged}
      />
    </>
  );
}

function ListSkeleton() {
  return (
    <div className='flex flex-col gap-2.5' aria-hidden>
      {[0, 1, 2].map((index) => (
        <div key={index} className='flex gap-3 rounded-xl border border-border bg-card p-3'>
          <Skeleton className='size-12 shrink-0 rounded-lg' />
          <div className='flex-1 space-y-2 py-1'>
            <Skeleton className='h-3.5 w-2/3' />
            <Skeleton className='h-3 w-1/3' />
          </div>
        </div>
      ))}
    </div>
  );
}

export function WorkspacePanel({
  workspaceId,
  threadId,
  messages,
  onToggleWorkspace,
  detail,
  fullscreen,
  onToggleFullscreen,
  onOpenDashboard,
  onOpenApp,
  onOpenFile,
  // Kept for the prop contract (call sites unchanged): chart cards are no
  // longer listed — charts open through their dashboard — so this has no
  // current call site inside the panel.
  onOpenChart: _onOpenChart,
  onCloseDetail
}: {
  workspaceId: string;
  threadId: string | null;
  messages: AgentMessage[];
  onToggleWorkspace: () => void;
  detail: WorkspaceDetailTarget | null;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  onOpenDashboard: (refId: string) => void;
  onOpenApp: (appId: string) => void;
  onOpenFile: (itemId: string) => void;
  onOpenChart: (itemId: string) => void;
  onCloseDetail: () => void;
}): React.ReactElement {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { items, isLoading, isError, error, refetch } = useThreadWorkspace(workspaceId, threadId);
  const [uploading, setUploading] = React.useState(false);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const listRef = React.useRef<HTMLDivElement | null>(null);

  const invalidate = React.useCallback(() => {
    if (!threadId) return;
    void queryClient.invalidateQueries({ queryKey: workspaceKeys.thread(workspaceId, threadId) });
  }, [queryClient, workspaceId, threadId]);

  // New/edited messages can add thread items server-side (user uploads are
  // recorded on send; agent boards land mid-stream and also ping us via SSE).
  const messageCount = messages.length;
  const prevMessageCountRef = React.useRef(messageCount);
  React.useEffect(() => {
    if (prevMessageCountRef.current !== messageCount) {
      prevMessageCountRef.current = messageCount;
      invalidate();
    }
  }, [messageCount, invalidate]);

  // Locate requests from composer attachment chips: open the panel, scroll
  // the card into view and flash it. No match (not yet sent) → no-op.
  const onToggleWorkspaceRef = React.useRef(onToggleWorkspace);
  onToggleWorkspaceRef.current = onToggleWorkspace;
  React.useEffect(() => {
    const onLocate = (event: Event) => {
      const fileId = (event as CustomEvent<{ fileId?: string }>).detail?.fileId;
      const root = listRef.current;
      if (!fileId || !root) return;
      const target = root.querySelector(
        `[data-workspace-file-id="${CSS.escape(fileId)}"]`
      ) as HTMLElement | null;
      if (!target) return;
      onToggleWorkspaceRef.current();
      window.requestAnimationFrame(() => {
        target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        target.animate(
          [
            { boxShadow: '0 0 0 0 transparent' },
            { boxShadow: '0 0 0 2px var(--color-ring)' },
            { boxShadow: '0 0 0 0 transparent' }
          ],
          { duration: 1200 }
        );
      });
    };
    window.addEventListener('chainlake:workspace-locate', onLocate);
    return () => window.removeEventListener('chainlake:workspace-locate', onLocate);
  }, []);

  // If the open detail's item disappears (removed thread-side), drop back.
  React.useEffect(() => {
    if (!detail || items.length === 0) return;
    const stillThere =
      detail.kind === 'file'
        ? items.some((item) => item.id === detail.id)
        : detail.kind === 'chart'
          ? items.some((item) => item.id === detail.id)
          : detail.kind === 'dashboard'
            ? items.some((item) => item.itemType === 'dashboard' && item.refId === detail.refId)
            : detail.kind === 'app'
              ? items.some((item) => item.itemType === 'app' && item.appId === detail.appId)
              : true;
    if (!stillThere) onCloseDetail();
  }, [items, detail, onCloseDetail]);

  const uploadFiles = React.useCallback(
    async (files: File[]) => {
      if (!threadId || files.length === 0) return;
      setUploading(true);
      try {
        const results = await Promise.allSettled(
          files.map(async (file) => {
            const upload = await uploadAgentFile(file);
            await attachWorkspaceFile(workspaceId, threadId, upload.id);
          })
        );
        const failed = results.filter((result) => result.status === 'rejected').length;
        if (failed === 0) toast.success(t('workspace.uploadedToast'));
        else toast.error(t('workspace.uploadPartialFailed', { failed, total: files.length }));
        invalidate();
      } finally {
        setUploading(false);
      }
    },
    [workspaceId, threadId, invalidate, t]
  );

  // Defensive refId dedup: the backend upsert is idempotent, but never
  // render the same board twice. Chart items are intentionally NOT listed:
  // every chart belongs to its dashboard — the board card is the only
  // entry point (opening a bare chart showed a hint page, never a render).
  const dashboards = items.filter(
    (item, index): item is Extract<WorkspaceItem, { itemType: 'dashboard' }> =>
      item.itemType === 'dashboard' &&
      items.findIndex((other) => other.itemType === 'dashboard' && other.refId === item.refId) ===
        index
  );
  // Agent-generated apps share the Generated section with dashboards: the
  // board card used to be the only entry point, now apps stand beside it.
  const apps = items.filter(
    (item, index): item is Extract<WorkspaceItem, { itemType: 'app' }> =>
      item.itemType === 'app' &&
      items.findIndex((other) => other.itemType === 'app' && other.refId === item.refId) === index
  );
  const files = items.filter(
    (item): item is Extract<WorkspaceItem, { itemType: 'upload' }> => item.itemType === 'upload'
  );
  const pinned = items.filter(
    (item): item is WorkspaceKnowledgeDocItem | WorkspaceDbTableItem =>
      item.itemType === 'knowledge_doc' || item.itemType === 'db_table'
  );

  // Header title = the first section the list actually renders, so the panel
  // names what it holds instead of the static "Session Workspace" label.
  const panelTitle = dashboards.length
    ? t('workspace.titleDashboard')
    : pinned.length
      ? t('workspace.titleContext')
      : files.length
        ? t('workspace.titleFiles')
        : t('workspace.titleContext');

  if (detail) {
    return (
      <WorkspaceDetail
        workspaceId={workspaceId}
        items={items}
        messages={messages}
        detail={detail}
        fullscreen={fullscreen}
        onToggleFullscreen={onToggleFullscreen}
        onBack={onCloseDetail}
        onClose={() => {
          onCloseDetail();
          onToggleWorkspace();
        }}
        onSelectDashboard={onOpenDashboard}
      />
    );
  }

  return (
    <div className='flex h-full min-h-0 flex-col'>
      <input
        ref={fileInputRef}
        type='file'
        multiple
        className='hidden'
        aria-hidden
        tabIndex={-1}
        onChange={(event) => {
          const selected = Array.from(event.target.files ?? []);
          event.target.value = '';
          if (selected.length > 0) void uploadFiles(selected);
        }}
      />
      <div className='flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3'>
        {/* Title reflects what the panel actually holds (the old static
            "Session Workspace" label carried no information). Collapse/expand
            + share live in the App header, so no controls are duplicated
            here. */}
        <span className='flex min-w-0 flex-1 items-center gap-1.5 truncate text-sm font-semibold'>
          <Icons.page className='text-muted-foreground size-4 shrink-0' />
          <span className='truncate'>{panelTitle}</span>
        </span>
      </div>
      <div
        ref={listRef}
        className='min-h-0 flex-1 overflow-y-auto p-3'
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) event.preventDefault();
        }}
        onDrop={(event) => {
          const dropped = Array.from(event.dataTransfer.files ?? []);
          if (dropped.length === 0) return;
          event.preventDefault();
          void uploadFiles(dropped);
        }}
      >
        {isLoading ? (
          <ListSkeleton />
        ) : isError ? (
          <div className='flex flex-col items-center gap-2 py-10 text-center'>
            <p className='text-destructive text-sm'>
              {userFacingError(error, t('workspace.loadFailed'))}
            </p>
            <Button type='button' size='sm' variant='outline' onClick={() => void refetch()}>
              {t('workspace.retry')}
            </Button>
          </div>
        ) : items.length === 0 ? (
          <div className='flex flex-col gap-2 pt-2'>
            <div className='rounded-xl border border-dashed border-border px-4 py-7 text-center text-sm text-muted-foreground'>
              {t('workspace.emptyHint')}
            </div>
            <button
              type='button'
              onClick={() => fileInputRef.current?.click()}
              className='rounded-xl border border-dashed border-border px-4 py-2.5 text-center text-xs text-muted-foreground transition-colors hover:border-foreground/25 hover:text-foreground'
            >
              {uploading ? t('workspace.uploading') : t('workspace.dropHint')}
            </button>
          </div>
        ) : (
          <div className='flex flex-col gap-4'>
            {(dashboards.length > 0 || apps.length > 0) && (
              <section aria-label={t('workspace.generatedSection')}>
                <h3 className='mb-2 text-xs font-semibold text-foreground/80'>
                  {t('workspace.generatedSection')}
                </h3>
                <div className='flex flex-col gap-2'>
                  {dashboards.map((item) => (
                    <DashboardCard
                      key={item.id}
                      item={item}
                      onOpen={() => onOpenDashboard(item.refId)}
                    />
                  ))}
                  {apps.map((item) => (
                    <AppCard key={item.id} item={item} onOpen={() => onOpenApp(item.appId)} />
                  ))}
                </div>
              </section>
            )}
            {pinned.length > 0 && (
              <section aria-label={t('workspace.pinnedSection')}>
                <h3 className='mb-2 text-xs font-semibold text-foreground/80'>
                  {t('workspace.pinnedSection')}
                </h3>
                <div className='flex flex-col gap-2'>
                  {pinned.map((item) => (
                    <PinnedCard
                      key={item.id}
                      workspaceId={workspaceId}
                      threadId={threadId ?? ''}
                      item={item}
                      onChanged={invalidate}
                    />
                  ))}
                </div>
              </section>
            )}
            {files.length > 0 && (
              <section aria-label={t('workspace.filesSection')}>
                <div className='mb-2 flex items-center justify-between'>
                  <h3 className='text-xs font-semibold text-foreground/80'>
                    {t('workspace.filesSection')}
                  </h3>
                  <AddMenu
                    workspaceId={workspaceId}
                    threadId={threadId}
                    onUploadFiles={(selected) => void uploadFiles(selected)}
                    onChanged={invalidate}
                  />
                </div>
                <div className='flex flex-col gap-2'>
                  {files.map((item) => (
                    <FileCard
                      key={item.id}
                      workspaceId={workspaceId}
                      threadId={threadId ?? ''}
                      item={item}
                      onOpen={() => onOpenFile(item.id)}
                      onChanged={invalidate}
                      onReupload={() => fileInputRef.current?.click()}
                    />
                  ))}
                </div>
              </section>
            )}
            {uploading && (
              <p className='text-center text-xs text-muted-foreground'>
                <Icons.spinner className='mr-1 inline size-3 animate-spin' />
                {t('workspace.uploading')}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
