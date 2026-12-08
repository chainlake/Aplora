'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { useRouter } from '@/spa/router';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { Icons } from '@/components/icons';
import { buttonVariants } from '@/components/ui/button';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { cn } from '@/lib/utils';
import { datasetsQueryOptions } from '@/features/data-prep/api/queries';
import type { DatasetSummary } from '@/features/data-prep/api/types';
import { ErrorState } from '@/components/ui/error-state';
import {
  notebooksQueryOptions,
  useCreateNotebook,
  useDeleteNotebook
} from '@/features/notebooks/api/queries';
import { createNotebook } from '@/features/notebooks/api/service';
import type { Notebook } from '@/features/notebooks/api/types';
import type { DataPrepSourceRef } from '@/features/data-prep/api/types';
import { NotebookRenameDialog } from '@/features/notebooks/components/notebook-rename-dialog';

/**
 * Data Prep — the Pipeline management center. Pipelines are the persisted
 * notebook documents; their logic lives in the standalone Notebook
 * workspace (opened by stable URL), never embedded here.
 *
 * Status is derived from the linked output dataset: Draft (never published)
 * or Published (a dataset version exists — its status/time double as the
 * last materialization result). Per-run execution history is a deferred
 * Gateway capability (see the change report).
 */

function formatDate(value: string, locale: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(locale);
}

export function DataPrepListing() {
  const { t, i18n } = useTranslation();
  const routes = useWorkspaceRoutes();
  const router = useRouter();
  const [searchParams, setSearchParams] = useSearchParams();
  const search = searchParams.get('q') ?? '';
  const query = useQuery(notebooksQueryOptions());
  const datasetsQuery = useQuery(datasetsQueryOptions());

  const notebooks = React.useMemo(() => query.data ?? [], [query.data]);
  const datasets = React.useMemo(() => datasetsQuery.data ?? [], [datasetsQuery.data]);
  const datasetsById = React.useMemo(
    () => new Map(datasets.map((dataset: DatasetSummary) => [dataset.id, dataset])),
    [datasets]
  );
  const isLoading = query.isLoading;
  const error = query.error instanceof Error ? query.error : null;

  const normalizedSearch = search.trim().toLowerCase();
  const filtered = React.useMemo(
    () =>
      notebooks.filter(
        (notebook) =>
          !normalizedSearch ||
          notebook.title.toLowerCase().includes(normalizedSearch) ||
          (notebook.description ?? '').toLowerCase().includes(normalizedSearch)
      ),
    [notebooks, normalizedSearch]
  );

  const setQuery = React.useCallback(
    (value: string) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value.trim()) next.set('q', value.trim());
          else next.delete('q');
          return next;
        },
        { replace: true }
      );
    },
    [setSearchParams]
  );

  const createNotebookMutation = useCreateNotebook();

  async function handleNewPipeline() {
    try {
      const notebook = await createNotebookMutation.mutateAsync({});
      router.push(routes?.notebook(notebook.id) ?? '');
    } catch (createError) {
      toast.error(createError instanceof Error ? createError.message : t('notebooks.createFailed'));
    }
  }

  async function handleDuplicate(notebook: Notebook) {
    try {
      const copy = await createNotebook({
        title: t('notebooks.duplicateTitle', { title: notebook.title }),
        description: notebook.description ?? undefined,
        cells: notebook.cells.map((cell) => ({ ...cell, id: crypto.randomUUID() })),
        sources: notebook.sources as DataPrepSourceRef[]
      });
      toast.success(t('notebooks.duplicated'));
      router.push(routes?.notebook(copy.id) ?? '');
    } catch (duplicateError) {
      toast.error(
        duplicateError instanceof Error ? duplicateError.message : t('notebooks.duplicateFailed')
      );
    }
  }

  return (
    <div className='flex min-w-0 flex-1 flex-col gap-4'>
      <div className='flex items-center justify-end gap-2'>
        <Input
          value={search}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('dataPrep.searchPlaceholder')}
          aria-label={t('dataPrep.searchPlaceholder')}
          className='h-8 max-w-xs'
        />
        <Button
          size='sm'
          onClick={() => void handleNewPipeline()}
          aria-busy={createNotebookMutation.isPending}
        >
          <Icons.add className='size-3.5' />
          {t('dataPrep.newPipeline')}
        </Button>
      </div>

      {isLoading && <div className='bg-muted h-96 animate-pulse rounded-xl' />}

      {error && <ErrorState error={error} onRetry={() => void query.refetch()} />}

      {!isLoading && !error && notebooks.length === 0 && (
        <div className='border-border/70 bg-card flex min-h-72 flex-col items-center justify-center rounded-2xl border border-dashed p-8 text-center'>
          <h2 className='text-base font-semibold'>{t('dataPrep.noPipelines')}</h2>
          <p className='text-muted-foreground mt-1 max-w-md text-sm'>
            {t('dataPrep.noPipelinesHint')}
          </p>
          <Button size='sm' className='mt-4' onClick={() => void handleNewPipeline()}>
            <Icons.add className='size-3.5' />
            {t('dataPrep.newPipeline')}
          </Button>
        </div>
      )}

      {!isLoading && !error && notebooks.length > 0 && filtered.length === 0 && (
        <div className='border-border/70 bg-card flex min-h-72 flex-col items-center justify-center rounded-2xl border border-dashed p-8 text-center'>
          <h2 className='text-base font-semibold'>{t('dataPrep.noSearchResults')}</h2>
          <p className='text-muted-foreground mt-1 max-w-sm text-sm'>
            {t('dataPrep.noSearchResultsHint')}
          </p>
        </div>
      )}

      {!isLoading && !error && filtered.length > 0 && (
        <div className='bg-card overflow-x-auto rounded-md border border-border/60'>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('dataPrep.colPipeline')}</TableHead>
                <TableHead>{t('dataPrep.colStatus')}</TableHead>
                <TableHead>{t('dataPrep.colOutput')}</TableHead>
                <TableHead className='text-right'>{t('dataPrep.colVersion')}</TableHead>
                <TableHead>{t('dataPrep.colLastRun')}</TableHead>
                <TableHead>{t('dataPrep.colUpdated')}</TableHead>
                <TableHead className='w-10' aria-label={t('dataPrep.colActions')} />
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((notebook) => {
                const dataset = notebook.datasetId
                  ? datasetsById.get(notebook.datasetId)
                  : undefined;
                const currentVersion = dataset?.versions.find(
                  (v) => v.id === dataset.currentVersionId
                );
                const published = Boolean(dataset?.currentVersionId);
                return (
                  <TableRow key={notebook.id} className='group'>
                    <TableCell className='max-w-xs'>
                      <button
                        type='button'
                        className='text-left font-medium hover:underline'
                        onClick={() => router.push(routes?.notebook(notebook.id) ?? '')}
                      >
                        {notebook.title}
                      </button>
                      {notebook.description && (
                        <span className='text-muted-foreground block max-w-xs truncate text-xs font-normal'>
                          {notebook.description}
                        </span>
                      )}
                      <span className='text-muted-foreground block text-xs font-normal'>
                        {t('dataPrep.cellCount', { count: notebook.cells.length })} ·{' '}
                        {notebook.sources.length > 0
                          ? t('dataPrep.sourceCount', { count: notebook.sources.length })
                          : t('dataPrep.noSources')}
                      </span>
                    </TableCell>
                    <TableCell>
                      {published ? (
                        <Badge variant='secondary' className='gap-1'>
                          <Icons.circleCheck className='size-3' />
                          {t('dataPrep.statusPublished')}
                        </Badge>
                      ) : (
                        <Badge variant='outline'>{t('dataPrep.statusDraft')}</Badge>
                      )}
                    </TableCell>
                    <TableCell className='max-w-40'>
                      {dataset ? (
                        <button
                          type='button'
                          className='truncate hover:underline'
                          onClick={() => router.push(routes?.catalogDataset(dataset.id) ?? '')}
                        >
                          {dataset.name}
                        </button>
                      ) : (
                        <span className='text-muted-foreground'>—</span>
                      )}
                    </TableCell>
                    <TableCell className='text-right font-mono text-xs tabular-nums'>
                      {currentVersion
                        ? t('dataPrep.versionLabel', { n: currentVersion.versionNumber })
                        : '—'}
                    </TableCell>
                    <TableCell className='text-xs'>
                      {currentVersion ? (
                        <span className='flex flex-col'>
                          <span
                            className={cn(
                              currentVersion.status === 'ready'
                                ? 'text-foreground'
                                : 'text-destructive'
                            )}
                          >
                            {currentVersion.status === 'ready'
                              ? t('dataPrep.lastRunReady')
                              : currentVersion.status}
                          </span>
                          <span className='text-muted-foreground'>
                            {formatDate(currentVersion.createdAt, i18n.language)}
                          </span>
                        </span>
                      ) : (
                        <span className='text-muted-foreground'>—</span>
                      )}
                    </TableCell>
                    <TableCell className='text-muted-foreground text-xs'>
                      {formatDate(notebook.updatedAt, i18n.language)}
                    </TableCell>
                    <PipelineRowActions
                      notebook={notebook}
                      onOpen={() => router.push(routes?.notebook(notebook.id) ?? '')}
                      onRun={() => router.push(`${routes?.notebook(notebook.id) ?? ''}?run=1`)}
                      onDuplicate={() => void handleDuplicate(notebook)}
                    />
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}

      {!isLoading && !error && notebooks.length > 0 && (
        <p className='text-muted-foreground text-xs'>
          {t('dataPrep.countOf', { count: notebooks.length, filtered: filtered.length })}
        </p>
      )}
    </div>
  );
}

function PipelineRowActions({
  notebook,
  onOpen,
  onRun,
  onDuplicate
}: {
  notebook: Notebook;
  onOpen: () => void;
  onRun: () => void;
  onDuplicate: () => void;
}) {
  const { t } = useTranslation();
  const [renameOpen, setRenameOpen] = React.useState(false);
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const deleteNotebook = useDeleteNotebook();

  async function handleDelete() {
    try {
      await deleteNotebook.mutateAsync(notebook.id);
      toast.success(t('notebooks.deleted'));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('notebooks.deleteFailed'));
    }
  }

  return (
    <TableCell className='text-right'>
      <div className='flex items-center justify-end gap-1'>
        <Button size='sm' variant='outline' className='h-7 text-xs' onClick={onOpen}>
          <Icons.code className='size-3.5' />
          {t('dataPrep.openNotebook')}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                size='sm'
                variant='ghost'
                className='h-7 w-7 px-0'
                aria-label={t('dataPrep.colActions')}
              />
            }
          >
            <Icons.ellipsis className='size-4' />
          </DropdownMenuTrigger>
          <DropdownMenuContent align='end'>
            <DropdownMenuItem onClick={onRun}>
              <Icons.play className='size-3.5' />
              {t('dataPrep.runPipeline')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => setRenameOpen(true)}>
              <Icons.edit className='size-3.5' />
              {t('notebooks.rename')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={onDuplicate}>
              <Icons.copy className='size-3.5' />
              {t('notebooks.duplicate')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant='destructive' onClick={() => setDeleteOpen(true)}>
              <Icons.trash className='size-3.5' />
              {t('notebooks.delete')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <NotebookRenameDialog open={renameOpen} onOpenChange={setRenameOpen} notebook={notebook} />
      <ConfirmDeleteDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={t('notebooks.deleteTitle')}
        description={t('notebooks.deleteDescription', { title: notebook.title })}
        confirmLabel={t('common.remove')}
        loading={deleteNotebook.isPending}
        onConfirm={() => void handleDelete()}
      />
    </TableCell>
  );
}
