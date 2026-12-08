'use client';

// Semantic query playground (Phase 3). Lets the user pick saved measures /
// ad-hoc formulas + dimensions on this model, compile them to SQL via the
// SLayer BFF (dry_run — deterministic, no execution), optionally trial-run
// the SQL via the governed connector path, and validate the converted model
// document against the sidecar save path.
//
// Reads live measures from props (refreshed by the parent Metrics tab);
// nothing here writes models or metrics.

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';

import { slayerInspectQueryOptions } from '../api/queries';
import { compileSlayerQuery, validateSlayerModel } from '../api/service';
import {
  buildSlayerTimeDimensions,
  resolveModelTimeDimension,
  SLAYER_TIME_GRAINS
} from '../api/slayer-time';
import type {
  Metric,
  ModelDetail,
  SlayerCompileResult,
  SlayerJoinedField,
  SlayerValidateItem
} from '../api/types';
import { userFacingError } from '@/lib/user-error';
import { NativeSelect } from '@/components/ui/native-select';

/** Group joined fields by their related model so long lists stay scannable. */
function groupJoinedFields(
  fields: SlayerJoinedField[]
): Array<{ modelId: string; modelName: string; fields: SlayerJoinedField[] }> {
  const groups = new Map<
    string,
    { modelId: string; modelName: string; fields: SlayerJoinedField[] }
  >();
  for (const field of fields) {
    const group = groups.get(field.modelId) ?? {
      modelId: field.modelId,
      modelName: field.modelName,
      fields: []
    };
    group.fields.push(field);
    groups.set(field.modelId, group);
  }
  return [...groups.values()];
}

export function SemanticTab({ model, metrics }: { model: ModelDetail; metrics: Metric[] }) {
  const { t } = useTranslation();
  const inspectQuery = useQuery(slayerInspectQueryOptions(model.id));
  const joinedFields = inspectQuery.data?.joinedFields;
  const relatedDimensions = React.useMemo(
    () => (joinedFields ?? []).filter((field) => field.kind === 'dimension'),
    [joinedFields]
  );
  const relatedMeasures = React.useMemo(
    () => (joinedFields ?? []).filter((field) => field.kind === 'measure'),
    [joinedFields]
  );
  const [selectedMeasures, setSelectedMeasures] = React.useState<string[]>([]);
  const [measuresTouched, setMeasuresTouched] = React.useState(false);
  // Default to formula measures once they load (the query resolves after
  // first render, so the useState initializer alone would stay empty).
  React.useEffect(() => {
    if (!measuresTouched) setSelectedMeasures(metrics.filter((m) => m.formula).map((m) => m.name));
  }, [metrics, measuresTouched]);
  const [adHocFormula, setAdHocFormula] = React.useState('');
  const [selectedDimensions, setSelectedDimensions] = React.useState<string[]>(() =>
    model.dimensions.slice(0, 2).map((d) => d.name)
  );
  const [limit, setLimit] = React.useState('100');
  const [sql, setSql] = React.useState<string | null>(null);
  const [timeGrain, setTimeGrain] = React.useState('');
  const [working, setWorking] = React.useState<'preview' | 'trial' | 'validate' | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [trial, setTrial] = React.useState<SlayerCompileResult | null>(null);
  const [validation, setValidation] = React.useState<SlayerValidateItem[] | null>(null);

  function toggle(
    list: string[],
    value: string,
    set: (next: string[]) => void,
    markTouched?: () => void
  ) {
    markTouched?.();
    set(list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);
  }

  // Bucketing is only offered when a declared dimension maps to the model's
  // time column. When a grain is picked, the plain time dimension leaves
  // `dimensions` so the column is grouped exactly once (as the bucket).
  const timeDimension = React.useMemo(
    () => resolveModelTimeDimension(model.dimensions, model.timeColumn),
    [model.dimensions, model.timeColumn]
  );
  const timeDimensions = buildSlayerTimeDimensions(timeDimension, timeGrain);
  const effectiveDimensions = React.useMemo(
    () =>
      timeDimensions && timeDimension
        ? selectedDimensions.filter((dim) => dim !== timeDimension)
        : selectedDimensions,
    [selectedDimensions, timeDimension, timeDimensions]
  );

  async function handlePreview() {
    setError(null);
    setTrial(null);
    if (selectedMeasures.length === 0 && !adHocFormula.trim()) {
      setError(t('model.semanticNeedMeasure'));
      return;
    }
    setWorking('preview');
    try {
      const measures = [...selectedMeasures];
      if (adHocFormula.trim()) measures.push(adHocFormula.trim());
      const res = await compileSlayerQuery(model.id, {
        measures,
        dimensions: effectiveDimensions,
        ...(timeDimensions ? { timeDimensions } : {}),
        limit: Math.min(10000, Math.max(1, Number.parseInt(limit, 10) || 100))
      });
      setSql(res.sql);
    } catch (reason) {
      setError(userFacingError(reason, t('model.previewFailed')));
    } finally {
      setWorking(null);
    }
  }

  async function handleTrial() {
    setError(null);
    if (selectedMeasures.length === 0 && !adHocFormula.trim()) {
      setError(t('model.semanticNeedMeasure'));
      return;
    }
    setWorking('trial');
    try {
      const measures = [...selectedMeasures];
      if (adHocFormula.trim()) measures.push(adHocFormula.trim());
      const res = await compileSlayerQuery(model.id, {
        measures,
        dimensions: effectiveDimensions,
        ...(timeDimensions ? { timeDimensions } : {}),
        limit: Math.min(10000, Math.max(1, Number.parseInt(limit, 10) || 100)),
        execute: true,
        maxResultRows: 200
      });
      setSql(res.sql);
      setTrial(res);
    } catch (reason) {
      setError(userFacingError(reason, t('model.queryFailed')));
    } finally {
      setWorking(null);
    }
  }

  async function handleValidate() {
    setError(null);
    setWorking('validate');
    try {
      const res = await validateSlayerModel(model.id);
      setValidation(res);
    } catch (reason) {
      setError(userFacingError(reason, t('model.validateFailed')));
    } finally {
      setWorking(null);
    }
  }

  const trialRows = trial?.rows ?? [];
  const trialColumns = trial?.columns ?? [];

  return (
    <div className='space-y-5'>
      <div>
        <h3 className='text-sm font-semibold'>{t('model.semanticTitle')}</h3>
        <p className='text-muted-foreground text-xs'>{t('model.semanticDesc')}</p>
      </div>

      <div className='grid gap-5 lg:grid-cols-2'>
        <div className='space-y-2'>
          <Label>{t('model.semanticMeasures')}</Label>
          {metrics.length === 0 ? (
            <p className='text-muted-foreground text-sm'>{t('model.noMetrics')}</p>
          ) : (
            <div className='flex flex-wrap gap-2'>
              {metrics.map((metric) => (
                <label
                  key={metric.id}
                  className={cn(
                    'inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-sm transition-colors',
                    selectedMeasures.includes(metric.name)
                      ? 'border-primary/50 bg-primary/5'
                      : 'border-border text-muted-foreground'
                  )}
                >
                  <Checkbox
                    checked={selectedMeasures.includes(metric.name)}
                    onCheckedChange={() =>
                      toggle(selectedMeasures, metric.name, setSelectedMeasures, () =>
                        setMeasuresTouched(true)
                      )
                    }
                  />
                  <span className='font-mono text-xs'>{metric.name}</span>
                </label>
              ))}
            </div>
          )}
          {relatedMeasures.length > 0 ? (
            <div className='border-border/60 space-y-2 border-t pt-2'>
              <div className='flex items-center gap-2'>
                <Label>{t('model.semanticRelatedMeasures')}</Label>
                <Badge variant='outline'>{relatedMeasures.length}</Badge>
              </div>
              <p className='text-muted-foreground text-xs'>
                {t('model.semanticRelatedFieldsHint')}
              </p>
              <div className='max-h-44 space-y-2 overflow-y-auto pr-1'>
                {groupJoinedFields(relatedMeasures).map((group) => (
                  <div key={group.modelId} className='space-y-1.5'>
                    <p className='text-muted-foreground text-dense font-medium'>
                      {group.modelName}
                    </p>
                    <div className='flex flex-wrap gap-2'>
                      {group.fields.map((field) => (
                        <label
                          key={field.path}
                          title={field.path}
                          className={cn(
                            'inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-sm transition-colors',
                            selectedMeasures.includes(field.path)
                              ? 'border-primary/50 bg-primary/5'
                              : 'border-border text-muted-foreground'
                          )}
                        >
                          <Checkbox
                            checked={selectedMeasures.includes(field.path)}
                            onCheckedChange={() =>
                              toggle(selectedMeasures, field.path, setSelectedMeasures, () =>
                                setMeasuresTouched(true)
                              )
                            }
                          />
                          <span className='font-mono text-xs'>{field.label}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          <Input
            value={adHocFormula}
            onChange={(e) => setAdHocFormula(e.target.value)}
            placeholder={t('model.semanticAdhocPlaceholder')}
            className='font-mono text-xs'
            aria-label={t('model.semanticAdhocFormula')}
          />
        </div>

        <div className='space-y-2'>
          <Label>{t('model.semanticDimensions')}</Label>
          {model.dimensions.length === 0 ? (
            <p className='text-muted-foreground text-sm'>{t('model.noDimensions')}</p>
          ) : (
            <div className='flex flex-wrap gap-2'>
              {model.dimensions.map((dim) => (
                <label
                  key={dim.name}
                  className={cn(
                    'inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-sm transition-colors',
                    selectedDimensions.includes(dim.name)
                      ? 'border-primary/50 bg-primary/5'
                      : 'border-border text-muted-foreground'
                  )}
                >
                  <Checkbox
                    checked={selectedDimensions.includes(dim.name)}
                    onCheckedChange={() =>
                      toggle(selectedDimensions, dim.name, setSelectedDimensions)
                    }
                  />
                  <span className='font-mono text-xs'>{dim.name}</span>
                </label>
              ))}
            </div>
          )}
          {relatedDimensions.length > 0 ? (
            <div className='border-border/60 space-y-2 border-t pt-2'>
              <div className='flex items-center gap-2'>
                <Label>{t('model.semanticRelatedDimensions')}</Label>
                <Badge variant='outline'>{relatedDimensions.length}</Badge>
              </div>
              <p className='text-muted-foreground text-xs'>
                {t('model.semanticRelatedFieldsHint')}
              </p>
              <div className='max-h-44 space-y-2 overflow-y-auto pr-1'>
                {groupJoinedFields(relatedDimensions).map((group) => (
                  <div key={group.modelId} className='space-y-1.5'>
                    <p className='text-muted-foreground text-dense font-medium'>
                      {group.modelName}
                    </p>
                    <div className='flex flex-wrap gap-2'>
                      {group.fields.map((field) => (
                        <label
                          key={field.path}
                          title={field.path}
                          className={cn(
                            'inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-sm transition-colors',
                            selectedDimensions.includes(field.path)
                              ? 'border-primary/50 bg-primary/5'
                              : 'border-border text-muted-foreground'
                          )}
                        >
                          <Checkbox
                            checked={selectedDimensions.includes(field.path)}
                            onCheckedChange={() =>
                              toggle(selectedDimensions, field.path, setSelectedDimensions)
                            }
                          />
                          <span className='font-mono text-xs'>{field.label}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          <div className='flex items-center gap-2 pt-1'>
            <Label htmlFor='semantic-limit' className='shrink-0'>
              {t('model.semanticLimit')}
            </Label>
            <Input
              id='semantic-limit'
              value={limit}
              onChange={(e) => setLimit(e.target.value.replace(/[^0-9]/g, ''))}
              className='w-24 font-mono text-xs'
              inputMode='numeric'
            />
          </div>
          {timeDimension && (
            <div className='flex items-center gap-2 pt-1'>
              <Label htmlFor='semantic-time-grain' className='shrink-0'>
                {t('model.semanticTimeBucket')}
              </Label>
              <NativeSelect
                id='semantic-time-grain'
                className='border-input bg-background h-8 rounded-md border px-2 text-xs outline-none focus-visible:ring-[2px] focus-visible:ring-ring/30'
                value={timeGrain}
                onChange={(e) => setTimeGrain(e.target.value)}
                title={t('model.semanticTimeBucketHint', { dimension: timeDimension })}
              >
                <option value=''>{t('model.semanticTimeBucketNone')}</option>
                {SLAYER_TIME_GRAINS.map((grain) => (
                  <option key={grain} value={grain}>
                    {t(`agent.timeGrain${grain[0].toUpperCase()}${grain.slice(1)}` as never)}
                  </option>
                ))}
              </NativeSelect>
            </div>
          )}
        </div>
      </div>

      <div className='flex flex-wrap items-center gap-2'>
        <Button
          type='button'
          variant='outline'
          size='sm'
          onClick={() => void handlePreview()}
          disabled={working !== null}
        >
          {working === 'preview' && <Icons.spinner className='size-3.5 animate-spin' />}
          {t('model.semanticPreviewSql')}
        </Button>
        <Button
          type='button'
          variant='outline'
          size='sm'
          onClick={() => void handleTrial()}
          disabled={working !== null}
        >
          {working === 'trial' && <Icons.spinner className='size-3.5 animate-spin' />}
          {t('model.semanticTrialRun')}
        </Button>
        <Button
          type='button'
          variant='ghost'
          size='sm'
          onClick={() => void handleValidate()}
          disabled={working !== null}
        >
          {working === 'validate' && <Icons.spinner className='size-3.5 animate-spin' />}
          {t('model.semanticValidate')}
        </Button>
      </div>

      {error && (
        <p className='text-destructive rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm'>
          {error}
        </p>
      )}

      {sql && (
        <div>
          <h4 className='text-muted-foreground mb-1.5 text-xs font-medium tracking-[0.1em] uppercase'>
            {t('model.semanticSqlTitle')}
          </h4>
          <pre className='bg-muted/40 max-h-64 overflow-auto rounded-lg border p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap'>
            {sql}
          </pre>
        </div>
      )}

      {trial && (
        <div>
          <h4 className='text-muted-foreground mb-1.5 text-xs font-medium tracking-[0.1em] uppercase'>
            {t('model.semanticRowsTitle', { count: trialRows.length })}
          </h4>
          {trial.error ? (
            <p className='text-destructive rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm'>
              {trial.error}
            </p>
          ) : trialRows.length === 0 ? (
            <p className='text-muted-foreground text-sm'>{t('model.semanticNoRows')}</p>
          ) : (
            <div className='overflow-x-auto rounded-lg border'>
              <Table>
                <TableHeader>
                  <TableRow>
                    {trialColumns.map((col) => (
                      <TableHead key={col} className='font-mono'>
                        {col}
                      </TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {trialRows.slice(0, 200).map((row, i) => (
                    <TableRow key={i}>
                      {trialColumns.map((col) => (
                        <TableCell key={col} className='max-w-64 truncate font-mono text-xs'>
                          {String(row[col] ?? '—')}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      )}

      {validation && (
        <div>
          <h4 className='text-muted-foreground mb-1.5 text-xs font-medium tracking-[0.1em] uppercase'>
            {t('model.semanticValidateTitle')}
          </h4>
          <div className='space-y-1.5'>
            {validation.map((item) => (
              <div
                key={item.modelId}
                className={cn(
                  'flex items-start gap-2 rounded-md border px-3 py-2 text-sm',
                  item.ok
                    ? 'border-emerald-500/30 bg-emerald-500/5'
                    : 'border-destructive/30 bg-destructive/5'
                )}
              >
                {item.ok ? (
                  <Icons.check className='mt-0.5 size-4 shrink-0 text-emerald-600' />
                ) : (
                  <Icons.xCircle className='mt-0.5 size-4 shrink-0 text-destructive' />
                )}
                <div className='min-w-0'>
                  <p className='font-medium'>{item.name}</p>
                  {!item.ok && (
                    <ul className='text-muted-foreground mt-0.5 list-disc space-y-0.5 pl-4 text-xs'>
                      {item.issues.map((issue, i) => (
                        <li key={i}>{issue}</li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
