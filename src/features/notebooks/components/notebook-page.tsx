'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { ErrorState } from '@/components/ui/error-state';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { useAgentPanel } from '@/features/ai-agent/components/agent-panel';
import { datasetsQueryOptions, dataPrepKeys } from '@/features/data-prep/api/queries';
import type { DataPrepSourceRef, DatasetSummary } from '@/features/data-prep/api/types';
import { useRouter } from '@/spa/router';

import {
  notebookKeys,
  notebookQueryOptions,
  useDeleteNotebook,
  useUpdateNotebook
} from '../api/queries';
import type { Notebook, NotebookCell } from '../api/types';
import { createCell, executableCells } from '../lib/notebook-compile';
import { runStateFor, useNotebookRun } from '../lib/use-notebook-run';
import { NotebookPublishDialog } from './notebook-publish-dialog';
import { NotebookSidebar } from './notebook-sidebar';
import {
  MarkdownCellView,
  OutputCellView,
  SqlCellView,
  ValidationCellView
} from './notebook-cells';
import { useNotebookDatabases } from '../lib/use-notebook-databases';

/**
 * Notebook — the standalone workspace where pipeline logic is developed and
 * executed (Databricks-style vertical multi-cell flow). NOT embedded in Data
 * Prep: Data Prep manages pipelines and links here by stable URL
 * (`/w/:workspaceId/notebooks/:notebookId`).
 *
 * Execution goes through the existing DuckDB data-prep dry-run endpoint;
 * publishing goes through the existing dataset endpoints. The document is
 * autosaved to the Gateway (`/api/notebooks/:id`); while the AI Agent panel
 * is open the page re-reads the document so Agent edits made through the
 * Gateway notebook tools show up live.
 */

type SaveStatus = 'saved' | 'saving' | 'unsaved' | 'error';

const AUTOSAVE_DEBOUNCE_MS = 800;

export function NotebookPage({ notebookId }: { notebookId: string }) {
  const { t, i18n } = useTranslation();
  const routes = useWorkspaceRoutes();
  const router = useRouter();
  const workspaceId = routes?.workspaceId ?? '';
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const agentPanel = useAgentPanel();

  const notebookQuery = useQuery({
    ...notebookQueryOptions(notebookId),
    // The Agent edits the saved document via the Gateway notebook tools.
    // While its panel is open, poll so those edits appear here without a
    // manual reload; quiesce otherwise.
    refetchInterval: agentPanel.isOpen ? 5000 : false
  });
  const notebook = notebookQuery.data ?? null;

  // Local working copy — authoritative while dirty; server wins otherwise.
  const [cells, setCells] = React.useState<NotebookCell[]>([]);
  const [title, setTitle] = React.useState('');
  const [sources, setSources] = React.useState<DataPrepSourceRef[]>([]);
  const [saveStatus, setSaveStatus] = React.useState<SaveStatus>('saved');
  const [sidebarOpen, setSidebarOpen] = React.useState(true);
  const [publishOpen, setPublishOpen] = React.useState(false);
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const dirtyRef = React.useRef(false);
  const cellsRef = React.useRef(cells);
  const titleRef = React.useRef(title);
  const sourcesRef = React.useRef(sources);
  const saveTimerRef = React.useRef<number | null>(null);
  cellsRef.current = cells;
  titleRef.current = title;
  sourcesRef.current = sources;

  const updateNotebookMutation = useUpdateNotebook(notebookId);
  const deleteNotebookMutation = useDeleteNotebook();

  // Hydrate the working copy from the server document whenever we are not
  // dirty (first load, Agent edits landing, post-save cache refresh).
  const seenUpdatedAt = React.useRef<string>('');
  React.useEffect(() => {
    if (!notebook) return;
    if (dirtyRef.current) return;
    if (notebook.updatedAt === seenUpdatedAt.current) return;
    seenUpdatedAt.current = notebook.updatedAt;
    setCells(notebook.cells);
    setTitle(notebook.title);
    setSources(notebook.sources);
  }, [notebook]);

  async function flushSave(): Promise<boolean> {
    if (!dirtyRef.current) return true;
    setSaveStatus('saving');
    try {
      const saved = await updateNotebookMutation.mutateAsync({
        title: titleRef.current.trim() || undefined,
        cells: cellsRef.current,
        sources: sourcesRef.current
      });
      dirtyRef.current = false;
      setSaveStatus('saved');
      seenUpdatedAt.current = saved.updatedAt;
      queryClient.setQueryData(notebookKeys.detail(notebookId), saved);
      return true;
    } catch {
      setSaveStatus('error');
      return false;
    }
  }

  function scheduleSave() {
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void flushSave();
    }, AUTOSAVE_DEBOUNCE_MS);
  }

  function touch(next: { cells?: NotebookCell[]; title?: string; sources?: DataPrepSourceRef[] }) {
    dirtyRef.current = true;
    setSaveStatus('unsaved');
    if (next.cells !== undefined) setCells(next.cells);
    if (next.title !== undefined) setTitle(next.title);
    if (next.sources !== undefined) setSources(next.sources);
    scheduleSave();
  }

  // Flush pending edits when the tab is hidden (best-effort; the debounce
  // would otherwise lose up to 800ms of typing on a fast close).
  React.useEffect(() => {
    function onHide() {
      if (document.visibilityState === 'hidden' && dirtyRef.current) void flushSave();
    }
    document.addEventListener('visibilitychange', onHide);
    return () => document.removeEventListener('visibilitychange', onHide);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const runner = useNotebookRun(
    sources,
    React.useMemo(() => JSON.stringify(sources), [sources])
  );

  // Auto-run deep link (`?run=1`) — Data Prep list "Run" opens the notebook
  // with all executable cells running top-down.
  const autoRunRef = React.useRef(false);
  React.useEffect(() => {
    if (!notebook || autoRunRef.current) return;
    if (searchParams.get('run') !== '1') return;
    autoRunRef.current = true;
    void runner.runAll(cellsRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notebook, searchParams]);

  const { databases, connections, isLoading: databasesLoading } = useNotebookDatabases(workspaceId);

  const linkedDatasetId = notebook?.datasetId ?? null;
  const datasetsQuery = useQuery({
    ...datasetsQueryOptions(),
    enabled: linkedDatasetId !== null
  });
  const linkedDataset: DatasetSummary | undefined = (datasetsQuery.data ?? []).find(
    (dataset) => dataset.id === linkedDatasetId
  );

  function updateCellContent(id: string, content: string) {
    touch({
      cells: cellsRef.current.map((cell) => (cell.id === id ? { ...cell, content } : cell))
    });
    runner.resetCell(id);
  }

  function addCell(kind: NotebookCell['kind'], position?: number) {
    const cell = createCell(kind);
    const index = position ?? cellsRef.current.length;
    const next = [...cellsRef.current];
    next.splice(index, 0, cell);
    touch({ cells: next });
  }

  function deleteCell(id: string) {
    if (cellsRef.current.length <= 1) return;
    touch({ cells: cellsRef.current.filter((cell) => cell.id !== id) });
    runner.resetCell(id);
  }

  function duplicateCell(id: string) {
    const index = cellsRef.current.findIndex((cell) => cell.id === id);
    if (index < 0) return;
    const copy = { ...cellsRef.current[index], id: crypto.randomUUID() };
    const next = [...cellsRef.current];
    next.splice(index + 1, 0, copy);
    touch({ cells: next });
  }

  function moveCell(id: string, direction: -1 | 1) {
    const index = cellsRef.current.findIndex((cell) => cell.id === id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= cellsRef.current.length) return;
    const next = [...cellsRef.current];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    touch({ cells: next });
  }

  function updateCellConnection(id: string, connectionId: string | null) {
    touch({
      cells: cellsRef.current.map((cell) => {
        if (cell.id !== id) return cell;
        if (connectionId) return { ...cell, connectionId };
        const next = { ...cell };
        delete next.connectionId;
        return next;
      })
    });
    runner.resetCell(id);
  }

  async function handleRunAll() {
    await flushSave();
    void runner.runAll(cellsRef.current);
  }

  async function handlePublish() {
    if (!(await flushSave())) {
      toast.error(t('notebooks.saveFailedBeforePublish'));
      return;
    }
    setPublishOpen(true);
  }

  async function duplicateNotebook() {
    if (!notebook) return;
    try {
      const copy = await import('../api/service').then((module) =>
        module.createNotebook({
          title: t('notebooks.duplicateTitle', { title: notebook.title }),
          description: notebook.description ?? undefined,
          cells: notebook.cells.map((cell) => ({ ...cell, id: crypto.randomUUID() })),
          sources: notebook.sources
        })
      );
      toast.success(t('notebooks.duplicated'));
      router.push(`${routes?.notebook(copy.id) ?? ''}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('notebooks.duplicateFailed'));
    }
  }

  async function handleDelete() {
    if (!notebook) return;
    try {
      await deleteNotebookMutation.mutateAsync(notebook.id);
      toast.success(t('notebooks.deleted'));
      router.push(routes?.dataPrep ?? '/data-prep');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('notebooks.deleteFailed'));
    }
  }

  if (notebookQuery.isLoading) {
    return (
      <div className='flex h-full min-h-0 flex-col'>
        <div className='border-border/60 flex items-center gap-3 border-b px-4 py-2.5'>
          <Skeleton className='h-7 w-64' />
          <span className='flex-1' />
          <Skeleton className='h-8 w-40' />
        </div>
        <div className='mx-auto w-full max-w-4xl space-y-3 p-4'>
          <Skeleton className='h-24 w-full' />
          <Skeleton className='h-40 w-full' />
          <Skeleton className='h-16 w-full' />
        </div>
      </div>
    );
  }

  if (notebookQuery.error instanceof Error || !notebook) {
    return (
      <div className='flex h-full min-h-0 items-center justify-center p-6'>
        <ErrorState
          error={
            notebookQuery.error instanceof Error
              ? notebookQuery.error
              : new Error(t('notebooks.notFound'))
          }
          onRetry={() => void notebookQuery.refetch()}
        />
      </div>
    );
  }

  const saveLabel = {
    saved: t('notebooks.saveStatus.saved'),
    saving: t('notebooks.saveStatus.saving'),
    unsaved: t('notebooks.saveStatus.unsaved'),
    error: t('notebooks.saveStatus.error')
  }[saveStatus];

  return (
    <div className='flex h-full min-h-0 min-w-0 flex-col'>
      {/* Top toolbar: breadcrumb, editable title, save status, run controls,
          add-cell, publish, more actions. */}
      <div className='border-border/60 flex flex-wrap items-center gap-2 border-b px-4 py-2.5'>
        <nav
          aria-label={t('common.breadcrumbAria')}
          className='text-muted-foreground hidden items-center gap-1.5 text-xs sm:flex'
        >
          <button
            type='button'
            className='hover:text-foreground'
            onClick={() => router.push(routes?.dataPrep ?? '/data-prep')}
          >
            {t('nav.dataPrep')}
          </button>
          <Icons.chevronRight className='size-3' />
          <span className='text-foreground font-medium'>{t('breadcrumb.notebook')}</span>
        </nav>
        <Input
          value={title}
          onChange={(event) => touch({ title: event.target.value })}
          aria-label={t('notebooks.titleLabel')}
          className='h-8 max-w-xs border-transparent bg-transparent font-medium shadow-none hover:border-input focus-visible:bg-transparent'
          maxLength={160}
        />
        <span
          className={cn(
            'text-xs',
            saveStatus === 'error' ? 'text-destructive' : 'text-muted-foreground'
          )}
          aria-live='polite'
        >
          {saveStatus === 'saving' && <Spinner className='mr-1 inline size-3 align-[-2px]' />}
          {saveLabel}
        </span>
        <span className='flex-1' />
        <Button
          size='sm'
          variant='outline'
          disabled={runner.isRunning}
          onClick={() => void handleRunAll()}
          aria-busy={runner.isRunning}
        >
          <Icons.play className='size-3.5' />
          {t('notebooks.runAll')}
        </Button>
        {runner.isRunning && (
          <Button size='sm' variant='outline' onClick={runner.stop}>
            <Icons.stop className='size-3.5' />
            {t('notebooks.stop')}
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button size='sm' variant='outline' disabled={runner.isRunning}>
                <Icons.add className='size-3.5' />
                {t('notebooks.addCell')}
              </Button>
            }
          >
            {t('notebooks.addCell')}
          </DropdownMenuTrigger>
          <DropdownMenuContent align='end'>
            <DropdownMenuItem onClick={() => addCell('sql')}>
              <Icons.code className='size-3.5' />
              {t('notebooks.addSqlCell')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => addCell('markdown')}>
              <Icons.post className='size-3.5' />
              {t('notebooks.addMarkdownCell')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => addCell('validation')}>
              <Icons.shieldCheck className='size-3.5' />
              {t('notebooks.addValidationCell')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => addCell('output')}>
              <Icons.database className='size-3.5' />
              {t('notebooks.addOutputCell')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button size='sm' onClick={() => void handlePublish()}>
          <Icons.upload className='size-3.5' />
          {t('notebooks.publish.action')}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button size='sm' variant='ghost' aria-label={t('notebooks.moreActions')} />}
          >
            <Icons.ellipsis className='size-4' />
          </DropdownMenuTrigger>
          <DropdownMenuContent align='end'>
            {linkedDataset && (
              <DropdownMenuItem
                onClick={() => router.push(routes?.catalogDataset(linkedDataset.id) ?? '')}
              >
                <Icons.database className='size-3.5' />
                {t('notebooks.viewOutputDataset')}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onClick={() => setSidebarOpen((v) => !v)}>
              <Icons.panelRight className='size-3.5' />
              {sidebarOpen ? t('notebooks.hideSidebar') : t('notebooks.showSidebar')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => void duplicateNotebook()}>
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

      <div className='flex min-h-0 min-w-0 flex-1'>
        {/* Main editor: vertically stacked cells, results inline below each
            cell, add-cell controls between cells. */}
        <div className='min-w-0 flex-1 overflow-y-auto'>
          <div className='mx-auto flex w-full max-w-4xl flex-col gap-1 p-4'>
            {cells.length === 0 && (
              <div className='border-border/70 flex min-h-40 flex-col items-center justify-center rounded-xl border border-dashed p-6 text-center'>
                <p className='text-sm font-medium'>{t('notebooks.emptyTitle')}</p>
                <p className='text-muted-foreground mt-1 text-xs'>{t('notebooks.emptyHint')}</p>
                <div className='mt-3 flex gap-2'>
                  <Button size='sm' variant='outline' onClick={() => addCell('sql')}>
                    <Icons.code className='size-3.5' />
                    {t('notebooks.addSqlCell')}
                  </Button>
                  <Button size='sm' variant='outline' onClick={() => addCell('markdown')}>
                    <Icons.post className='size-3.5' />
                    {t('notebooks.addMarkdownCell')}
                  </Button>
                </div>
              </div>
            )}
            {cells.map((cell, index) => (
              <React.Fragment key={cell.id}>
                {cell.kind === 'sql' ? (
                  <SqlCellView
                    cell={cell}
                    index={index}
                    run={runStateFor(runner.runs, cell.id)}
                    isRunning={runner.isRunning}
                    databases={databases}
                    workspaceId={workspaceId}
                    databasesLoading={databasesLoading}
                    connections={connections}
                    connectionId={cell.connectionId ?? null}
                    onConnectionChange={(next) => updateCellConnection(cell.id, next)}
                    onChange={(content) => updateCellContent(cell.id, content)}
                    onRun={() => void runner.runCell(cell)}
                    onAskAgent={(sql, action) =>
                      agentPanel.open({
                        presetPrompt: t('notebooks.agent.sqlAction', {
                          action,
                          sql,
                          notebookId: notebook.id
                        })
                      })
                    }
                    onDelete={() => deleteCell(cell.id)}
                    onDuplicate={() => duplicateCell(cell.id)}
                    onMove={(direction) => moveCell(cell.id, direction)}
                    canDelete={cells.length > 1}
                  />
                ) : cell.kind === 'validation' ? (
                  <ValidationCellView
                    cell={cell}
                    index={index}
                    run={runStateFor(runner.runs, cell.id)}
                    isRunning={runner.isRunning}
                    databases={databases}
                    workspaceId={workspaceId}
                    connections={connections}
                    connectionId={cell.connectionId ?? null}
                    onConnectionChange={(next) => updateCellConnection(cell.id, next)}
                    onChange={(content) => updateCellContent(cell.id, content)}
                    onRun={() => void runner.runCell(cell)}
                    onDelete={() => deleteCell(cell.id)}
                    canDelete={cells.length > 1}
                  />
                ) : cell.kind === 'output' ? (
                  <OutputCellView
                    cell={cell}
                    index={index}
                    onChange={(content) => updateCellContent(cell.id, content)}
                    onDelete={() => deleteCell(cell.id)}
                    canDelete={cells.length > 1}
                  />
                ) : (
                  <MarkdownCellView
                    cell={cell}
                    index={index}
                    onChange={(content) => updateCellContent(cell.id, content)}
                    onDelete={() => deleteCell(cell.id)}
                    canDelete={cells.length > 1}
                  />
                )}
                <button
                  type='button'
                  className='text-muted-foreground/0 hover:text-muted-foreground mx-auto flex h-4 items-center gap-1 text-xs transition-colors'
                  onClick={() => addCell('sql', index + 1)}
                  aria-label={t('notebooks.addCellBelow', { index: index + 1 })}
                >
                  <Icons.add className='size-3' />
                  {t('notebooks.addCellBelowShort')}
                </button>
              </React.Fragment>
            ))}
            {cells.length > 0 && (
              <p className='text-muted-foreground mt-4 text-xs'>
                {t('notebooks.executableCount', { count: executableCells(cells).length })}
              </p>
            )}
          </div>
        </div>

        {/* Contextual sidebar — narrow; data explorer + agent quick actions. */}
        {sidebarOpen && (
          <aside className='border-border/60 hidden w-80 shrink-0 border-l md:block'>
            <NotebookSidebar
              notebook={notebook}
              workspaceId={workspaceId}
              sources={sources}
              onSourcesChange={(next) => touch({ sources: next })}
              onError={(message) => toast.error(message)}
              className='h-full'
            />
          </aside>
        )}
      </div>

      {linkedDataset && (
        <div className='border-border/60 flex items-center gap-2 border-t px-4 py-1.5 text-xs'>
          <Badge variant='outline' className='gap-1'>
            <Icons.database className='size-3' />
            {t('notebooks.outputBadge')}
          </Badge>
          <span className='truncate'>{linkedDataset.name}</span>
          {linkedDataset.versions[0] && (
            <span className='text-muted-foreground'>
              {t('dataPrep.versionLabel', { n: linkedDataset.versions[0].versionNumber })} ·{' '}
              {linkedDataset.versions[0].rowCount.toLocaleString(i18n.language)}{' '}
              {t('dataPrep.rowsUnit')}
            </span>
          )}
        </div>
      )}

      <NotebookPublishDialog
        open={publishOpen}
        onOpenChange={setPublishOpen}
        cells={cells}
        sources={sources}
        sourceDatasetId={linkedDatasetId}
        notebookId={notebook.id}
        onPublished={(result) => {
          void flushSave().then(() => {
            void queryClient.invalidateQueries({ queryKey: dataPrepKeys.all });
          });
          void updateNotebookMutation.mutateAsync({ datasetId: result.datasetId }).catch(() => {
            toast.error(t('notebooks.publish.linkFailed'));
          });
        }}
      />

      <ConfirmDeleteDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={t('notebooks.deleteTitle')}
        description={t('notebooks.deleteDescription', { title: notebook.title })}
        confirmLabel={t('common.remove')}
        loading={deleteNotebookMutation.isPending}
        onConfirm={() => void handleDelete()}
      />
    </div>
  );
}
