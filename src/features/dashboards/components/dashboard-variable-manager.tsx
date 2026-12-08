'use client';

// Batch G — manual dashboard filter (variable) management.
//
// The gateway already exposes the full variable lifecycle
// (handleDashboardVariableCreate / Update / Delete + handleChartBindingsUpdate
// + handleDashboardVariableApply); until now those rows could only be produced
// through the AI Agent's `update_dashboard_filter` tool. This file adds the
// manual UI: a create/edit form, a per-chart binding manager, and delete.
//
// No backend changes — every call maps to an existing endpoint in
// `../api/service` (createDashboardVariable / updateDashboardVariable /
// deleteDashboardVariable / updateChartBindings).
//
// Binding safety: `updateChartBindings` *replaces* a single chart's whole
// bound-variables array. To never clobber other filters bound to the same
// chart, the save handler reads that chart's *existing* `boundVariables`
// array, toggles just this variable's name, and submits the merged array
// (see `VariableBindingsDialog.handleSave`).

import * as React from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { Checkbox } from '@/components/ui/checkbox';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';

import {
  createDashboardVariable,
  deleteDashboardVariable,
  updateChartBindings,
  updateDashboardVariable
} from '../api/service';
import { getChart } from '../api/charts-service';
import type {
  DashboardChart,
  DashboardVariable,
  DashboardVariableConfig,
  DashboardVariableType
} from '../api/types';
import { getMetric, getModel } from '@/features/models/api/service';
import { DashboardFilterBar } from './dashboard-filter-bar';
import { userFacingError } from '@/lib/user-error';

const VARIABLE_TYPES: { value: DashboardVariableType; label: string }[] = [
  { value: 'date_range', label: 'dashboard.varTypeDateRange' },
  { value: 'dimension_filter', label: 'dashboard.varTypeDimensionFilter' },
  { value: 'text', label: 'dashboard.varTypeText' }
];

// ---------------------------------------------------------------------------
// Create / edit form
// ---------------------------------------------------------------------------

function VariableFormDialog({
  dashboardId,
  open,
  onOpenChange,
  variable,
  onSaved
}: {
  dashboardId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** When provided, the dialog edits this variable (PATCH). */
  variable?: DashboardVariable;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const isEdit = Boolean(variable);
  const [name, setName] = React.useState('');
  const [type, setType] = React.useState<DashboardVariableType>('date_range');
  const [dimension, setDimension] = React.useState('');
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [submitError, setSubmitError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  // Reset the form on every (re)open so create and edit share one instance
  // without leaking state between variables.
  React.useEffect(() => {
    if (!open) return;
    setName(variable?.name ?? '');
    setType(variable?.type ?? 'date_range');
    setDimension(variable?.config.dimension ?? '');
    setErrors({});
    setSubmitError(null);
  }, [open, variable]);

  const needsDimension = type === 'dimension_filter' || type === 'text';

  function validate(): boolean {
    const next: Record<string, string> = {};
    if (!name.trim()) next.name = t('dashboard.nameRequired');
    if (!VARIABLE_TYPES.some((t) => t.value === type))
      next.type = t('dashboard.selectTypeRequired');
    if (needsDimension && !dimension.trim()) {
      next.dimension = t('dashboard.dimensionRequired');
    }
    setErrors(next);
    return Object.keys(next).length === 0;
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setSubmitError(null);
    if (!validate()) return;
    // date_range needs no extra config; the time column is resolved from the
    // chart's model at apply time. dimension_filter / text only need the
    // dimension name (free text — the gateway validates it against each chart's
    // model when the filter is actually applied, not here).
    const config: DashboardVariableConfig = needsDimension ? { dimension: dimension.trim() } : {};
    setSaving(true);
    try {
      if (isEdit) {
        await updateDashboardVariable(dashboardId, variable!.name, {
          name: name.trim(),
          type,
          config
        });
      } else {
        await createDashboardVariable(dashboardId, { name: name.trim(), type, config });
      }
      onSaved();
      onOpenChange(false);
    } catch (reason) {
      // Surface the gateway's own message (e.g. "A variable with this name
      // already exists on this dashboard.") instead of a generic failure.
      setSubmitError(userFacingError(reason, t('dashboard.failedToSaveFilter')));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-w-md'>
        <DialogHeader>
          <DialogTitle>{isEdit ? t('dashboard.editFilter') : t('dashboard.newFilter')}</DialogTitle>
          <DialogDescription>
            {isEdit ? t('dashboard.editFilterDesc') : t('dashboard.newFilterDesc')}
          </DialogDescription>
        </DialogHeader>
        <form className='space-y-4' onSubmit={handleSubmit}>
          <div className='space-y-2'>
            <Label htmlFor='var-name'>{t('dashboard.name')}</Label>
            <Input
              id='var-name'
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('dashboard.namePlaceholder')}
              aria-invalid={Boolean(errors.name)}
            />
            {errors.name && <p className='text-destructive text-xs'>{errors.name}</p>}
          </div>

          <div className='space-y-2'>
            <Label htmlFor='var-type'>{t('dashboard.selectType')}</Label>
            <Select
              value={type}
              onValueChange={(value) => setType((value as DashboardVariableType) ?? 'date_range')}
            >
              <SelectTrigger id='var-type' aria-invalid={Boolean(errors.type)}>
                <SelectValue placeholder={t('dashboard.selectType')} />
              </SelectTrigger>
              <SelectContent>
                {VARIABLE_TYPES.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {t(option.label)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {errors.type && <p className='text-destructive text-xs'>{errors.type}</p>}
          </div>

          {needsDimension ? (
            <div className='space-y-2'>
              <Label htmlFor='var-dimension'>{t('dashboard.dimension')}</Label>
              <Input
                id='var-dimension'
                value={dimension}
                onChange={(e) => setDimension(e.target.value)}
                placeholder={t('dashboard.dimensionPlaceholder')}
                aria-invalid={Boolean(errors.dimension)}
              />
              <p className='text-muted-foreground text-xs'>{t('dashboard.dimensionHint')}</p>
              {errors.dimension && <p className='text-destructive text-xs'>{errors.dimension}</p>}
            </div>
          ) : null}

          {submitError ? (
            <p className='text-destructive rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm'>
              {submitError}
            </p>
          ) : null}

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
              {isEdit ? t('dashboard.saveChanges') : t('dashboard.createFilter')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Binding manager
// ---------------------------------------------------------------------------

type ChartSupportStatus =
  | 'loading'
  | 'supported'
  | 'unsupported'
  | 'legacy'
  | 'no_metric'
  | 'no_model';

type ChartSupport = { status: ChartSupportStatus; reason?: string };

function parseMetricRefs(json?: string | null): { metricId?: string } | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as { metricId?: string };
    return parsed && typeof parsed.metricId === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function VariableBindingsDialog({
  dashboardId,
  open,
  onOpenChange,
  variable,
  charts,
  onSaved
}: {
  dashboardId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  variable: DashboardVariable;
  charts: DashboardChart[];
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const [support, setSupport] = React.useState<Record<string, ChartSupport>>({});
  const [loadingSupport, setLoadingSupport] = React.useState(false);
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [saving, setSaving] = React.useState(false);
  const [submitError, setSubmitError] = React.useState<string | null>(null);

  // When the dialog opens: seed the selection from current bindings and resolve
  // per-chart support by walking chart asset → metric → model. Legacy / non
  // metric-backed charts (and charts whose model lacks the dimension / time
  // column) are flagged so the user learns about the mismatch *before* applying.
  React.useEffect(() => {
    if (!open) return;
    setSelected(
      new Set(
        charts
          .filter((chart) => (chart.boundVariables ?? []).includes(variable.name))
          .map((chart) => chart.id)
      )
    );
    setSubmitError(null);
    let cancelled = false;
    (async () => {
      setLoadingSupport(true);
      try {
        const assetIds = Array.from(
          new Set(charts.map((chart) => chart.spec?.chartId).filter(Boolean))
        ) as string[];
        const assets = await Promise.all(assetIds.map((id) => getChart(id).catch(() => null)));
        const assetById = new Map(assetIds.map((id, i) => [id, assets[i]]));

        const metricIds = Array.from(
          new Set(
            assets
              .map((asset) => (asset ? parseMetricRefs(asset.metricRefsJson)?.metricId : undefined))
              .filter(Boolean)
          )
        ) as string[];
        const metrics = await Promise.all(metricIds.map((id) => getMetric(id).catch(() => null)));
        const metricById = new Map(metricIds.map((id, i) => [id, metrics[i]]));

        const modelIds = Array.from(
          new Set(metrics.map((metric) => metric?.modelId).filter(Boolean))
        ) as string[];
        const models = await Promise.all(modelIds.map((id) => getModel(id).catch(() => null)));
        const modelById = new Map(modelIds.map((id, i) => [id, models[i]]));

        const next: Record<string, ChartSupport> = {};
        for (const chart of charts) {
          const assetId = chart.spec?.chartId;
          if (!assetId) {
            next[chart.id] = {
              status: 'legacy',
              reason: t('dashboard.notMetricBacked')
            };
            continue;
          }
          const refs = parseMetricRefs(assetById.get(assetId)?.metricRefsJson);
          const metricId = refs?.metricId;
          if (!metricId) {
            next[chart.id] = {
              status: 'no_metric',
              reason: t('dashboard.noMetricLinked')
            };
            continue;
          }
          const metric = metricById.get(metricId);
          const model = metric ? modelById.get(metric.modelId) : null;
          if (!model) {
            next[chart.id] = {
              status: 'no_model',
              reason: t('dashboard.modelNotVisible')
            };
            continue;
          }
          if (variable.type === 'date_range') {
            next[chart.id] = model.timeColumn
              ? { status: 'supported' }
              : {
                  status: 'unsupported',
                  reason: t('dashboard.noTimeColumn')
                };
          } else {
            const dim = variable.config.dimension;
            // Dotted paths address joined fields through an active
            // relationship; the gateway validates reachability on apply.
            const declared =
              model.dimensions.some((d) => d.name === dim) || Boolean(dim?.includes('.'));
            next[chart.id] = declared
              ? { status: 'supported' }
              : {
                  status: 'unsupported',
                  reason: dim
                    ? t('dashboard.dimensionNotDeclared', { dim, model: model.name })
                    : t('dashboard.noDimensionConfigured')
                };
          }
        }
        if (!cancelled) setSupport(next);
      } finally {
        if (!cancelled) setLoadingSupport(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, variable, charts, t]);

  async function handleSave() {
    setSubmitError(null);
    setSaving(true);
    try {
      // Only PATCH charts whose binding actually changed. For each changed
      // chart, read its *existing* boundVariables array, toggle just this
      // variable's name, and submit the merged array — so other bound filters
      // on the same chart are never overwritten.
      const changed = charts.filter((chart) => {
        const current = chart.boundVariables ?? [];
        const want = selected.has(chart.id);
        return current.includes(variable.name) !== want;
      });
      await Promise.all(
        changed.map((chart) => {
          const current = new Set(chart.boundVariables ?? []);
          if (selected.has(chart.id)) current.add(variable.name);
          else current.delete(variable.name);
          return updateChartBindings(dashboardId, chart.id, Array.from(current));
        })
      );
      onSaved();
      onOpenChange(false);
    } catch (reason) {
      setSubmitError(userFacingError(reason, t('dashboard.failedToUpdateBindings')));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-w-lg'>
        <DialogHeader>
          <DialogTitle>{t('dashboard.manageBindingsTitle', { name: variable.name })}</DialogTitle>
          <DialogDescription>{t('dashboard.manageBindingsDesc')}</DialogDescription>
        </DialogHeader>

        <div className='max-h-[55vh] space-y-1 overflow-y-auto pr-1'>
          {charts.length === 0 ? (
            <p className='text-muted-foreground text-sm'>{t('dashboard.dashboardNoCharts')}</p>
          ) : (
            charts.map((chart) => {
              const s = support[chart.id];
              const unsupported = s ? s.status !== 'supported' && s.status !== 'loading' : false;
              return (
                <label
                  key={chart.id}
                  className={cn(
                    'flex items-center gap-3 rounded-md border px-3 py-2',
                    unsupported ? 'border-amber-500/40 bg-amber-500/5' : 'border-border'
                  )}
                >
                  <Checkbox
                    checked={selected.has(chart.id)}
                    onCheckedChange={(checked) =>
                      setSelected((prev) => {
                        const nextSet = new Set(prev);
                        if (checked) nextSet.add(chart.id);
                        else nextSet.delete(chart.id);
                        return nextSet;
                      })
                    }
                  />
                  <span className='min-w-0 flex-1'>
                    <span className='block truncate text-sm font-medium'>{chart.title}</span>
                    {unsupported && s?.reason ? (
                      <span className='text-amber-600 dark:text-amber-400 block text-xs'>
                        {s.reason}
                      </span>
                    ) : null}
                  </span>
                  {unsupported ? (
                    <Tooltip>
                      <TooltipTrigger render={<span className='cursor-help' />}>
                        <Icons.warning className='size-4 text-amber-500 dark:text-amber-400' />
                      </TooltipTrigger>
                      <TooltipContent side='left' className='max-w-[220px]'>
                        {s?.reason}
                      </TooltipContent>
                    </Tooltip>
                  ) : null}
                </label>
              );
            })
          )}
          {loadingSupport ? (
            <p className='text-muted-foreground text-xs'>
              {t('dashboard.checkingChartCompatibility')}
            </p>
          ) : null}
        </div>

        {submitError ? (
          <p className='text-destructive rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm'>
            {submitError}
          </p>
        ) : null}

        <DialogFooter>
          <Button
            type='button'
            variant='outline'
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            {t('common.cancel')}
          </Button>
          <Button type='button' onClick={handleSave} isLoading={saving}>
            {t('dashboard.saveBindings')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Delete confirmation
// ---------------------------------------------------------------------------

function DeleteVariableDialog({
  open,
  onOpenChange,
  variable,
  boundCount,
  isDeleting,
  error,
  onConfirm
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  variable: DashboardVariable;
  boundCount: number;
  isDeleting: boolean;
  error: string | null;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  return (
    <ConfirmDeleteDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('dashboard.deleteFilterConfirm', { name: variable.name })}
      description={
        <>
          {t('dashboard.deleteFilterBase')}
          {boundCount > 0 ? t('dashboard.deleteFilterUnbind', { count: boundCount }) : ''}
          {t('dashboard.deleteFilterEnd')}
        </>
      }
      confirmLabel={t('dashboard.delete')}
      loadingLabel={t('dashboard.deleting')}
      cancelLabel={t('common.cancel')}
      loading={isDeleting}
      error={error ? userFacingError(error) : null}
      onConfirm={onConfirm}
    />
  );
}

// ---------------------------------------------------------------------------
// Panel: composes the filter bar with create / edit / bind / delete
// ---------------------------------------------------------------------------

export function DashboardVariablePanel({
  dashboardId,
  workspaceId,
  variables,
  charts,
  pendingNames,
  onApply
}: {
  dashboardId: string;
  workspaceId: string;
  variables: DashboardVariable[];
  charts: DashboardChart[];
  pendingNames: Set<string>;
  onApply: (variable: DashboardVariable, value: unknown) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const queryKey = React.useMemo(
    () => ['dashboards', 'detail', workspaceId, dashboardId] as const,
    [workspaceId, dashboardId]
  );

  const [formOpen, setFormOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<DashboardVariable | null>(null);
  const [bindingsTarget, setBindingsTarget] = React.useState<DashboardVariable | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<DashboardVariable | null>(null);

  const invalidate = React.useCallback(() => {
    queryClient.invalidateQueries({ queryKey });
  }, [queryClient, queryKey]);

  const deleteMutation = useMutation({
    mutationFn: (name: string) => deleteDashboardVariable(dashboardId, name),
    onSuccess: () => {
      invalidate();
      toast.success(t('dashboard.filterDeleted'));
    },
    onError: (err) => {
      toast.error(userFacingError(err, t('dashboard.failedToDeleteFilter')));
    }
  });

  const boundCount = React.useCallback(
    (variable: DashboardVariable) =>
      charts.filter((chart) => (chart.boundVariables ?? []).includes(variable.name)).length,
    [charts]
  );

  return (
    <>
      {variables.length === 0 ? (
        <div className='border-border/60 bg-card flex items-center justify-between rounded-xl border px-4 py-3'>
          <span className='text-muted-foreground text-xs font-medium'>
            {t('dashboard.noFiltersYet')}
          </span>
          <Button
            type='button'
            size='sm'
            variant='outline'
            onClick={() => {
              setEditing(null);
              setFormOpen(true);
            }}
          >
            <Icons.plusCircle className='size-4' /> {t('dashboard.addFilter')}
          </Button>
        </div>
      ) : (
        <DashboardFilterBar
          variables={variables}
          pendingNames={pendingNames}
          onApply={onApply}
          onAddFilter={() => {
            setEditing(null);
            setFormOpen(true);
          }}
          onEditVariable={(variable) => {
            setEditing(variable);
            setFormOpen(true);
          }}
          onManageBindings={(variable) => setBindingsTarget(variable)}
          onDeleteVariable={(variable) => {
            deleteMutation.reset();
            setDeleteTarget(variable);
          }}
        />
      )}

      <VariableFormDialog
        dashboardId={dashboardId}
        open={formOpen}
        onOpenChange={setFormOpen}
        variable={editing ?? undefined}
        onSaved={() => invalidate()}
      />

      {bindingsTarget ? (
        <VariableBindingsDialog
          dashboardId={dashboardId}
          open={Boolean(bindingsTarget)}
          onOpenChange={(next) => {
            if (!next) setBindingsTarget(null);
          }}
          variable={bindingsTarget}
          charts={charts}
          onSaved={() => invalidate()}
        />
      ) : null}

      {deleteTarget ? (
        <DeleteVariableDialog
          open={Boolean(deleteTarget)}
          onOpenChange={(next) => {
            if (!next) setDeleteTarget(null);
          }}
          variable={deleteTarget}
          boundCount={boundCount(deleteTarget)}
          isDeleting={deleteMutation.isPending}
          error={deleteMutation.error ? userFacingError(deleteMutation.error) : null}
          onConfirm={() => deleteMutation.mutate(deleteTarget.name)}
        />
      ) : null}
    </>
  );
}
