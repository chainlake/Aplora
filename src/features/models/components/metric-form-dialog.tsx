'use client';

// New / edit metric dialog (Batch C).
//
// `expression` is a *dropdown*, not free text: its options are the model's
// declared dimensions (value = the dimension column, label = "name (column)").
// This keeps the form in lockstep with the gateway, which only accepts an
// `expression` that is a safe single identifier — and for a metric the column
// must belong to the model it is built on. `aggregation === 'count'` is the
// one case where `expression` is optional (`COUNT(*)`); every other aggregation
// requires a column (mirrors `AGGREGATIONS_REQUIRING_EXPRESSION` in the gateway).
//
// `source` is fixed to `'manual'` (the gateway forces it anyway). `filters` is
// intentionally omitted — fixed filter conditions are a later batch.

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';

import { createMetric, updateMetric } from '../api/service';
import { slayerInspectQueryOptions } from '../api/queries';
import {
  AGGREGATION_OPTIONS,
  AGGREGATIONS_REQUIRING_EXPRESSION,
  type Aggregation,
  type Metric,
  type ModelDetail
} from '../api/types';
import { userFacingError } from '@/lib/user-error';

export function MetricFormDialog({
  model,
  metric,
  open,
  onOpenChange,
  onSaved
}: {
  /** The model this metric is built on (drives the `expression` options). */
  model: ModelDetail;
  /** When provided, the dialog edits this metric via PATCH. */
  metric?: Metric;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (metric: Metric) => void;
}) {
  const { t } = useTranslation();
  const isEdit = Boolean(metric);
  const inspectQuery = useQuery(slayerInspectQueryOptions(model.id));
  const [name, setName] = React.useState(metric?.name ?? '');
  const [aggregation, setAggregation] = React.useState<Aggregation>(metric?.aggregation ?? 'sum');
  // Prefill the expression with the stored column. If that column is no longer
  // among the model's declared dimensions (e.g. an Agent metric), we still add
  // it to the dropdown below so the value remains selectable.
  const [expression, setExpression] = React.useState(metric?.expression ?? '');
  // SLayer formula (Phase 3): free-text measure expression. When non-blank it
  // wins over aggregation/expression at query time (D0-1 formula measures).
  const [formula, setFormula] = React.useState(metric?.formula ?? '');
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [submitError, setSubmitError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  // Reset the form whenever the dialog (re)opens, so create and edit share one
  // instance without leaking state between metrics.
  React.useEffect(() => {
    if (!open) return;
    setName(metric?.name ?? '');
    setAggregation(metric?.aggregation ?? 'sum');
    setExpression(metric?.expression ?? '');
    setFormula(metric?.formula ?? '');
    setErrors({});
    setSubmitError(null);
  }, [open, metric]);

  // Expression options come from the model's declared dimensions. Include the
  // currently-stored column even if it is not currently declared, so editing
  // an Agent metric never loses its value.
  const expressionOptions = React.useMemo(() => {
    const seen = new Set<string>();
    const options: { value: string; label: string; related?: boolean }[] = [];
    for (const dim of model.dimensions) {
      if (!dim.column || seen.has(dim.column)) continue;
      seen.add(dim.column);
      options.push({ value: dim.column, label: `${dim.name} (${dim.column})` });
    }
    for (const field of inspectQuery.data?.joinedFields ?? []) {
      if (field.kind !== 'dimension' || seen.has(field.path)) continue;
      seen.add(field.path);
      options.push({
        value: field.path,
        label: `${field.label} (${t('model.relatedField')})`,
        related: true
      });
    }
    if (expression && !seen.has(expression)) {
      options.push({ value: expression, label: `${expression} (undeclared)` });
    }
    return options;
  }, [model.dimensions, expression, inspectQuery.data, t]);

  const expressionRequired = AGGREGATIONS_REQUIRING_EXPRESSION.has(aggregation);

  function validate(): boolean {
    const nextErrors: Record<string, string> = {};
    if (!name.trim()) nextErrors.name = t('model.nameRequired');
    if (!aggregation) nextErrors.aggregation = t('model.aggregationRequired');
    if (expressionRequired && !expression.trim()) {
      nextErrors.expression = t('model.expressionRequired');
    }
    if (formula.trim() && formula.trim().length > 2000) {
      nextErrors.formula = t('model.formulaTooLong');
    }
    setErrors(nextErrors);
    return Object.keys(nextErrors).length === 0;
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setSubmitError(null);
    if (!validate()) return;

    setSaving(true);
    try {
      const trimmedFormula = formula.trim();
      const saved = isEdit
        ? await updateMetric(metric!.id, {
            name: name.trim(),
            aggregation,
            expression: aggregation === 'count' ? expression.trim() || '' : expression.trim(),
            formula: trimmedFormula
          })
        : await createMetric({
            name: name.trim(),
            modelId: model.id,
            aggregation,
            expression: aggregation === 'count' ? undefined : expression.trim(),
            formula: trimmedFormula || undefined
          });
      onSaved(saved);
    } catch (reason) {
      // Surface the gateway's own validation message (e.g. "expression must be a
      // safe single identifier.") instead of a generic failure.
      setSubmitError(userFacingError(reason, t('model.metricSaveFailed')));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-w-md'>
        <DialogHeader>
          <DialogTitle>{isEdit ? t('model.editMetric') : t('model.newMetric')}</DialogTitle>
          <DialogDescription>
            {t(isEdit ? 'model.updateMetricOn' : 'model.createMetricOn', { name: model.name })}
          </DialogDescription>
        </DialogHeader>
        <form id='metric-form' className='space-y-4' onSubmit={handleSubmit}>
          <div className='space-y-2'>
            <Label htmlFor='metric-name'>{t('model.colName')}</Label>
            <Input
              id='metric-name'
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('model.metricNamePlaceholder')}
              aria-invalid={Boolean(errors.name)}
            />
            {errors.name && <p className='text-destructive text-xs'>{errors.name}</p>}
          </div>

          <div className='space-y-2'>
            <Label htmlFor='metric-aggregation'>{t('model.colAggregation')}</Label>
            <Select
              value={aggregation}
              onValueChange={(value) => setAggregation((value ?? 'sum') as Aggregation)}
            >
              <SelectTrigger id='metric-aggregation' aria-invalid={Boolean(errors.aggregation)}>
                <SelectValue placeholder={t('model.selectAggregation')} />
              </SelectTrigger>
              <SelectContent>
                {AGGREGATION_OPTIONS.map((option) => (
                  <SelectItem key={option} value={option}>
                    {option}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {errors.aggregation && <p className='text-destructive text-xs'>{errors.aggregation}</p>}
          </div>

          <div className='space-y-2'>
            <Label htmlFor='metric-expression'>{t('model.fieldExpression')}</Label>
            <Select value={expression} onValueChange={(value) => setExpression(value ?? '')}>
              <SelectTrigger
                id='metric-expression'
                aria-invalid={Boolean(errors.expression)}
                className='font-mono text-xs'
              >
                <SelectValue
                  placeholder={
                    expressionRequired ? t('model.selectDimColumn') : t('model.noneCount')
                  }
                >
                  {expressionOptions.find((option) => option.value === expression)?.label}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {expressionOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
                {expressionOptions.length === 0 && expressionRequired && (
                  <SelectItem value='__none' disabled>
                    {t('model.noDeclaredDimensions')}
                  </SelectItem>
                )}
              </SelectContent>
            </Select>
            <p className='text-muted-foreground text-xs'>
              {expressionRequired ? t('model.pickColumn') : t('model.optionalCount')}
            </p>
            {expressionOptions.some((option) => option.related) ? (
              <p className='text-muted-foreground text-xs'>{t('model.relatedFieldHint')}</p>
            ) : null}
            {errors.expression && <p className='text-destructive text-xs'>{errors.expression}</p>}
          </div>

          <div className='space-y-2'>
            <Label htmlFor='metric-formula'>{t('model.fieldFormula')}</Label>
            <Input
              id='metric-formula'
              value={formula}
              onChange={(e) => setFormula(e.target.value)}
              placeholder={t('model.formulaPlaceholder')}
              aria-invalid={Boolean(errors.formula)}
              className='font-mono text-xs'
            />
            <p className='text-muted-foreground text-xs'>{t('model.formulaHint')}</p>
            {errors.formula && <p className='text-destructive text-xs'>{errors.formula}</p>}
          </div>

          {submitError && (
            <p className='text-destructive rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm'>
              {submitError}
            </p>
          )}

          <DialogFooter>
            <Button
              type='button'
              variant='outline'
              onClick={() => onOpenChange(false)}
              disabled={saving}
            >
              {t('common.cancel')}
            </Button>
            <Button type='submit' isLoading={saving}>
              {isEdit ? t('common.saveChanges') : t('model.createMetric')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
