'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import { Icons } from '@/components/icons';
import Link from '@/spa/link';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';

import type { KnowledgeFile, KnowledgeStatus } from '../api/types';
import { needsPrepHint } from '../api/prep-hint';
import { buildWebSourceMap, webSourceDomain } from '../api/web-source';
import { knowledgeWebSourcesQueryOptions } from '../api/queries';
import { formatAbsoluteTime, formatBytes, formatRelativeTime, stageStep } from './knowledge-utils';

export type KnowledgeSort = 'name' | 'size' | 'updated';

function KindIcon({ kind, mime, className }: { kind: string; mime: string; className?: string }) {
  if (kind === 'table') return <Icons.table className={className} />;
  if (kind === 'image') return <Icons.media className={className} />;
  if (kind === 'audio') return <Icons.music className={className} />;
  if (mime === 'application/pdf') return <Icons.fileTypePdf className={className} />;
  if (mime.includes('wordprocessing') || mime === 'application/msword')
    return <Icons.fileTypeDoc className={className} />;
  if (mime.includes('spreadsheet') || mime === 'application/vnd.ms-excel')
    return <Icons.fileTypeXls className={className} />;
  return <Icons.page className={className} />;
}

function UseAsBadge({ usageMode }: { usageMode: string }) {
  const { t } = useTranslation();
  const label =
    usageMode === 'query'
      ? t('knowledge.useQuery')
      : usageMode === 'search_query'
        ? t('knowledge.useSearchQuery')
        : t('knowledge.useSearch');
  return (
    <span className='border-border inline-block rounded-md border px-2 py-0.5 text-xs'>
      {label}
    </span>
  );
}

function StageLabel({ stage }: { stage: string | null }) {
  const { t } = useTranslation();
  const step = stageStep(stage);
  const name =
    stage === 'chunking'
      ? t('knowledge.stageChunking', { defaultValue: 'Chunking' })
      : stage === 'embedding'
        ? t('knowledge.stageEmbedding', { defaultValue: 'Embedding' })
        : t('knowledge.stageParsing', { defaultValue: 'Parsing' });
  return (
    <>
      {name} · {t('knowledge.stageShort', { current: step })}
    </>
  );
}

export function StatusCell({
  file,
  onOpenVolume
}: {
  file: KnowledgeFile;
  onOpenVolume: (file: KnowledgeFile) => void;
}) {
  const { t } = useTranslation();
  if (file.status === 'processing') {
    if (!file.stage || file.stage === 'pending') {
      return (
        <span className='text-muted-foreground flex items-center gap-1.5 text-sm'>
          <Icons.spinner className='size-3 animate-spin' />
          {t('knowledge.statusFilterProcessing')}
        </span>
      );
    }
    return (
      <span className='text-primary-strong flex items-center gap-1.5 text-sm'>
        <Icons.spinner className='size-3 animate-spin' />
        <StageLabel stage={file.stage} />
      </span>
    );
  }
  if (file.status === 'failed') {
    return (
      <span className='text-destructive flex items-center gap-1.5 text-sm' title={file.error ?? ''}>
        <Icons.alertCircle className='size-3.5' />
        {t('knowledge.indexFailed')}
        <button
          type='button'
          onClick={(event) => {
            event.stopPropagation();
            onOpenVolume(file);
          }}
          className='text-primary-strong cursor-pointer underline underline-offset-2 hover:opacity-80'
        >
          {t('knowledge.retryInVolume')}
        </button>
      </span>
    );
  }
  if (file.status === 'ephemeral') {
    return (
      <span className='text-muted-foreground text-sm' title={t('agentV2.ephemeralOnly')}>
        {t('agentV2.ephemeralOnly')}
      </span>
    );
  }
  // Ready: no capsule — muted info density (chunks / rows), nothing for the rest.
  const info =
    file.kind === 'table'
      ? t('knowledge.rowsCount', { count: file.rowCount.toLocaleString() })
      : file.chunkCount > 0
        ? t('knowledge.chunks', { count: file.chunkCount })
        : '';
  return (
    <span className='text-muted-foreground text-sm' title={t('knowledge.statusFilterReady')}>
      {info}
    </span>
  );
}

export interface KnowledgeRowActions {
  onOpen: (file: KnowledgeFile) => void;
  onDownload: (file: KnowledgeFile) => void;
  onQueryInCatalog: (file: KnowledgeFile) => void;
  onViewInCatalog: (file: KnowledgeFile) => void;
  onViewInVolume: (file: KnowledgeFile) => void;
}

/**
 * Native checkbox matching the knowledge mockup (`input[type=checkbox]`
 * with `accent-color: --pri`). The shared Base-UI `Checkbox` renders a
 * custom div (rounded box + lucide check) that reads visually different
 * from the mockup's small native control — so this table uses the
 * platform control directly, scoped to this file.
 */
function KnowledgeCheckbox({
  checked,
  indeterminate = false,
  onChange,
  label
}: {
  checked: boolean;
  indeterminate?: boolean;
  onChange: (checked: boolean) => void;
  label: string;
}) {
  return (
    <input
      ref={(el) => {
        if (el) el.indeterminate = indeterminate;
      }}
      type='checkbox'
      checked={checked}
      onChange={(event) => onChange(event.target.checked)}
      aria-label={label}
      className='accent-primary size-4 shrink-0 cursor-pointer align-middle'
    />
  );
}

function RowMenu({ file, actions }: { file: KnowledgeFile; actions: KnowledgeRowActions }) {
  const { t } = useTranslation();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type='button'
            aria-label={t('knowledge.rowActions')}
            className='text-muted-foreground hover:bg-foreground/10 hover:text-accent-foreground flex size-6 cursor-pointer items-center justify-center rounded-md opacity-0 transition-[background-color,color,opacity] duration-75 ease-out group-hover:opacity-100 group-has-[[data-popup-open]]:opacity-100 focus-visible:opacity-100 data-[popup-open]:bg-foreground/10 data-[popup-open]:opacity-100'
          />
        }
      >
        <Icons.ellipsis className='size-4' />
      </DropdownMenuTrigger>
      <DropdownMenuContent align='end' className='min-w-32 overflow-hidden rounded-xl shadow-lg'>
        <DropdownMenuItem
          className='cursor-pointer rounded-lg px-2.5 py-1.5 text-sm'
          onClick={() => actions.onOpen(file)}
        >
          {t('knowledge.openDetails')}
        </DropdownMenuItem>
        <DropdownMenuItem
          className='cursor-pointer rounded-lg px-2.5 py-1.5 text-sm'
          onClick={() => actions.onDownload(file)}
        >
          {t('knowledge.download')}
        </DropdownMenuItem>
        {file.kind === 'table' && (
          <DropdownMenuItem
            className='cursor-pointer rounded-lg px-2.5 py-1.5 text-sm'
            onClick={() => actions.onQueryInCatalog(file)}
          >
            {t('knowledge.queryInCatalog')}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          className='cursor-pointer rounded-lg px-2.5 py-1.5 text-sm'
          onClick={() => actions.onViewInCatalog(file)}
        >
          {t('knowledge.viewInCatalog')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function KnowledgeTable({
  files,
  selected,
  onToggle,
  onToggleAll,
  allSelected,
  sort,
  order,
  onSort,
  actions
}: {
  files: KnowledgeFile[];
  selected: Set<string>;
  onToggle: (fileId: string) => void;
  onToggleAll: (checked: boolean) => void;
  allSelected: boolean;
  sort: KnowledgeSort | null;
  order: 'asc' | 'desc';
  onSort: (sort: KnowledgeSort) => void;
  actions: KnowledgeRowActions;
}) {
  const { t } = useTranslation();
  const routes = useWorkspaceRoutes();
  // Web attribution joined client-side: the Knowledge payloads do not
  // carry origin_url (deliberate — no Gateway shape change in this plan).
  const webSourcesQuery = useQuery(knowledgeWebSourcesQueryOptions());
  const webSources = React.useMemo(
    () => buildWebSourceMap(webSourcesQuery.data?.files ?? []),
    [webSourcesQuery.data]
  );

  const sortIndicator = (key: KnowledgeSort) =>
    sort === key ? (
      <span aria-hidden className='ml-1 inline-flex'>
        {order === 'asc' ? (
          <Icons.chevronUp className='size-3 text-foreground' />
        ) : (
          <Icons.chevronDown className='size-3 text-foreground' />
        )}
      </span>
    ) : (
      <span aria-hidden className='ml-1 inline-flex'>
        <Icons.chevronsUpDown className='text-muted-foreground/70 size-3 transition-colors group-hover/sort:text-foreground' />
      </span>
    );

  const headerButton = (key: KnowledgeSort, label: string) => (
    <button
      type='button'
      onClick={() => onSort(key)}
      className='group/sort hover:text-foreground inline-flex cursor-pointer items-center font-medium'
    >
      {label}
      {sortIndicator(key)}
    </button>
  );

  return (
    // Readability exemption (user-confirmed 2026-11-03): Knowledge list
    // *rows* read at body size (`text-sm`) instead of the shared table
    // default `text-xs` — file names, size, uploader, and updated-at are
    // scanned per-row, not dense numeric columns. Headers are already
    // `text-sm` via the shared TableHead. Scope stays on this table.
    <Table className='text-sm'>
      <TableHeader>
        {/* No row-hover on the header: only body rows highlight. */}
        <TableRow className='hover:bg-transparent'>
          <TableHead className='w-8'>
            <KnowledgeCheckbox
              checked={allSelected}
              indeterminate={!allSelected && selected.size > 0}
              onChange={onToggleAll}
              label={t('knowledge.selectAll')}
            />
          </TableHead>
          <TableHead className='text-sm text-muted-foreground'>
            {headerButton('name', t('knowledge.colName'))}
          </TableHead>
          <TableHead className='text-sm text-muted-foreground'>{t('knowledge.colUseAs')}</TableHead>
          <TableHead className='text-sm text-muted-foreground'>
            {t('knowledge.colStatus')}
          </TableHead>
          <TableHead className='hidden text-sm text-muted-foreground md:table-cell'>
            {headerButton('size', t('knowledge.colSize'))}
          </TableHead>
          <TableHead className='hidden text-sm text-muted-foreground md:table-cell'>
            {t('knowledge.colUploadedBy')}
          </TableHead>
          <TableHead className='hidden text-sm text-muted-foreground md:table-cell'>
            {headerButton('updated', t('knowledge.colUpdated'))}
          </TableHead>
          <TableHead className='w-10' />
        </TableRow>
      </TableHeader>
      <TableBody>
        {files.map((file) => {
          const checked = selected.has(file.fileId);
          const prepHint = needsPrepHint(file);
          return (
            <TableRow
              key={file.fileId}
              data-state={checked ? 'selected' : undefined}
              onClick={() => actions.onOpen(file)}
              // Same contract as the chat-history row: hold the hover tint
              // while the "..." menu is open, even after the pointer moves
              // onto the portal menu.
              className='group h-11 cursor-pointer has-data-[popup-open]:bg-row-hover'
            >
              <TableCell onClick={(event) => event.stopPropagation()}>
                <KnowledgeCheckbox
                  checked={checked}
                  onChange={() => onToggle(file.fileId)}
                  label={file.name}
                />
              </TableCell>
              <TableCell>
                <div className='flex max-w-90 items-center gap-2.5'>
                  <KindIcon
                    kind={file.kind}
                    mime={file.mime}
                    className='text-muted-foreground size-4 shrink-0'
                  />
                  <span title={file.name} className='truncate'>
                    {file.name}
                  </span>
                  {prepHint && (
                    <Link
                      href={`${routes?.dataPrepNew ?? '/data-prep/new'}?fileId=${encodeURIComponent(file.fileId)}`}
                      onClick={(event) => event.stopPropagation()}
                      title={t(
                        prepHint === 'empty'
                          ? 'knowledge.prepHintEmpty'
                          : 'knowledge.prepHintUnreadable'
                      )}
                      className='text-primary-strong shrink-0 text-xs underline underline-offset-2 hover:opacity-80'
                    >
                      {t('knowledge.prepareInDataPrep')}
                    </Link>
                  )}
                  {(() => {
                    const web =
                      file.source === 'web_ingest' ? webSources.get(file.fileId) : undefined;
                    const domain = web ? webSourceDomain(web.originUrl) : null;
                    if (file.source !== 'web_ingest' && !web) return null;
                    return (
                      <span
                        title={web?.originUrl ?? undefined}
                        className='border-border inline-block shrink-0 rounded-md border px-2 py-0.5 text-xs'
                      >
                        {domain ?? t('knowledge.webSourceBadge')}
                      </span>
                    );
                  })()}
                </div>
              </TableCell>
              <TableCell>
                <UseAsBadge usageMode={file.usageMode} />
              </TableCell>
              <TableCell>
                <StatusCell file={file} onOpenVolume={actions.onViewInVolume} />
              </TableCell>
              <TableCell className='text-muted-foreground hidden tabular-nums md:table-cell'>
                {formatBytes(file.sizeBytes)}
              </TableCell>
              <TableCell className='hidden md:table-cell'>{t('knowledge.you')}</TableCell>
              <TableCell
                className='text-muted-foreground hidden tabular-nums md:table-cell'
                title={formatAbsoluteTime(file.updatedAt)}
              >
                {formatRelativeTime(file.updatedAt, t('knowledge.justNow'))}
              </TableCell>
              <TableCell className='relative' onClick={(event) => event.stopPropagation()}>
                <RowMenu file={file} actions={actions} />
                {file.status === 'processing' && file.stage && file.stage !== 'pending' && (
                  // Indeterminate progress: the parse stage reports no
                  // percent, so a sliding segment (not a full-width bar)
                  // signals "working" without faking completion.
                  <span
                    aria-hidden
                    className='absolute inset-x-0 bottom-0 block h-0.5 overflow-hidden'
                  >
                    <span className='bg-primary-strong animate-indeterminate-slide absolute inset-y-0 left-0 block w-1/3 rounded-full' />
                  </span>
                )}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

export type { KnowledgeStatus };
