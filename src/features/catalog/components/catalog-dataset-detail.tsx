'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import { ErrorState } from '@/components/ui/error-state';
import { datasetQueryOptions } from '@/features/data-prep/api/queries';
import { createNotebook } from '@/features/notebooks/api/service';
import { createCell } from '@/features/notebooks/lib/notebook-compile';
import { loadLineage } from '@/features/notebooks/lib/notebook-lineage';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { datasetFqn } from '../lib/catalog-fqn';
import { CatalogFqnLine } from './catalog-fqn-line';
import { useRouter } from '@/spa/router';
import { userFacingError } from '@/lib/user-error';

/**
 * Dataset asset detail in the Catalog. Datasets are the materialized output
 * of Data Prep pipelines; this panel shows the real metadata the Gateway
 * tracks (owner, versions, schema, row counts) plus the server-persisted
 * publish lineage (notebook + cell hashes, with a browser-local fallback
 * for pre-lineage versions). No fabricated fields.
 */
export function CatalogDatasetDetail({
  datasetId,
  embedded
}: {
  datasetId: string;
  embedded?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const routes = useWorkspaceRoutes();
  const router = useRouter();
  const queryClient = useQueryClient();
  const datasetQuery = useQuery(datasetQueryOptions(datasetId));
  const dataset = datasetQuery.data;
  const [creating, setCreating] = React.useState(false);

  const current = dataset?.versions.find((version) => version.id === dataset?.currentVersionId);
  // Server-persisted lineage wins; browser-local lineage (pre-0070
  // publishes, same-browser only) is the fallback. Never throws.
  const serverLineage =
    current && (current.notebookId || (current.cellHashes?.length ?? 0) > 0)
      ? { notebookId: current.notebookId ?? null, cellCount: current.cellHashes?.length ?? 0 }
      : null;
  const localLineage = dataset ? loadLineage(dataset.id) : null;
  const lineage =
    serverLineage ??
    (localLineage ? { notebookId: null, cellCount: localLineage.cellCount } : null);

  async function handleNewPipeline() {
    if (!dataset?.currentVersionId || creating) return;
    setCreating(true);
    try {
      const notebook = await createNotebook({
        title: t('catalog.dataset.pipelineTitle', { name: dataset.name }),
        sources: [
          {
            id: 'dataset_1_current',
            kind: 'dataset_version',
            datasetId: dataset.id,
            versionId: dataset.currentVersionId
          }
        ],
        cells: [
          createCell(
            'markdown',
            `${t('dataPrep.seedNoteHeading')}\n\n${t('dataPrep.seedNoteBody', { count: 1 })}`
          ),
          createCell('sql', '')
        ]
      });
      void queryClient.invalidateQueries({ queryKey: ['notebooks'] });
      router.push(routes?.notebook(notebook.id) ?? '');
    } catch (error) {
      toast.error(userFacingError(error, String(error)));
    } finally {
      setCreating(false);
    }
  }

  if (datasetQuery.isLoading) {
    return (
      <div className='space-y-3'>
        <Skeleton className='h-6 w-48' />
        <Skeleton className='h-40 w-full' />
      </div>
    );
  }
  if (datasetQuery.error instanceof Error) {
    return <ErrorState error={datasetQuery.error} onRetry={() => void datasetQuery.refetch()} />;
  }
  if (!dataset) return null;

  const schema = current?.schema ?? [];
  const builtFromSources = current?.sources ?? [];
  const showBuiltFrom = !!current && (builtFromSources.length > 0 || !!current.transformSql);

  return (
    <div className='space-y-5'>
      <div className='flex flex-wrap items-start justify-between gap-2'>
        <div className='min-w-0'>
          {!embedded && (
            <div className='flex items-center gap-2'>
              <Icons.table className='text-muted-foreground size-4 shrink-0' />
              <h2 className='truncate text-sm font-semibold'>{dataset.name}</h2>
              {dataset.currentVersionId ? (
                <Badge variant='secondary' className='gap-1'>
                  <Icons.circleCheck className='size-3' />
                  {t('dataPrep.statusPublished')}
                </Badge>
              ) : (
                <Badge variant='outline'>{t('dataPrep.statusDraft')}</Badge>
              )}
            </div>
          )}
          {dataset.description && (
            <p className='text-muted-foreground mt-1 max-w-2xl text-xs'>{dataset.description}</p>
          )}
          <CatalogFqnLine fqn={datasetFqn(dataset.name)} className='mt-1' />
        </div>
        <Button
          size='sm'
          variant='outline'
          onClick={() => void handleNewPipeline()}
          disabled={creating || !dataset.currentVersionId}
          aria-busy={creating}
        >
          <Icons.add className='size-3.5' />
          {t('catalog.dataset.newPipeline')}
        </Button>
      </div>

      <dl className='grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-3'>
        <div>
          <dt className='text-muted-foreground'>{t('catalog.fieldOwner')}</dt>
          <dd className='mt-0.5 truncate'>{dataset.createdBy}</dd>
        </div>
        <div>
          <dt className='text-muted-foreground'>{t('catalog.fieldCreated')}</dt>
          <dd className='mt-0.5'>{new Date(dataset.createdAt).toLocaleString(i18n.language)}</dd>
        </div>
        <div>
          <dt className='text-muted-foreground'>{t('catalog.fieldUpdated')}</dt>
          <dd className='mt-0.5'>{new Date(dataset.updatedAt).toLocaleString(i18n.language)}</dd>
        </div>
        {current && (
          <>
            <div>
              <dt className='text-muted-foreground'>{t('catalog.fieldRows')}</dt>
              <dd className='mt-0.5 tabular-nums'>
                {current.rowCount.toLocaleString(i18n.language)}
              </dd>
            </div>
            {typeof current.sizeBytes === 'number' && (
              <div>
                <dt className='text-muted-foreground'>{t('catalog.fieldSize')}</dt>
                <dd className='mt-0.5 tabular-nums'>
                  {(current.sizeBytes / 1024 / 1024).toFixed(2)} MB
                </dd>
              </div>
            )}
          </>
        )}
        {lineage && (
          <div>
            <dt className='text-muted-foreground'>{t('catalog.fieldLineage')}</dt>
            <dd className='mt-0.5'>
              {t('catalog.fieldLineageValue', { count: lineage.cellCount })}
              {lineage.notebookId && (
                <>
                  {' · '}
                  <button
                    type='button'
                    className='underline underline-offset-2'
                    onClick={() =>
                      router.push(routes?.notebook(lineage.notebookId as string) ?? '')
                    }
                  >
                    {t('catalog.fieldLineageOpen')}
                  </button>
                </>
              )}
            </dd>
          </div>
        )}
      </dl>

      {showBuiltFrom && current && (
        <section className='space-y-2'>
          <h3 className='text-muted-foreground text-xs font-semibold tracking-wide uppercase'>
            {t('catalog.dataset.builtFrom')}
          </h3>
          {builtFromSources.length > 0 && (
            <ul className='space-y-1'>
              {builtFromSources.map((source) => (
                <li
                  key={source.id}
                  className='flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs'
                >
                  {source.kind === 'upload' ? (
                    <>
                      <Icons.inbox className='text-muted-foreground size-3.5 shrink-0' />
                      {source.available && source.name ? (
                        <>
                          <span className='truncate font-medium'>{source.name}</span>
                          {source.mime && (
                            <span className='text-muted-foreground truncate'>{source.mime}</span>
                          )}
                          {source.sheet && <Badge variant='outline'>{source.sheet}</Badge>}
                        </>
                      ) : (
                        <span className='text-muted-foreground italic'>
                          {t('catalog.dataset.sourceUnavailable')}
                        </span>
                      )}
                    </>
                  ) : (
                    <>
                      <Icons.table className='text-muted-foreground size-3.5 shrink-0' />
                      {source.available && source.name ? (
                        <>
                          <span className='truncate font-medium'>{source.name}</span>
                          {typeof source.versionNumber === 'number' && (
                            <span className='text-muted-foreground tabular-nums'>
                              v{source.versionNumber}
                            </span>
                          )}
                          <button
                            type='button'
                            className='underline underline-offset-2'
                            onClick={() =>
                              router.push(routes?.catalogDataset(source.datasetId) ?? '')
                            }
                          >
                            {t('catalog.dataset.openDataset')}
                          </button>
                        </>
                      ) : (
                        <span className='text-muted-foreground italic'>
                          {t('catalog.dataset.sourceUnavailable')}
                        </span>
                      )}
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
          {current.transformSql && (
            <div className='space-y-1'>
              <p className='text-muted-foreground text-xs font-medium'>
                {t('catalog.dataset.builtFromSql')}
              </p>
              <pre className='bg-muted/30 max-h-48 overflow-auto rounded-md p-2 font-mono text-xs whitespace-pre-wrap'>
                {current.transformSql}
              </pre>
            </div>
          )}
        </section>
      )}

      <section className='space-y-2'>
        <h3 className='text-muted-foreground text-xs font-semibold tracking-wide uppercase'>
          {t('catalog.dataset.versions')}
        </h3>
        <div className='overflow-x-auto rounded-md border'>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('catalog.dataset.colVersion')}</TableHead>
                <TableHead>{t('catalog.dataset.colStatus')}</TableHead>
                <TableHead className='text-right'>{t('catalog.fieldRows')}</TableHead>
                <TableHead>{t('catalog.dataset.colCreated')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {dataset.versions.map((version) => (
                <TableRow key={version.id}>
                  <TableCell className='font-mono text-xs'>
                    v{version.versionNumber}
                    {version.id === dataset.currentVersionId && (
                      <Badge variant='secondary' className='ml-2'>
                        {t('catalog.dataset.current')}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    {version.status === 'ready' ? (
                      <Badge variant='secondary'>{version.status}</Badge>
                    ) : (
                      <Badge variant='destructive'>{version.status}</Badge>
                    )}
                  </TableCell>
                  <TableCell className='text-right tabular-nums'>
                    {version.rowCount.toLocaleString(i18n.language)}
                  </TableCell>
                  <TableCell className='text-muted-foreground text-xs'>
                    {new Date(version.createdAt).toLocaleString(i18n.language)}
                  </TableCell>
                </TableRow>
              ))}
              {dataset.versions.length === 0 && (
                <TableRow>
                  <TableCell colSpan={4} className='text-muted-foreground py-6 text-center text-xs'>
                    {t('catalog.dataset.noVersions')}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </section>

      {schema.length > 0 && (
        <section className='space-y-2'>
          <h3 className='text-muted-foreground text-xs font-semibold tracking-wide uppercase'>
            {t('catalog.tabSchema')}
          </h3>
          <ul className='grid grid-cols-1 gap-1 sm:grid-cols-2 lg:grid-cols-3'>
            {schema.slice(0, 60).map((field, index) => {
              const name = (field as { name?: string }).name ?? `col_${index + 1}`;
              const type = (field as { type?: string }).type;
              return (
                <li
                  key={name}
                  className='bg-muted/30 flex items-center justify-between gap-2 rounded-md px-2 py-1 text-xs'
                >
                  <span className='font-mono truncate'>{name}</span>
                  {type && <span className='text-muted-foreground shrink-0'>{type}</span>}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
