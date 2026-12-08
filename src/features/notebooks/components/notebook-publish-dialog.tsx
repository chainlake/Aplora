'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { ErrorState } from '@/components/ui/error-state';
import { metricsQueryOptions, modelKeys } from '@/features/models/api/queries';
import { dataPrepKeys, datasetsQueryOptions } from '@/features/data-prep/api/queries';
import { publishDataset } from '@/features/data-prep/api/service';
import type {
  DataPrepSourceRef,
  DatasetSummary,
  PublishResult
} from '@/features/data-prep/api/types';
import { userFacingError } from '@/lib/user-error';

import type { NotebookCell } from '../api/types';
import { compileNotebook } from '../lib/notebook-compile';
import { saveLineage } from '../lib/notebook-lineage';
import { validateNotebookForPublish } from '../lib/notebook-publish-validate';

/**
 * Publish cell / publish action. Uses the EXISTING data-prep publish
 * endpoints (POST /api/datasets or /api/datasets/:id/versions with an
 * Idempotency-Key) — no second publishing mechanism. The compiled SQL is
 * the notebook's sql cells joined top-down, exactly like the retired
 * data-prep wizard compiled it.
 */

type Target = { mode: 'new' } | { mode: 'version'; datasetId: string };

export function NotebookPublishDialog({
  open,
  onOpenChange,
  cells,
  sources,
  sourceDatasetId,
  notebookId,
  onPublished
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  cells: NotebookCell[];
  sources: DataPrepSourceRef[];
  /** Notebook's previously published output — defaults the target selector. */
  sourceDatasetId: string | null;
  /** Publishing notebook id — recorded as server-side version lineage. */
  notebookId: string;
  onPublished: (result: PublishResult) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const metricsQuery = useQuery(metricsQueryOptions());
  const datasetsQuery = useQuery(datasetsQueryOptions());

  const [name, setName] = React.useState('');
  const [description, setDescription] = React.useState('');
  const [target, setTarget] = React.useState<Target>({ mode: 'new' });
  const [metricId, setMetricId] = React.useState<string>('none');
  const [publishing, setPublishing] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const datasets = datasetsQuery.data ?? [];
  const metrics = metricsQuery.data ?? [];
  const compiled = compileNotebook(cells);
  const validation = validateNotebookForPublish(cells, sources);
  const readyDatasets = datasets.filter((dataset) => dataset.currentVersionId);

  React.useEffect(() => {
    if (!open) return;
    setError(null);
    if (sourceDatasetId && readyDatasets.some((dataset) => dataset.id === sourceDatasetId)) {
      setTarget({ mode: 'version', datasetId: sourceDatasetId });
      setName('');
    } else {
      setTarget({ mode: 'new' });
      setName(compiled.statements.length > 0 ? '' : '');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sourceDatasetId]);

  const canPublish =
    !publishing &&
    validation.valid &&
    (target.mode === 'new' ? name.trim().length > 0 : target.datasetId.length > 0);

  // First blocking code drives the message. no-sql-cells/no-sources keep
  // their existing copy; structural codes (Agent-constructed payloads) use
  // the invalid.* keys. Origin (agent vs manual) stays hidden: the Gateway
  // does not persist it yet (Plan 022 degraded lineage path).
  const blockingCode = validation.valid ? null : validation.errors[0];
  const blockingMessage =
    blockingCode === 'no-sql-cells'
      ? t('notebooks.publish.noSqlCells')
      : blockingCode === 'no-sources'
        ? t('notebooks.publish.noSources')
        : blockingCode
          ? t(`notebooks.publish.invalid.${blockingCode}`)
          : null;

  async function runPublish() {
    if (!canPublish) return;
    setPublishing(true);
    setError(null);
    const bound = metrics.find((metric) => metric.id === metricId) ?? null;
    try {
      const result = await publishDataset({
        name: target.mode === 'new' ? name.trim() : '',
        ...(description.trim() ? { description: description.trim() } : {}),
        sources,
        sql: compiled.compiledSql,
        notebookId,
        cellHashes: compiled.cellHashes,
        ...(bound ? { metricId: bound.id } : {}),
        ...(target.mode === 'version' ? { datasetId: target.datasetId } : {})
      });
      saveLineage({
        datasetId: result.datasetId,
        versionNumber: result.versionNumber ?? null,
        cellCount: compiled.statements.length,
        cellHashes: compiled.cellHashes,
        metricId: bound?.id ?? null,
        metricName: bound?.name ?? null,
        modelId: bound?.modelId ?? null,
        savedAt: new Date().toISOString()
      });
      toast.success(t('notebooks.publish.success'));
      void queryClient.invalidateQueries({ queryKey: dataPrepKeys.all });
      void queryClient.invalidateQueries({ queryKey: modelKeys.all });
      onOpenChange(false);
      onPublished(result);
    } catch (publishError) {
      setError(userFacingError(publishError, String(publishError)));
    } finally {
      setPublishing(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='sm:max-w-lg'>
        <DialogHeader>
          <DialogTitle>{t('notebooks.publish.title')}</DialogTitle>
          <DialogDescription>
            {t('notebooks.publish.description', { count: compiled.statements.length })}
          </DialogDescription>
          {compiled.statements.length > 0 && (
            <p className='text-muted-foreground text-xs'>
              {t('notebooks.publish.provenance', {
                statements: compiled.statements.length,
                cells: cells.length,
                sources: sources.length,
                hash: compiled.cellHashes[0]?.slice(0, 8) ?? '—'
              })}
            </p>
          )}
        </DialogHeader>

        {blockingMessage ? (
          <p className='text-muted-foreground text-sm'>{blockingMessage}</p>
        ) : (
          <div className='space-y-4'>
            <RadioGroup
              value={target.mode}
              onValueChange={(value) =>
                setTarget(
                  value === 'version' && readyDatasets.length > 0
                    ? { mode: 'version', datasetId: readyDatasets[0].id }
                    : { mode: 'new' }
                )
              }
              className='gap-2'
            >
              <Label className='flex items-start gap-2 font-normal'>
                <RadioGroupItem value='new' className='mt-0.5' />
                <span className='space-y-0.5'>
                  <span className='block text-sm font-medium'>
                    {t('notebooks.publish.newDataset')}
                  </span>
                  <span className='text-muted-foreground block text-xs'>
                    {t('notebooks.publish.newDatasetHint')}
                  </span>
                </span>
              </Label>
              {readyDatasets.length > 0 && (
                <Label className='flex items-start gap-2 font-normal'>
                  <RadioGroupItem value='version' className='mt-0.5' />
                  <span className='space-y-0.5'>
                    <span className='block text-sm font-medium'>
                      {t('notebooks.publish.newVersion')}
                    </span>
                    <span className='text-muted-foreground block text-xs'>
                      {t('notebooks.publish.newVersionHint')}
                    </span>
                  </span>
                </Label>
              )}
            </RadioGroup>

            {target.mode === 'new' ? (
              <div className='space-y-2'>
                <Label htmlFor='notebook-publish-name'>{t('notebooks.publish.nameLabel')}</Label>
                <Input
                  id='notebook-publish-name'
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  maxLength={160}
                />
              </div>
            ) : (
              <div className='space-y-2'>
                <Label htmlFor='notebook-publish-target'>
                  {t('notebooks.publish.targetLabel')}
                </Label>
                <Select
                  value={target.mode === 'version' ? target.datasetId : undefined}
                  onValueChange={(value) => {
                    if (value) setTarget({ mode: 'version', datasetId: value });
                  }}
                >
                  <SelectTrigger id='notebook-publish-target' className='w-full'>
                    <SelectValue placeholder={t('notebooks.publish.targetPlaceholder')} />
                  </SelectTrigger>
                  <SelectContent>
                    {readyDatasets.map((dataset) => (
                      <SelectItem key={dataset.id} value={dataset.id}>
                        {dataset.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            <div className='space-y-2'>
              <Label htmlFor='notebook-publish-description'>
                {t('notebooks.publish.descriptionLabel')}
              </Label>
              <Textarea
                id='notebook-publish-description'
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                rows={2}
                maxLength={2000}
              />
            </div>

            {metrics.length > 0 && (
              <div className='space-y-2'>
                <Label htmlFor='notebook-publish-metric'>
                  {t('notebooks.publish.metricLabel')}
                </Label>
                <Select value={metricId} onValueChange={(value) => setMetricId(value ?? 'none')}>
                  <SelectTrigger id='notebook-publish-metric' className='w-full'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value='none'>{t('notebooks.publish.metricNone')}</SelectItem>
                    {metrics.map((metric) => (
                      <SelectItem key={metric.id} value={metric.id}>
                        {metric.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            {error && <ErrorState compact error={error} title={t('notebooks.publish.failed')} />}
          </div>
        )}

        <DialogFooter>
          <Button variant='outline' onClick={() => onOpenChange(false)} disabled={publishing}>
            {t('common.cancel')}
          </Button>
          <Button onClick={() => void runPublish()} disabled={!canPublish} aria-busy={publishing}>
            {publishing ? t('notebooks.publish.publishing') : t('notebooks.publish.action')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface PublishableMetric {
  id: string;
  name: string;
  modelId?: string | null;
}
