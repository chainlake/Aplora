'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { useRouter } from '@/spa/router';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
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
import { ErrorState } from '@/components/ui/error-state';
import { createNotebook } from '@/features/notebooks/api/service';
import type { Notebook } from '@/features/notebooks/api/types';
import { NotebookRenameDialog } from '@/features/notebooks/components/notebook-rename-dialog';
import { notebooksQueryOptions, useCreateNotebook, useDeleteNotebook } from '../api/queries';

/**
 * Notebooks — the standalone exploration workspace (MotherDuck-style list:
 * Title / Updated / Created + row actions). Every notebook is also a
 * potential pipeline: Data Prep lists the same documents with pipeline
 * status columns instead. Opening a row lands in the cell workspace.
 */

function formatDate(value: string, locale: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(locale);
}

export function NotebooksListing() {
  const { t, i18n } = useTranslation();
  const routes = useWorkspaceRoutes();
  const router = useRouter();
  const [searchParams, setSearchParams] = useSearchParams();
  const search = searchParams.get('q') ?? '';
  const query = useQuery(notebooksQueryOptions());

  const notebooks = React.useMemo(() => query.data ?? [], [query.data]);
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

  async function handleNewNotebook() {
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
        sources: notebook.sources
      });
      toast.success(t('notebooks.duplicated'));
      router.push(routes?.notebook(copy.id) ?? '');
    } catch (duplicateError) {
      toast.error(
        duplicateError instanceof Error ? duplicateError.message : t('notebooks.duplicateFailed')
      );
    }
  }

  if (query.isLoading) {
    return <div className='bg-muted h-96 animate-pulse rounded-xl' />;
  }

  if (query.error instanceof Error) {
    return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  }

  if (notebooks.length === 0) {
    return (
      <div className='border-border/70 bg-card flex min-h-72 flex-col items-center justify-center rounded-2xl border border-dashed p-8 text-center'>
        <h2 className='text-base font-semibold'>{t('notebooks.noNotebooks')}</h2>
        <p className='text-muted-foreground mt-1 max-w-md text-sm'>
          {t('notebooks.noNotebooksHint')}
        </p>
        <Button size='sm' className='mt-4' onClick={() => void handleNewNotebook()}>
          <Icons.add className='size-3.5' />
          {t('notebooks.newNotebook')}
        </Button>
      </div>
    );
  }

  return (
    <div className='flex min-w-0 flex-1 flex-col gap-4'>
      <div className='flex items-center justify-end gap-2'>
        <span className='text-muted-foreground mr-auto text-xs'>
          {t('notebooks.countOf', { count: notebooks.length, filtered: filtered.length })}
        </span>
        <Input
          value={search}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('notebooks.listingSearch')}
          aria-label={t('notebooks.listingSearch')}
          className='h-8 max-w-xs'
        />
        <Button
          size='sm'
          onClick={() => void handleNewNotebook()}
          aria-busy={createNotebookMutation.isPending}
        >
          <Icons.add className='size-3.5' />
          {t('notebooks.newNotebook')}
        </Button>
      </div>

      {filtered.length === 0 ? (
        <div className='border-border/70 bg-card flex min-h-72 flex-col items-center justify-center rounded-2xl border border-dashed p-8 text-center'>
          <h2 className='text-base font-semibold'>{t('notebooks.noSearchResults')}</h2>
          <p className='text-muted-foreground mt-1 max-w-sm text-sm'>
            {t('notebooks.noSearchResultsHint')}
          </p>
        </div>
      ) : (
        <div className='bg-card overflow-x-auto rounded-md border border-border/60'>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('notebooks.colTitle')}</TableHead>
                <TableHead>{t('notebooks.colUpdated')}</TableHead>
                <TableHead>{t('notebooks.colCreated')}</TableHead>
                <TableHead className='w-10' aria-label={t('dataPrep.colActions')} />
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((notebook) => (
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
                  </TableCell>
                  <TableCell className='text-muted-foreground text-xs'>
                    {formatDate(notebook.updatedAt, i18n.language)}
                  </TableCell>
                  <TableCell className='text-muted-foreground text-xs'>
                    {formatDate(notebook.createdAt, i18n.language)}
                  </TableCell>
                  <NotebookRowActions
                    notebook={notebook}
                    onOpen={() => router.push(routes?.notebook(notebook.id) ?? '')}
                    onRun={() => router.push(`${routes?.notebook(notebook.id) ?? ''}?run=1`)}
                    onDuplicate={() => void handleDuplicate(notebook)}
                  />
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

function NotebookRowActions({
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
          {t('notebooks.openNotebook')}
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
              {t('notebooks.runNotebook')}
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
