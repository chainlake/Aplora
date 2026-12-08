'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import type { DashboardVariable } from '../api/types';
import { DATE_RANGE_PRESETS } from '../utils/filter-presets';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { Icons } from '@/components/icons';

function defaultFor(variable: DashboardVariable): unknown {
  if (variable.config.default !== undefined) return variable.config.default;
  if (variable.type === 'date_range') return { from: '', to: '' };
  if (variable.type === 'dimension_filter') return variable.config.options?.[0] ?? '';
  return '';
}

function DateRangeControl({
  value,
  disabled,
  showPresets,
  onChange
}: {
  value: { from: string; to: string };
  disabled?: boolean;
  /** Batch 2: quick presets (today / last 7/30 days / this month). */
  showPresets?: boolean;
  onChange: (range: { from: string; to: string }) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className='flex flex-col gap-1'>
      {showPresets ? (
        <div className='flex flex-wrap gap-1'>
          {DATE_RANGE_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type='button'
              disabled={disabled}
              onClick={() => onChange(preset.range(new Date()))}
              className='text-muted-foreground hover:text-foreground hover:border-border rounded border border-transparent px-1.5 py-0.5 text-dense disabled:opacity-50'
            >
              {t(preset.labelKey)}
            </button>
          ))}
        </div>
      ) : null}
      <div className='flex items-center gap-2'>
        <Input
          type='date'
          className='h-8 px-2 text-sm'
          value={value.from}
          disabled={disabled}
          onChange={(e) => onChange({ ...value, from: e.target.value })}
        />
        <span className='text-muted-foreground text-xs'>→</span>
        <Input
          type='date'
          className='h-8 px-2 text-sm'
          value={value.to}
          disabled={disabled}
          onChange={(e) => onChange({ ...value, to: e.target.value })}
        />
      </div>
    </div>
  );
}

function TextControl({
  value,
  placeholder,
  disabled,
  onChange
}: {
  value: string;
  placeholder?: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Input
      type='text'
      className='h-8 w-40 px-2 text-sm'
      value={value}
      placeholder={placeholder}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

/**
 * Batch 4 (Dashboard Filter / Variable DSL) control region.
 *
 * Renders one control per dashboard variable (date_range / dimension_filter /
 * text). Each change calls `onApply(variable, value)`; the parent re-executes
 * the subscribed metric-backed charts and patches the cache locally — no full
 * dashboard re-fetch. `pendingNames` shows an in-control spinner while a
 * variable's apply is in flight.
 */
export function DashboardFilterBar({
  variables,
  pendingNames,
  onApply,
  onAddFilter,
  onEditVariable,
  onManageBindings,
  onDeleteVariable,
  resolveOptions,
  dateRangePresets
}: {
  variables: DashboardVariable[];
  pendingNames: Set<string>;
  onApply: (variable: DashboardVariable, value: unknown) => void;
  /** Batch G: opens the "create variable" form. */
  onAddFilter?: () => void;
  /** Batch G: opens the edit form for a variable. */
  onEditVariable?: (variable: DashboardVariable) => void;
  /** Batch G: opens the binding-management dialog for a variable. */
  onManageBindings?: (variable: DashboardVariable) => void;
  /** Batch G: opens the delete confirmation for a variable. */
  onDeleteVariable?: (variable: DashboardVariable) => void;
  /** Batch 2: resolve dropdown options for a dimension_filter without
   * static options (e.g. from the distinct-values endpoint). Absent = the
   * legacy free-text input. Resolved lists are cached per variable. */
  resolveOptions?: (variable: DashboardVariable) => Promise<string[]>;
  /** Batch 2: show quick presets on date_range controls. */
  dateRangePresets?: boolean;
}) {
  const { t } = useTranslation();
  const hasManagement =
    Boolean(onEditVariable) || Boolean(onManageBindings) || Boolean(onDeleteVariable);
  const [values, setValues] = React.useState<Record<string, unknown>>(() => {
    const init: Record<string, unknown> = {};
    for (const v of variables) init[v.name] = defaultFor(v);
    return init;
  });
  const textDebounce = React.useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  // Batch 2: server-resolved dropdown options for dimension_filters that
  // carry no static list. Cached per variable id; failures fall back to the
  // legacy free-text input (same as no resolveOptions at all).
  const [remoteOptions, setRemoteOptions] = React.useState<Record<string, string[]>>({});
  const [remoteLoading, setRemoteLoading] = React.useState<Record<string, boolean>>({});
  React.useEffect(() => {
    if (!resolveOptions) return;
    let cancelled = false;
    for (const v of variables) {
      if (
        v.type !== 'dimension_filter' ||
        v.config.options?.length ||
        remoteOptions[v.id] !== undefined ||
        remoteLoading[v.id]
      ) {
        continue;
      }
      setRemoteLoading((prev) => ({ ...prev, [v.id]: true }));
      resolveOptions(v).then(
        (options) => {
          if (cancelled) return;
          setRemoteOptions((prev) => ({ ...prev, [v.id]: options }));
          setRemoteLoading((prev) => ({ ...prev, [v.id]: false }));
          setValues((prev) => {
            if (prev[v.name] !== '' && prev[v.name] !== undefined) return prev;
            return { ...prev, [v.name]: options[0] ?? '' };
          });
        },
        () => {
          if (!cancelled) setRemoteLoading((prev) => ({ ...prev, [v.id]: false }));
        }
      );
    }
    return () => {
      cancelled = true;
    };
    // Intentionally keyed on the variable set + resolver identity only:
    // options are cached per id, never refetched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [variables, resolveOptions]);

  // Keep defaults in sync when the variable set changes.
  React.useEffect(() => {
    setValues((prev) => {
      const next: Record<string, unknown> = {};
      for (const v of variables) next[v.name] = v.name in prev ? prev[v.name] : defaultFor(v);
      return next;
    });
  }, [variables]);

  const fire = React.useCallback(
    (variable: DashboardVariable, value: unknown) => {
      setValues((prev) => ({ ...prev, [variable.name]: value }));
      onApply(variable, value);
    },
    [onApply]
  );

  if (variables.length === 0) return null;

  return (
    <div className='border-border/60 bg-card flex flex-wrap items-end gap-x-5 gap-y-3 rounded-xl border px-4 py-3'>
      <span className='text-muted-foreground text-xs font-medium'>{t('dashboard.filters')}</span>
      {variables.map((variable) => {
        const pending = pendingNames.has(variable.name);
        const current = values[variable.name];
        return (
          <div key={variable.id} className='flex flex-col gap-1'>
            <div className='flex items-center gap-1'>
              <span className='text-muted-foreground text-xs font-medium'>{variable.name}</span>
              {hasManagement ? (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        type='button'
                        variant='ghost'
                        size='icon'
                        className='size-6'
                        aria-label={t('dashboard.manageFilter', { name: variable.name })}
                      />
                    }
                  >
                    <Icons.dots className='size-3.5' />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align='start' side='bottom' sideOffset={4}>
                    {onEditVariable ? (
                      <DropdownMenuItem onClick={() => onEditVariable(variable)}>
                        <Icons.edit className='size-3.5' /> {t('dashboard.edit')}
                      </DropdownMenuItem>
                    ) : null}
                    {onManageBindings ? (
                      <DropdownMenuItem onClick={() => onManageBindings(variable)}>
                        <Icons.settings className='size-3.5' /> {t('dashboard.manageBindings')}
                      </DropdownMenuItem>
                    ) : null}
                    {onEditVariable || onManageBindings ? <DropdownMenuSeparator /> : null}
                    {onDeleteVariable ? (
                      <DropdownMenuItem
                        className='text-destructive focus:text-destructive'
                        onClick={() => onDeleteVariable(variable)}
                      >
                        <Icons.trash className='size-3.5' /> {t('dashboard.delete')}
                      </DropdownMenuItem>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </div>
            {variable.type === 'date_range' ? (
              <DateRangeControl
                value={(current as { from: string; to: string }) ?? { from: '', to: '' }}
                disabled={pending}
                showPresets={dateRangePresets}
                onChange={(range) => fire(variable, range)}
              />
            ) : variable.type === 'dimension_filter' &&
              (variable.config.options?.length ?? remoteOptions[variable.id]?.length ?? 0) > 0 ? (
              <Select
                value={String(current ?? '')}
                disabled={pending || Boolean(remoteLoading[variable.id])}
                onValueChange={(value) => fire(variable, value)}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(variable.config.options ?? remoteOptions[variable.id] ?? []).map((opt) => (
                    <SelectItem key={opt} value={opt}>
                      {opt}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <TextControl
                value={String(current ?? '')}
                placeholder={
                  variable.type === 'dimension_filter'
                    ? (variable.config.dimension ?? 'value')
                    : 'value'
                }
                disabled={pending}
                onChange={(val) => {
                  if (variable.type === 'text') {
                    const existing = textDebounce.current[variable.name];
                    if (existing) clearTimeout(existing);
                    textDebounce.current[variable.name] = setTimeout(
                      () => fire(variable, val),
                      300
                    );
                  } else {
                    fire(variable, val);
                  }
                }}
              />
            )}
            {pending ? (
              <span className='text-muted-foreground text-dense'>{t('dashboard.applying')}</span>
            ) : null}
          </div>
        );
      })}
      {onAddFilter ? (
        <Button type='button' variant='outline' size='sm' className='ml-auto' onClick={onAddFilter}>
          <Icons.plusCircle className='size-3.5' /> {t('dashboard.addFilter')}
        </Button>
      ) : null}
    </div>
  );
}
