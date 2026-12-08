'use client';

// Shared manual create/edit form for a semantic model (Batch C).
//
// `ModelForm` is the presentational form; `ModelFormDialog` wraps it in the
// shared `Dialog` shell so the model detail page can open it inline (edit
// mode). The `/models/new` page renders `ModelForm` directly. Both modes POST
// or PATCH `/api/models`; the gateway forces `source: 'manual'`.
//
// Fields map 1:1 to `POST /api/models`:
//   - name / dataConnectionId / baseTable / primaryKey / timeColumn / dimensions
// `primaryKey` and `timeColumn` are optional; `dimensions` is a dynamic
// add/remove row editor (the most complex piece — kept local because no other
// console form currently ships a reusable rows editor).

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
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
import { listConnections } from '@/components/data-sources/connections';
import type { DataConnection } from '@/components/data-sources/types';

import { createModel, importTableColumns, updateModel } from '../api/service';
import type { ModelDetail, ModelDimension } from '../api/types';
import { userFacingError } from '@/lib/user-error';

interface DimensionRow {
  key: string;
  name: string;
  column: string;
  type: string;
  description: string;
}

const EMPTY_DIMENSION: DimensionRow = {
  key: '',
  name: '',
  column: '',
  type: '',
  description: ''
};

function newDimensionRow(): DimensionRow {
  return { ...EMPTY_DIMENSION, key: crypto.randomUUID() };
}

export interface ModelFormValues {
  name: string;
  dataConnectionId: string;
  baseTable: string;
  primaryKey: string;
  timeColumn: string;
  dimensions: DimensionRow[];
}

export function ModelForm({
  mode,
  modelId,
  initial,
  onCancel,
  onSaved
}: {
  mode: 'create' | 'edit';
  /** Required in edit mode (the model being patched). */
  modelId?: string;
  /** Prefill values (edit mode). */
  initial?: Partial<ModelFormValues>;
  onCancel?: () => void;
  onSaved: (model: ModelDetail) => void;
}) {
  const { t } = useTranslation();

  const connectionsQuery = useQuery({
    queryKey: ['data-connections', 'model-form'],
    queryFn: () => listConnections().catch(() => [] as DataConnection[])
  });
  const connections = connectionsQuery.data ?? [];

  const [name, setName] = React.useState(initial?.name ?? '');
  const [dataConnectionId, setDataConnectionId] = React.useState(initial?.dataConnectionId ?? '');
  const [baseTable, setBaseTable] = React.useState(initial?.baseTable ?? '');
  const [primaryKey, setPrimaryKey] = React.useState(initial?.primaryKey ?? '');
  const [timeColumn, setTimeColumn] = React.useState(initial?.timeColumn ?? '');
  const [dimensions, setDimensions] = React.useState<DimensionRow[]>(
    initial?.dimensions?.length ? initial.dimensions : [newDimensionRow()]
  );
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [submitError, setSubmitError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [importing, setImporting] = React.useState(false);
  const [importError, setImportError] = React.useState<string | null>(null);

  // Ingest flow ("从表加载列"): parse a plain `db[.schema].table` ref and
  // pull live columns from the connector metadata endpoint, appending any
  // not already present. SELECT/WITH expressions have nothing physical to
  // introspect — the button stays disabled with the base-table hint.
  function parseTableRef(): { database: string; table: string; schema?: string } | null {
    const parts = baseTable
      .trim()
      .split('.')
      .map((p) => p.trim().replace(/^["`](.*)["`]$/, '$1'))
      .filter(Boolean);
    if (parts.length < 2 || parts.length > 3) return null;
    if (parts.length === 2) return { database: parts[0], table: parts[1] };
    return { database: parts[0], schema: parts[1], table: parts[2] };
  }
  const tableRef = parseTableRef();

  async function handleImportColumns() {
    if (!tableRef || !dataConnectionId || importing) return;
    setImporting(true);
    setImportError(null);
    try {
      const columns = await importTableColumns({ connectionId: dataConnectionId, ...tableRef });
      if (columns.length === 0) {
        setImportError(t('model.importNoColumns'));
        return;
      }
      setDimensions((prev) => {
        const seen = new Set(prev.map((d) => d.column.trim()).filter(Boolean));
        const fresh = columns
          .filter((c) => !seen.has(c.column))
          .map((c) => ({
            key: crypto.randomUUID(),
            name: c.name,
            column: c.column,
            type: c.type,
            description: ''
          }));
        const merged = [...prev, ...fresh];
        // Drop the single placeholder row when real columns arrived.
        return merged.filter((d) => d.name.trim() || d.column.trim());
      });
    } catch (reason) {
      setImportError(userFacingError(reason, t('model.importFailed')));
    } finally {
      setImporting(false);
    }
  }

  function updateDimension(key: string, patch: Partial<DimensionRow>) {
    setDimensions((prev) => prev.map((row) => (row.key === key ? { ...row, ...patch } : row)));
    if (patch.name !== undefined || patch.column !== undefined) {
      setErrors((prev) => {
        const next = { ...prev };
        delete next.dimensions;
        return next;
      });
    }
  }

  function addDimension() {
    setDimensions((prev) => [...prev, newDimensionRow()]);
  }

  function removeDimension(key: string) {
    setDimensions((prev) => (prev.length > 1 ? prev.filter((row) => row.key !== key) : prev));
  }

  function validate(): boolean {
    const nextErrors: Record<string, string> = {};
    if (!name.trim()) nextErrors.name = t('model.nameRequired');
    if (!dataConnectionId) nextErrors.dataConnectionId = t('model.sourceRequired');
    if (!baseTable.trim()) nextErrors.baseTable = t('model.baseTableRequired');
    const hasDimension = dimensions.some((d) => d.name.trim() && d.column.trim());
    if (!hasDimension) {
      nextErrors.dimensions = t('model.dimensionRequired');
    }
    setErrors(nextErrors);
    return Object.keys(nextErrors).length === 0;
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setSubmitError(null);
    if (!validate()) return;
    if (mode === 'edit' && !modelId) return;

    const payloadDimensions: ModelDimension[] = dimensions
      .filter((d) => d.name.trim() && d.column.trim())
      .map((d) => ({
        name: d.name.trim(),
        column: d.column.trim(),
        ...(d.type.trim() ? { type: d.type.trim() } : {}),
        ...(d.description.trim() ? { description: d.description.trim() } : {})
      }));

    setSaving(true);
    try {
      const saved =
        mode === 'create'
          ? await createModel({
              name: name.trim(),
              dataConnectionId,
              baseTable: baseTable.trim(),
              primaryKey: primaryKey.trim() || undefined,
              timeColumn: timeColumn.trim() || undefined,
              dimensions: payloadDimensions
            })
          : await updateModel(modelId!, {
              name: name.trim(),
              baseTable: baseTable.trim(),
              primaryKey: primaryKey.trim() || undefined,
              timeColumn: timeColumn.trim() || undefined,
              dimensions: payloadDimensions
            });
      onSaved(saved);
    } catch (reason) {
      // Surface the gateway's own validation message (e.g. "base_table must be
      // a read-only SELECT or WITH query.") rather than a generic failure.
      setSubmitError(userFacingError(reason, t('model.saveFailed')));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form id='model-form' className='space-y-5' onSubmit={handleSubmit}>
      <div className='space-y-2'>
        <Label htmlFor='model-name'>{t('model.colName')}</Label>
        <Input
          id='model-name'
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t('model.namePlaceholder')}
          aria-invalid={Boolean(errors.name)}
        />
        {errors.name && <p className='text-destructive text-xs'>{errors.name}</p>}
      </div>

      <div className='space-y-2'>
        <Label htmlFor='model-connection'>{t('model.fieldDataSource')}</Label>
        <Select
          value={dataConnectionId}
          onValueChange={(value) => setDataConnectionId(value ?? '')}
          disabled={mode === 'edit'}
        >
          <SelectTrigger id='model-connection' aria-invalid={Boolean(errors.dataConnectionId)}>
            <SelectValue placeholder={t('model.selectSource')} />
          </SelectTrigger>
          <SelectContent>
            {connections.length === 0 ? (
              <SelectItem value='__none' disabled>
                {connectionsQuery.isLoading ? t('common.loading') : t('model.noSourcesAvailable')}
              </SelectItem>
            ) : (
              connections.map((conn) => (
                <SelectItem key={conn.id} value={conn.id}>
                  {conn.name}
                </SelectItem>
              ))
            )}
          </SelectContent>
        </Select>
        {mode === 'edit' ? (
          <p className='text-muted-foreground text-xs'>{t('model.sourceFixedHint')}</p>
        ) : null}
        {errors.dataConnectionId && (
          <p className='text-destructive text-xs'>{errors.dataConnectionId}</p>
        )}
      </div>

      <div className='space-y-2'>
        <Label htmlFor='model-base-table'>{t('model.fieldBaseTable')}</Label>
        <Input
          id='model-base-table'
          className='font-mono text-xs'
          value={baseTable}
          onChange={(e) => setBaseTable(e.target.value)}
          placeholder={t('model.sqlPlaceholder')}
          aria-invalid={Boolean(errors.baseTable)}
        />
        <p className='text-muted-foreground text-xs'>{t('model.baseTableHint')}</p>
        {errors.baseTable && <p className='text-destructive text-xs'>{errors.baseTable}</p>}
        <div className='flex items-center gap-2'>
          <Button
            type='button'
            variant='outline'
            size='sm'
            onClick={() => void handleImportColumns()}
            disabled={!tableRef || !dataConnectionId || importing}
            title={!tableRef ? t('model.importNeedsTable') : undefined}
          >
            {importing && <Icons.spinner className='size-3.5 animate-spin' />}
            {t('model.importColumns')}
          </Button>
          {importError && <p className='text-destructive text-xs'>{importError}</p>}
        </div>
      </div>

      <div className='grid grid-cols-1 gap-4 sm:grid-cols-2'>
        <div className='space-y-2'>
          <Label htmlFor='model-primary-key'>{t('model.fieldPrimaryKey')}</Label>
          <Input
            id='model-primary-key'
            className='font-mono text-xs'
            value={primaryKey}
            onChange={(e) => setPrimaryKey(e.target.value)}
            placeholder={t('model.primaryKeyPlaceholder')}
          />
        </div>
        <div className='space-y-2'>
          <Label htmlFor='model-time-column'>{t('model.fieldTimeColumn')}</Label>
          <Input
            id='model-time-column'
            className='font-mono text-xs'
            value={timeColumn}
            onChange={(e) => setTimeColumn(e.target.value)}
            placeholder={t('model.timeColumnPlaceholder')}
          />
        </div>
      </div>

      <DimensionsEditor
        dimensions={dimensions}
        errors={errors}
        onUpdate={updateDimension}
        onAdd={addDimension}
        onRemove={removeDimension}
      />

      {submitError && (
        <p className='text-destructive rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm'>
          {submitError}
        </p>
      )}

      <div className='flex items-center justify-end gap-2 pt-1'>
        {onCancel && (
          <Button type='button' variant='outline' onClick={onCancel} disabled={saving}>
            {t('common.cancel')}
          </Button>
        )}
        <Button type='submit' isLoading={saving}>
          {mode === 'create' ? (
            <>
              <Icons.add /> {t('model.createModel')}
            </>
          ) : (
            t('common.saveChanges')
          )}
        </Button>
      </div>
    </form>
  );
}

/** Dynamic add/remove rows editor for model dimensions. Kept local because no
 * other console form currently ships a reusable rows editor; if a second form
 * grows the same need, promote this to a shared UI component. */
function DimensionsEditor({
  dimensions,
  errors,
  onUpdate,
  onAdd,
  onRemove
}: {
  dimensions: DimensionRow[];
  errors: Record<string, string>;
  onUpdate: (key: string, patch: Partial<DimensionRow>) => void;
  onAdd: () => void;
  onRemove: (key: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className='space-y-2'>
      <div className='flex items-center justify-between'>
        <Label>{t('model.dimensions')}</Label>
        <span className='text-muted-foreground text-xs'>{dimensions.length}</span>
      </div>
      <div className='space-y-2'>
        {dimensions.map((row, index) => (
          <div key={row.key} className='rounded-md border border-border/60 p-3'>
            <div className='flex items-center gap-2'>
              <span className='text-muted-foreground text-xs font-medium tracking-[0.1em] uppercase'>
                #{index + 1}
              </span>
              <div className='flex-1' />
              <button
                type='button'
                onClick={() => onRemove(row.key)}
                disabled={dimensions.length <= 1}
                aria-label={t('model.removeDimension')}
                className='text-muted-foreground hover:text-destructive inline-flex size-7 items-center justify-center rounded-md transition-colors disabled:pointer-events-none disabled:opacity-40'
              >
                <Icons.trash className='size-3.5' />
              </button>
            </div>
            <div className='mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2'>
              <div className='space-y-1'>
                <Label className='text-muted-foreground text-xs font-normal'>
                  {t('model.dimName')}
                </Label>
                <Input
                  value={row.name}
                  onChange={(e) => onUpdate(row.key, { name: e.target.value })}
                  placeholder={t('model.dimNamePlaceholder')}
                  className='h-8'
                />
              </div>
              <div className='space-y-1'>
                <Label className='text-muted-foreground text-xs font-normal'>
                  {t('model.dimColumn')}
                </Label>
                <Input
                  value={row.column}
                  onChange={(e) => onUpdate(row.key, { column: e.target.value })}
                  placeholder={t('model.dimColumnPlaceholder')}
                  className='font-mono text-xs'
                />
              </div>
              <div className='space-y-1'>
                <Label className='text-muted-foreground text-xs font-normal'>
                  {t('model.dimType')} <span className='opacity-60'>{t('model.optional')}</span>
                </Label>
                <Input
                  value={row.type}
                  onChange={(e) => onUpdate(row.key, { type: e.target.value })}
                  placeholder={t('model.dimTypePlaceholder')}
                  className='h-8'
                />
              </div>
              <div className='space-y-1'>
                <Label className='text-muted-foreground text-xs font-normal'>
                  {t('model.dimDescription')}{' '}
                  <span className='opacity-60'>{t('model.optional')}</span>
                </Label>
                <Input
                  value={row.description}
                  onChange={(e) => onUpdate(row.key, { description: e.target.value })}
                  placeholder={t('model.dimDescPlaceholder')}
                  className='h-8'
                />
              </div>
            </div>
          </div>
        ))}
      </div>
      {errors.dimensions && <p className='text-destructive text-xs'>{errors.dimensions}</p>}
      <Button type='button' variant='outline' size='sm' onClick={onAdd} className='w-full'>
        <Icons.add /> {t('model.addDimension')}
      </Button>
    </div>
  );
}

/**
 * Dialog wrapper for editing a model in place (model detail page). Create mode
 * renders `ModelForm` directly on the `/models/new` page instead.
 */
export function ModelFormDialog({
  open,
  onOpenChange,
  model,
  onSaved
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  model: ModelDetail;
  onSaved: (model: ModelDetail) => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-w-2xl max-h-[90vh] overflow-y-auto'>
        <DialogHeader>
          <DialogTitle>{t('model.editModel')}</DialogTitle>
          <DialogDescription>{t('model.editModelDesc', { name: model.name })}</DialogDescription>
        </DialogHeader>
        {/* key remounts the form on every open (and on model switch):
            ModelForm reads `initial` into useState on mount only, so without
            this a cancelled edit (or a refetch that landed while closed)
            would still be showing next time the dialog opens. Keyed on
            model.id + open flag only -- NOT on the model record -- so a
            background refetch while editing never wipes in-progress input. */}
        <ModelForm
          key={`${model.id}:${open}`}
          mode='edit'
          modelId={model.id}
          initial={{
            name: model.name,
            dataConnectionId: model.dataConnectionId,
            baseTable: model.baseTable,
            primaryKey: model.primaryKey ?? '',
            timeColumn: model.timeColumn ?? '',
            dimensions: model.dimensions.map((d) => ({
              key: crypto.randomUUID(),
              name: d.name,
              column: d.column,
              type: d.type ?? '',
              description: d.description ?? ''
            }))
          }}
          onCancel={() => onOpenChange(false)}
          onSaved={(saved) => {
            onOpenChange(false);
            onSaved(saved);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
