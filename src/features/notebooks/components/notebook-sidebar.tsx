'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ScrollArea } from '@/components/ui/scroll-area';
import { ErrorState } from '@/components/ui/error-state';
import { cn } from '@/lib/utils';

import { datasetsQueryOptions } from '@/features/data-prep/api/queries';
import type { DataPrepSourceRef, DatasetSummary } from '@/features/data-prep/api/types';
import { knowledgeListQueryOptions } from '@/features/knowledge/api/queries';
import type { KnowledgeFile } from '@/features/knowledge/api/types';
import { useAgentPanel } from '@/features/ai-agent/components/agent-panel';

import type { Notebook } from '../api/types';

/**
 * Notebook contextual sidebar — narrow (does not eat horizontal space) and
 * split into two tabs:
 *
 *  - Data: the pipeline's source references (uploads from the Volume and
 *    published dataset versions) plus a compact data explorer to add more.
 *  - Agent: quick actions that open the global AI Agent with a prompt bound
 *    to this notebook document. The Agent edits the saved document through
 *    the Gateway notebook tools; this page re-reads the document while the
 *    panel is open.
 */

/** Unique, SQL-safe alias for a new source ref. */
function nextAlias(existing: DataPrepSourceRef[], prefix: string): string {
  const used = new Set(existing.map((ref) => ref.id));
  let index = existing.length + 1;
  while (used.has(`${prefix}_${index}`)) index += 1;
  return `${prefix}_${index}`;
}

function sheetRefId(uploadAlias: string, sheetName: string, sheetIndex: number): string {
  return `${uploadAlias}_sheet_${sheetIndex + 1}`;
}

function isFileSource(sources: DataPrepSourceRef[], fileId: string): boolean {
  return sources.some((ref) => ref.kind === 'upload' && ref.fileId === fileId);
}

function fileSourceAlias(sources: DataPrepSourceRef[], fileId: string): string | null {
  const ref = sources.find(
    (candidate) => candidate.kind === 'upload' && candidate.fileId === fileId
  );
  return ref ? ref.id : null;
}

export function NotebookSidebar({
  notebook,
  workspaceId,
  sources,
  onSourcesChange,
  onError,
  className
}: {
  notebook: Notebook;
  workspaceId: string;
  sources: DataPrepSourceRef[];
  onSourcesChange: (sources: DataPrepSourceRef[]) => void;
  onError: (message: string) => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const agentPanel = useAgentPanel();
  const [search, setSearch] = React.useState('');

  const uploadsQuery = useQuery(knowledgeListQueryOptions({ kind: 'table', limit: 100 }));
  const datasetsQuery = useQuery(datasetsQueryOptions());
  const uploads = uploadsQuery.data?.files ?? [];
  const datasets = datasetsQuery.data ?? [];

  const normalized = search.trim().toLowerCase();
  const filteredUploads = React.useMemo(
    () => uploads.filter((file) => !normalized || file.name.toLowerCase().includes(normalized)),
    [uploads, normalized]
  );
  const filteredDatasets = React.useMemo(
    () =>
      datasets.filter((dataset) => !normalized || dataset.name.toLowerCase().includes(normalized)),
    [datasets, normalized]
  );

  function addUploadFile(file: KnowledgeFile) {
    if (isFileSource(sources, file.fileId)) return;
    const alias = nextAlias(sources, 'upload');
    const additions: DataPrepSourceRef[] =
      file.sheets.length > 0
        ? file.sheets.map((sheet, sheetIndex) => ({
            id: sheetRefId(alias, sheet.name, sheetIndex),
            kind: 'upload' as const,
            fileId: file.fileId,
            sheet: sheet.name
          }))
        : [{ id: alias, kind: 'upload' as const, fileId: file.fileId }];
    onSourcesChange([...sources, ...additions]);
  }

  function addUploadSheet(file: KnowledgeFile, sheetIndex: number) {
    const alias = fileSourceAlias(sources, file.fileId) ?? nextAlias(sources, 'upload');
    const ref: DataPrepSourceRef = {
      id: sheetRefId(alias, file.sheets[sheetIndex].name, sheetIndex),
      kind: 'upload',
      fileId: file.fileId,
      sheet: file.sheets[sheetIndex].name
    };
    if (sources.some((candidate) => candidate.id === ref.id)) return;
    onSourcesChange([...sources, ref]);
  }

  function removeFileSources(fileId: string) {
    onSourcesChange(sources.filter((ref) => !(ref.kind === 'upload' && ref.fileId === fileId)));
  }

  function addDatasetSource(dataset: DatasetSummary) {
    if (!dataset.currentVersionId) {
      onError(t('notebooks.sources.datasetNotReady'));
      return;
    }
    if (sources.some((ref) => ref.kind === 'dataset_version' && ref.datasetId === dataset.id))
      return;
    const alias = nextAlias(
      sources.filter((ref) => ref.kind === 'dataset_version'),
      'dataset'
    );
    onSourcesChange([
      ...sources,
      {
        id: `${alias}_current`,
        kind: 'dataset_version',
        datasetId: dataset.id,
        versionId: dataset.currentVersionId
      }
    ]);
  }

  function removeSource(id: string) {
    onSourcesChange(sources.filter((ref) => ref.id !== id));
  }

  const agentPromptBase = t('notebooks.agent.contextIntro', {
    title: notebook.title,
    count: notebook.cells.length
  });

  return (
    <Tabs defaultValue='data' className={cn('flex h-full min-h-0 flex-col', className)}>
      <TabsList className='mx-3 mt-2 grid grid-cols-2'>
        <TabsTrigger value='data'>{t('notebooks.sidebar.dataTab')}</TabsTrigger>
        <TabsTrigger value='agent'>{t('notebooks.sidebar.agentTab')}</TabsTrigger>
      </TabsList>
      <TabsContent value='data' className='mt-0 min-h-0 flex-1'>
        <ScrollArea className='h-full'>
          <div className='flex flex-col gap-4 p-3'>
            <div className='space-y-1.5'>
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t('notebooks.sidebar.searchPlaceholder')}
                aria-label={t('notebooks.sidebar.searchPlaceholder')}
                className='h-8'
              />
            </div>

            <section className='space-y-1.5'>
              <h3 className='text-muted-foreground text-xs font-medium'>
                {t('notebooks.sources.heading', { count: sources.length })}
              </h3>
              {sources.length === 0 && (
                <p className='text-muted-foreground text-xs'>{t('notebooks.sources.empty')}</p>
              )}
              <div className='flex flex-wrap gap-1.5'>
                {sources.map((ref) => (
                  <Badge
                    key={ref.id}
                    variant='secondary'
                    className='max-w-full gap-1 font-mono text-xs'
                  >
                    <span className='truncate'>{ref.id}</span>
                    <button
                      type='button'
                      className='hover:text-foreground text-muted-foreground shrink-0'
                      onClick={() => removeSource(ref.id)}
                      aria-label={t('notebooks.sources.remove', { id: ref.id })}
                    >
                      <Icons.close className='size-3' />
                    </button>
                  </Badge>
                ))}
              </div>
            </section>

            <section className='space-y-1'>
              <h3 className='text-muted-foreground text-xs font-medium'>
                {t('notebooks.sidebar.volumeFiles')}
              </h3>
              {uploadsQuery.isLoading && (
                <p className='text-muted-foreground text-xs'>{t('common.loading')}</p>
              )}
              {uploadsQuery.error instanceof Error && (
                <ErrorState
                  compact
                  error={uploadsQuery.error}
                  onRetry={() => void uploadsQuery.refetch()}
                />
              )}
              {!uploadsQuery.isLoading && filteredUploads.length === 0 && (
                <p className='text-muted-foreground text-xs'>{t('notebooks.sidebar.noFiles')}</p>
              )}
              <ul className='space-y-1'>
                {filteredUploads.slice(0, 30).map((file) => {
                  const added = isFileSource(sources, file.fileId);
                  return (
                    <li
                      key={file.fileId}
                      className='group flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs hover:bg-muted/40'
                    >
                      <Icons.table className='text-muted-foreground size-3.5 shrink-0' />
                      <span className='min-w-0 flex-1 truncate' title={file.name}>
                        {file.name}
                      </span>
                      {added ? (
                        <Button
                          size='sm'
                          variant='ghost'
                          className='h-6 px-1.5 text-xs'
                          onClick={() => removeFileSources(file.fileId)}
                        >
                          {t('notebooks.sources.removeAction')}
                        </Button>
                      ) : (
                        <Button
                          size='sm'
                          variant='ghost'
                          className='h-6 px-1.5 text-xs opacity-0 group-hover:opacity-100'
                          onClick={() => addUploadFile(file)}
                        >
                          {t('notebooks.sources.add')}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>

            <section className='space-y-1'>
              <h3 className='text-muted-foreground text-xs font-medium'>
                {t('notebooks.sidebar.datasets')}
              </h3>
              {datasetsQuery.isLoading && (
                <p className='text-muted-foreground text-xs'>{t('common.loading')}</p>
              )}
              {datasetsQuery.error instanceof Error && (
                <ErrorState
                  compact
                  error={datasetsQuery.error}
                  onRetry={() => void datasetsQuery.refetch()}
                />
              )}
              {!datasetsQuery.isLoading && filteredDatasets.length === 0 && (
                <p className='text-muted-foreground text-xs'>{t('notebooks.sidebar.noDatasets')}</p>
              )}
              <ul className='space-y-1'>
                {filteredDatasets.slice(0, 30).map((dataset) => {
                  const added = sources.some(
                    (ref) => ref.kind === 'dataset_version' && ref.datasetId === dataset.id
                  );
                  return (
                    <li
                      key={dataset.id}
                      className='group flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs hover:bg-muted/40'
                    >
                      <Icons.database className='text-muted-foreground size-3.5 shrink-0' />
                      <span className='min-w-0 flex-1 truncate' title={dataset.name}>
                        {dataset.name}
                      </span>
                      {added ? (
                        <Button
                          size='sm'
                          variant='ghost'
                          className='h-6 px-1.5 text-xs'
                          onClick={() =>
                            onSourcesChange(
                              sources.filter(
                                (ref) =>
                                  !(ref.kind === 'dataset_version' && ref.datasetId === dataset.id)
                              )
                            )
                          }
                        >
                          {t('notebooks.sources.removeAction')}
                        </Button>
                      ) : (
                        <Button
                          size='sm'
                          variant='ghost'
                          className='h-6 px-1.5 text-xs opacity-0 group-hover:opacity-100'
                          onClick={() => addDatasetSource(dataset)}
                        >
                          {t('notebooks.sources.add')}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          </div>
        </ScrollArea>
      </TabsContent>
      <TabsContent value='agent' className='mt-0 min-h-0 flex-1'>
        <ScrollArea className='h-full'>
          <div className='flex flex-col gap-3 p-3'>
            <p className='text-muted-foreground text-xs'>{t('notebooks.agent.hint')}</p>
            <div className='grid gap-1.5'>
              <Button
                variant='outline'
                size='sm'
                className='justify-start'
                onClick={() =>
                  agentPanel.open({
                    presetPrompt: t('notebooks.agent.explain', {
                      intro: agentPromptBase,
                      notebookId: notebook.id
                    })
                  })
                }
              >
                <Icons.info className='size-3.5' />
                {t('notebooks.agent.explainAction')}
              </Button>
              <Button
                variant='outline'
                size='sm'
                className='justify-start'
                onClick={() =>
                  agentPanel.open({
                    presetPrompt: t('notebooks.agent.improve', {
                      intro: agentPromptBase,
                      notebookId: notebook.id
                    })
                  })
                }
              >
                <Icons.wand className='size-3.5' />
                {t('notebooks.agent.improveAction')}
              </Button>
              <Button
                variant='outline'
                size='sm'
                className='justify-start'
                onClick={() =>
                  agentPanel.open({
                    presetPrompt: t('notebooks.agent.quality', {
                      intro: agentPromptBase,
                      notebookId: notebook.id
                    })
                  })
                }
              >
                <Icons.shieldCheck className='size-3.5' />
                {t('notebooks.agent.qualityAction')}
              </Button>
            </div>
            <p className='text-muted-foreground/80 text-xs'>{t('notebooks.agent.editNote')}</p>
          </div>
        </ScrollArea>
      </TabsContent>
    </Tabs>
  );
}
