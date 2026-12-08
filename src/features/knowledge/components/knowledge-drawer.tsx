'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import Image from '@/spa/image';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Icons } from '@/components/icons';
import { useAgentPanel } from '@/features/ai-agent/components/agent-panel';
import { useRouter } from '@/spa/router';
import { cn, formatBytes } from '@/lib/utils';

import {
  deleteKnowledgeFile,
  getKnowledgePreviewBlob,
  knowledgeDownloadUrl,
  patchKnowledgeFile,
  reindexKnowledgeFile
} from '../api/service';
import {
  knowledgeContentQueryOptions,
  knowledgeDetailQueryOptions,
  knowledgeKeys,
  knowledgeUsagesQueryOptions,
  knowledgeWebSourcesQueryOptions
} from '../api/queries';
import { buildWebSourceMap } from '../api/web-source';
import type { KnowledgeDetail, KnowledgeSheet } from '../api/types';
import { explorerConnectionsQueryOptions } from '@/features/sql-editor/api/queries';
import { getExplorerTableSample } from '@/features/sql-editor/api/service';
import { formatAbsoluteTime, formatRelativeTime } from './knowledge-utils';
import { userFacingError } from '@/lib/user-error';

function Kv({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div className='border-border flex justify-between gap-4 border-b py-1.5'>
      <span className='text-muted-foreground shrink-0'>{label}</span>
      <span className={cn('text-right break-all', mono && 'font-mono text-xs')}>{value}</span>
    </div>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className='mb-5'>
      <h4 className='text-muted-foreground mb-1 text-dense font-semibold tracking-wide uppercase'>
        {title}
      </h4>
      {children}
    </section>
  );
}

export function PreviewPane({ detail }: { detail: KnowledgeDetail }) {
  const { t } = useTranslation();
  const [url, setUrl] = React.useState<string | null>(null);
  const [failed, setFailed] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setUrl(null);
    setFailed(false);
    // Tables render their sample rows (Content tab); images/PDFs stream bytes.
    if (detail.kind !== 'table') {
      void getKnowledgePreviewBlob(detail.fileId)
        .then(async (blob) => {
          if (cancelled) return;
          objectUrl = URL.createObjectURL(blob);
          setUrl(objectUrl);
        })
        .catch(() => {
          if (!cancelled) setFailed(true);
        });
    }
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [detail.fileId, detail.kind]);

  if (detail.kind === 'table') {
    return (
      <p className='text-muted-foreground text-sm'>
        {t('knowledge.tabContent')} — {detail.rowCount.toLocaleString()}
      </p>
    );
  }
  if (failed) {
    return <p className='text-muted-foreground text-sm'>{t('knowledge.previewUnavailable')}</p>;
  }
  if (!url) return <Skeleton className='h-64 w-full' />;
  if (detail.mime.startsWith('image/')) {
    return (
      <Image
        src={url}
        alt={detail.name}
        className='max-h-[60vh] w-full rounded-lg object-contain'
      />
    );
  }
  return (
    <iframe
      title={detail.name}
      src={url}
      sandbox='allow-same-origin'
      className='h-[60vh] w-full rounded-lg border'
    />
  );
}

/**
 * One table sheet: live 100-row sample (Explorer DuckDB, falls back to the
 * 5 upload-time preview rows) + editable column descriptions (PATCH saved,
 * surfaced to the Agent via the uploads catalog).
 */
function TableSheetSection({
  fileId,
  workspaceId,
  sheet,
  detailSheet,
  onSaved
}: {
  fileId: string;
  workspaceId: string;
  sheet: { name: string; columns: string[]; rowCount: number; previewRows: unknown[][] };
  detailSheet?: KnowledgeSheet;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const connectionsQuery = useQuery({
    ...explorerConnectionsQueryOptions(workspaceId),
    enabled: workspaceId !== ''
  });
  const uploadsConn = (connectionsQuery.data ?? []).find((conn) => conn.dbType === 'uploads');
  const table = detailSheet?.table ?? null;
  const sampleQuery = useQuery({
    queryKey: ['knowledge', 'sample', workspaceId, table],
    queryFn: () =>
      getExplorerTableSample('uploads', table as string, 100, undefined, uploadsConn?.id),
    enabled: workspaceId !== '' && !!table && !!uploadsConn,
    staleTime: 60 * 1000
  });
  const sample = sampleQuery.data;
  const columns: string[] = sample ? sample.meta.map((meta) => meta.name) : sheet.columns;
  const rows: unknown[][] = sample
    ? sample.data.map((record) => columns.map((column) => record[column]))
    : sheet.previewRows;
  const total = sheet.rowCount;

  const descriptions = detailSheet?.descriptions ?? {};

  return (
    <section>
      <h4 className='mb-1 font-mono text-xs'>{sheet.name}</h4>
      <p className='text-muted-foreground mb-2 text-xs'>
        {t('knowledge.previewRowsNote', { count: rows.length, total: total.toLocaleString() })}
      </p>
      <div className='overflow-x-auto rounded-lg border'>
        <table className='w-full font-mono text-xs'>
          <thead>
            <tr className='border-b'>
              {columns.map((column) => (
                <th key={column} className='px-2 py-1.5 text-left text-sm font-medium uppercase'>
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index} className='border-b last:border-0'>
                {(row as unknown[]).map((cell, cellIndex) => (
                  <td key={cellIndex} className='max-w-48 truncate px-2 py-1.5'>
                    {String(cell ?? '')}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h4 className='text-muted-foreground mt-3 mb-1 text-dense font-semibold tracking-wide uppercase'>
        {t('knowledge.schemaColumns')}
      </h4>
      <div className='overflow-x-auto rounded-lg border'>
        <table className='w-full text-xs'>
          <thead>
            <tr className='text-muted-foreground border-b'>
              <th className='px-2 py-1.5 text-left text-sm font-medium uppercase'>
                {t('knowledge.colColumn')}
              </th>
              <th className='px-2 py-1.5 text-left text-sm font-medium uppercase'>
                {t('knowledge.colType')}
              </th>
              <th className='px-2 py-1.5 text-left text-sm font-medium uppercase'>
                {t('knowledge.colDescription')}
              </th>
            </tr>
          </thead>
          <tbody>
            {sheet.columns.map((column, index) => (
              <tr key={column} className='border-b last:border-0'>
                <td className='px-2 py-1.5 font-mono'>{column}</td>
                <td className='text-muted-foreground px-2 py-1.5 font-mono'>
                  {sample?.meta[index]?.type ?? '—'}
                </td>
                <td className='text-muted-foreground px-2 py-1.5'>{descriptions[column] ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function ContentPane({
  fileId,
  kind,
  workspaceId,
  detail
}: {
  fileId: string;
  kind: string;
  workspaceId: string;
  detail?: KnowledgeDetail;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const contentQuery = useQuery(knowledgeContentQueryOptions(fileId));
  const content = contentQuery.data;

  if (contentQuery.isLoading) return <Skeleton className='h-48 w-full' />;
  if (!content)
    return <p className='text-muted-foreground text-sm'>{t('knowledge.contentFailed')}</p>;

  if (content.kind === 'table') {
    return (
      <div className='space-y-6'>
        {(content.sheets ?? []).map((sheet) => (
          <TableSheetSection
            key={sheet.name}
            fileId={fileId}
            workspaceId={workspaceId}
            sheet={sheet}
            detailSheet={detail?.sheets.find((entry) => entry.name === sheet.name)}
            onSaved={() => {
              void queryClient.invalidateQueries({ queryKey: knowledgeKeys.content(fileId) });
              void queryClient.invalidateQueries({ queryKey: knowledgeKeys.detail(fileId) });
            }}
          />
        ))}
      </div>
    );
  }

  const chunks = content.chunks ?? [];
  if (chunks.length === 0) {
    return (
      <p className='text-muted-foreground py-10 text-center text-sm'>
        {content.state === 'failed' ? t('knowledge.contentFailed') : t('knowledge.contentPending')}
      </p>
    );
  }
  if (kind === 'image') {
    return (
      <div className='space-y-2'>
        {chunks.map((chunk) => (
          <div key={chunk.seq} className='rounded-lg border p-3 text-sm leading-relaxed'>
            <p className='text-muted-foreground mb-1 text-dense'>{t('knowledge.captionTitle')}</p>
            <p className='whitespace-pre-wrap'>{chunk.text}</p>
          </div>
        ))}
      </div>
    );
  }
  return (
    <div>
      <p className='bg-muted mb-3 rounded-lg p-2.5 text-sm text-muted-foreground leading-relaxed'>
        {t('knowledge.chunkBoundariesNote')}
      </p>
      <div className='space-y-2'>
        {chunks.slice(0, 50).map((chunk) => (
          <div key={chunk.seq} className='rounded-lg border p-3 text-sm leading-relaxed'>
            <p className='text-muted-foreground mb-1 font-mono text-dense'>
              {t('knowledge.chunkLabel', { n: chunk.seq + 1 })}
              {chunk.page !== null && chunk.page !== undefined ? ` · p.${chunk.page}` : ''} ·{' '}
              {chunk.tokens} tokens
            </p>
            <p className='whitespace-pre-wrap'>{chunk.text}</p>
          </div>
        ))}
      </div>
      {chunks.length > 50 && (
        <p className='text-muted-foreground mt-2 text-xs'>
          {t('knowledge.moreChunks', { count: chunks.length - 50 })}
        </p>
      )}
    </div>
  );
}

function extentValue(detail: KnowledgeDetail, t: (key: string) => string): React.ReactNode {
  if (detail.kind === 'table') {
    const cols = detail.sheets.reduce((sum, sheet) => sum + sheet.columns.length, 0);
    return `${detail.rowCount.toLocaleString()} × ${cols}`;
  }
  if (detail.kind === 'image') return t('knowledge.fieldExtentImage');
  return detail.pages !== null && detail.pages !== undefined
    ? detail.pages
    : t('knowledge.notAvailable');
}

export function DetailsPane({
  detail,
  onChanged
}: {
  detail: KnowledgeDetail;
  onChanged?: () => void;
}) {
  const { t } = useTranslation();

  const sourceLabel =
    detail.source === 'knowledge_page'
      ? t('knowledge.fieldSourceKnowledge')
      : detail.source === 'agent_conversation'
        ? t('knowledge.fieldSourceConversation')
        : detail.source === 'web_ingest'
          ? t('knowledge.fieldSourceWeb')
          : t('knowledge.fieldSourceApi');
  // Web attribution joined client-side (see knowledge-table.tsx): the
  // detail payload carries no origin_url by design.
  const webSourcesQuery = useQuery(knowledgeWebSourcesQueryOptions());
  const webSource =
    detail.source === 'web_ingest'
      ? buildWebSourceMap(webSourcesQuery.data?.files ?? []).get(detail.fileId)
      : undefined;
  return (
    <div>
      <Group title={t('knowledge.detailBasic')}>
        <Kv label={t('knowledge.fieldFileName')} value={detail.name} />
        <Kv label={t('knowledge.fieldType')} value={detail.mime} mono />
        <Kv label={t('knowledge.fieldSize')} value={formatBytes(detail.sizeBytes)} />
        <Kv
          label={
            detail.kind === 'table' ? t('knowledge.fieldExtentTable') : t('knowledge.fieldExtent')
          }
          value={extentValue(detail, t)}
        />
      </Group>
      <Group title={t('knowledge.detailSource')}>
        <Kv label={t('knowledge.fieldUploadedBy')} value={t('knowledge.you')} />
        <Kv
          label={t('knowledge.fieldUploadedAt')}
          value={
            detail.updatedAt ? formatAbsoluteTime(detail.updatedAt) : t('knowledge.notAvailable')
          }
        />
        <Kv label={t('knowledge.fieldSource')} value={sourceLabel} />
        {webSource?.originUrl && (
          <Kv
            label={t('knowledge.fieldOriginUrl')}
            value={
              <a
                href={webSource.originUrl}
                target='_blank'
                rel='noopener noreferrer'
                title={webSource.originUrl}
                className='text-primary-strong block max-w-64 truncate underline underline-offset-2 hover:opacity-80'
              >
                {webSource.originUrl}
              </a>
            }
          />
        )}
        {webSource?.fetchedAt && (
          <Kv
            label={t('knowledge.fieldFetchedAt')}
            value={formatAbsoluteTime(webSource.fetchedAt)}
          />
        )}
        <Kv
          label={t('knowledge.fieldAuthor')}
          value={detail.docMeta?.author ?? t('knowledge.notAvailable')}
        />
        <Kv
          label={t('knowledge.fieldModifiedBy')}
          value={detail.docMeta?.modified_by ?? t('knowledge.notAvailable')}
        />
      </Group>
      <Group title={t('knowledge.detailIndexing')}>
        <Kv
          label={t('knowledge.fieldParser')}
          value={detail.parserVersion ?? t('knowledge.notAvailable')}
          mono
        />
        <Kv label={t('knowledge.fieldChunks')} value={detail.chunkCount} />
        <Kv
          label={t('knowledge.fieldLastIndexed')}
          value={
            detail.updatedAt ? formatAbsoluteTime(detail.updatedAt) : t('knowledge.notAvailable')
          }
        />
        <Kv
          label={t('knowledge.fieldChecksum')}
          value={
            detail.sha256 ? (
              <span title={detail.sha256}>{`${detail.sha256.slice(0, 12)}…`}</span>
            ) : (
              t('knowledge.notAvailable')
            )
          }
          mono
        />
      </Group>
      <Group title={t('knowledge.detailManage')}>
        <Kv
          label={t('knowledge.fieldVisibility')}
          value={
            detail.visibility === 'organization'
              ? t('knowledge.fieldVisibilityOrganization')
              : t('knowledge.fieldVisibilityWorkspace')
          }
        />
        <Kv
          label={t('knowledge.fieldTags')}
          value={detail.tags.length > 0 ? detail.tags.join(', ') : t('knowledge.notAvailable')}
        />
      </Group>
    </div>
  );
}

export function ActivityPane({ fileId, workspaceId }: { fileId: string; workspaceId: string }) {
  const { t } = useTranslation();
  const usagesQuery = useQuery(knowledgeUsagesQueryOptions(fileId));
  const usages = usagesQuery.data?.usages ?? [];
  if (usagesQuery.isLoading) return <Skeleton className='h-24 w-full' />;
  return (
    <div>
      <p className='bg-muted mb-3 rounded-lg p-2.5 text-sm text-muted-foreground leading-relaxed'>
        {t('knowledge.activityNote')}
      </p>
      {usages.length === 0 ? (
        <p className='text-muted-foreground py-6 text-center text-sm'>
          {t('knowledge.activityEmpty')}
        </p>
      ) : (
        usages.map((usage) => (
          <a
            key={`${usage.threadId}-${usage.toolName}-${usage.usedAt}`}
            href={`/w/${workspaceId}/agent?thread=${encodeURIComponent(usage.threadId)}`}
            className='border-border hover:bg-muted flex items-center justify-between gap-4 border-b py-2'
          >
            <span className='truncate text-[13.5px]'>{usage.threadTitle}</span>
            <span
              className='text-muted-foreground shrink-0 font-mono text-dense'
              title={formatAbsoluteTime(usage.usedAt)}
            >
              {formatRelativeTime(usage.usedAt, t('knowledge.justNow'))}
            </span>
          </a>
        ))
      )}
    </div>
  );
}

export function KnowledgeDrawer({
  fileId,
  workspaceId,
  onClose
}: {
  fileId: string | null;
  workspaceId: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const router = useRouter();
  const { open: openAgent } = useAgentPanel();
  const [tab, setTab] = React.useState('preview');

  const detailQuery = useQuery({
    ...knowledgeDetailQueryOptions(fileId ?? ''),
    enabled: fileId !== null,
    refetchInterval: (query) => (query.state.data?.status === 'processing' ? 3000 : false)
  });
  const detail = fileId ? detailQuery.data : undefined;

  React.useEffect(() => {
    setTab('preview');
  }, [fileId]);

  const handleAskAgent = () => {
    if (!detail) return;
    openAgent({
      presetPrompt: `I have a question about the file "${detail.name}" (file id ${detail.fileId}). `
    });
  };

  const handleOpenInCatalog = () => {
    const table = detail?.sheets.map((sheet) => sheet.table).find(Boolean);
    if (!table) return;
    router.push(
      `/w/${workspaceId}/catalog?${new URLSearchParams({ database: 'files', table }).toString()}`
    );
    onClose();
  };

  const handleExpand = () => {
    if (!fileId) return;
    router.push(`/w/${workspaceId}/knowledge/${encodeURIComponent(fileId)}`);
    onClose();
  };

  return (
    <Sheet open={fileId !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side='right' className='flex w-[460px] max-w-full flex-col sm:max-w-[460px]'>
        {!detail ? (
          <div className='space-y-3 p-4'>
            <Skeleton className='h-5 w-3/4' />
            <Skeleton className='h-4 w-1/2' />
            <Skeleton className='h-64 w-full' />
          </div>
        ) : (
          <>
            <SheetHeader className='border-b pb-3 text-left'>
              <SheetTitle className='text-sm leading-snug break-all'>{detail.name}</SheetTitle>
              <p className='text-muted-foreground text-xs'>
                {formatBytes(detail.sizeBytes)} ·{' '}
                {detail.usageMode === 'query' ? t('knowledge.useQuery') : t('knowledge.useSearch')}{' '}
                ·{' '}
                {detail.status === 'ready'
                  ? t('knowledge.statusFilterReady')
                  : detail.status === 'failed'
                    ? t('knowledge.indexFailed')
                    : detail.status === 'ephemeral'
                      ? t('agentV2.ephemeralOnly')
                      : t('knowledge.statusFilterProcessing')}
              </p>
              <div className='mt-2 flex flex-wrap gap-1.5'>
                <Button size='sm' onClick={handleAskAgent}>
                  <Icons.sparkles className='size-3.5' />
                  {t('knowledge.askAgent')}
                </Button>
                {detail.kind === 'table' && (
                  <Button size='sm' variant='outline' onClick={handleOpenInCatalog}>
                    <Icons.externalLink className='size-3.5' />
                    {t('catalog.file.openInCatalog')}
                  </Button>
                )}
                <Button
                  size='sm'
                  variant='outline'
                  onClick={() =>
                    window.open(knowledgeDownloadUrl(detail.fileId), '_blank', 'noopener')
                  }
                >
                  <Icons.download className='size-3.5' />
                  {t('knowledge.download')}
                </Button>
                <Button
                  size='sm'
                  variant='outline'
                  onClick={handleExpand}
                  title={t('knowledge.expandFullPage')}
                >
                  <Icons.maximize className='size-3.5' />
                </Button>
              </div>
            </SheetHeader>
            <Tabs value={tab} onValueChange={setTab} className='flex min-h-0 flex-1 flex-col'>
              <TabsList className='justify-start rounded-none border-b bg-transparent px-4'>
                <TabsTrigger value='preview'>{t('knowledge.tabPreview')}</TabsTrigger>
                <TabsTrigger value='content'>{t('knowledge.tabContent')}</TabsTrigger>
                <TabsTrigger value='details'>{t('knowledge.tabDetails')}</TabsTrigger>
                <TabsTrigger value='activity'>{t('knowledge.tabActivity')}</TabsTrigger>
              </TabsList>
              <div className='min-h-0 flex-1 overflow-y-auto p-4'>
                {detail.status === 'failed' && detail.error && (
                  <p className='text-destructive bg-destructive/10 mb-3 rounded-lg p-2.5 text-sm'>
                    {detail.error}
                  </p>
                )}
                <TabsContent value='preview' className='mt-0'>
                  <p className='bg-muted mb-3 rounded-lg p-2.5 text-sm text-muted-foreground leading-relaxed'>
                    {t('knowledge.previewFromOriginal')}
                  </p>
                  <PreviewPane detail={detail} />
                </TabsContent>
                <TabsContent value='content' className='mt-0'>
                  <ContentPane
                    fileId={detail.fileId}
                    kind={detail.kind}
                    workspaceId={workspaceId}
                    detail={detail}
                  />
                </TabsContent>
                <TabsContent value='details' className='mt-0'>
                  <DetailsPane detail={detail} />
                </TabsContent>
                <TabsContent value='activity' className='mt-0'>
                  <ActivityPane fileId={detail.fileId} workspaceId={workspaceId} />
                </TabsContent>
              </div>
            </Tabs>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
