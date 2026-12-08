'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { Icons } from '@/components/icons';

import { updateRelationship } from '../api/service';
import type {
  CrossFilterDirection,
  Metric,
  ModelRelationship,
  ModelSummary,
  RelationshipCardinality
} from '../api/types';
import { ModelSourceBadge } from './model-source-badge';
import { formatMetricExpression, relationshipLabel } from '../utils/model-graph';
import { userFacingError } from '@/lib/user-error';

const CARDINALITIES: RelationshipCardinality[] = [
  'many_to_one',
  'one_to_many',
  'one_to_one',
  'many_to_many'
];
const CROSS_FILTERS: CrossFilterDirection[] = ['single', 'both'];

export type CanvasSelection =
  | { kind: 'model'; modelId: string; column?: string }
  | { kind: 'relationship'; relationshipId: string }
  | null;

export function ModelPropertiesPanel({
  selection,
  models,
  metricsByModel,
  relationships,
  onClose,
  onOpenModel,
  onEditModel,
  onAddMeasure,
  onDeleteModel,
  onRelationshipSaved,
  onDeleteRelationship
}: {
  selection: CanvasSelection;
  models: ModelSummary[];
  metricsByModel: Map<string, Metric[]>;
  relationships: ModelRelationship[];
  onClose: () => void;
  onOpenModel: (model: ModelSummary) => void;
  onEditModel: (model: ModelSummary) => void;
  onAddMeasure: (model: ModelSummary) => void;
  onDeleteModel: (model: ModelSummary) => void;
  onRelationshipSaved: (relationship: ModelRelationship) => void;
  onDeleteRelationship: (relationship: ModelRelationship) => void;
}) {
  const { t } = useTranslation();
  const model =
    selection?.kind === 'model'
      ? (models.find((entry) => entry.id === selection.modelId) ?? null)
      : null;
  const relationship =
    selection?.kind === 'relationship'
      ? (relationships.find((entry) => entry.id === selection.relationshipId) ?? null)
      : null;

  return (
    <aside className='border-border bg-card hidden w-80 shrink-0 flex-col border-l xl:flex'>
      <div className='border-border flex items-start gap-2 border-b px-3 py-2.5'>
        <div className='min-w-0 flex-1'>
          <p className='text-muted-foreground text-dense font-semibold tracking-[0.12em] uppercase'>
            {relationship ? t('model.canvas.relationship') : t('model.canvas.model')}
          </p>
          <h2 className='mt-0.5 truncate text-sm font-semibold'>
            {relationship ? relationship.name : (model?.name ?? t('model.canvas.nothingSelected'))}
          </h2>
        </div>
        <button
          type='button'
          className='text-muted-foreground hover:bg-accent hover:text-accent-foreground grid size-7 place-items-center rounded-md'
          aria-label={t('model.canvas.closePanel')}
          onClick={onClose}
        >
          <Icons.close className='size-3.5' />
        </button>
      </div>

      {relationship ? (
        <RelationshipForm
          key={`${relationship.id}:${relationship.updatedAt}`}
          relationship={relationship}
          onSaved={onRelationshipSaved}
          onDelete={onDeleteRelationship}
        />
      ) : model ? (
        <ModelSummaryPanel
          model={model}
          metrics={metricsByModel.get(model.id) ?? []}
          selectedColumn={selection?.kind === 'model' ? selection.column : undefined}
          onOpen={() => onOpenModel(model)}
          onEdit={() => onEditModel(model)}
          onAddMeasure={() => onAddMeasure(model)}
          onDelete={() => onDeleteModel(model)}
        />
      ) : (
        <div className='text-muted-foreground flex flex-1 flex-col items-center justify-center gap-1 p-6 text-center text-xs'>
          <Icons.box className='size-6 opacity-50' />
          {t('model.canvas.selectHint')}
        </div>
      )}
    </aside>
  );
}

function ModelSummaryPanel({
  model,
  metrics,
  selectedColumn,
  onOpen,
  onEdit,
  onAddMeasure,
  onDelete
}: {
  model: ModelSummary;
  metrics: Metric[];
  selectedColumn?: string;
  onOpen: () => void;
  onEdit: () => void;
  onAddMeasure: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const canMutate = model.canMutate !== false;
  return (
    <div className='min-h-0 flex-1 space-y-3 overflow-auto p-3'>
      <div className='flex items-center gap-2'>
        <ModelSourceBadge source={model.source} />
        <Badge variant='outline'>
          {model.baseTableKind === 'query'
            ? t('model.canvas.kindQuery')
            : t('model.canvas.kindTable')}
        </Badge>
      </div>
      <div>
        <p className='text-muted-foreground text-dense font-semibold tracking-[0.12em] uppercase'>
          {t('model.canvas.baseTable')}
        </p>
        <p className='mt-1 break-all font-mono text-xs'>{model.baseTable}</p>
      </div>
      <div className='grid grid-cols-2 gap-2'>
        <Stat label={t('model.canvas.columns')} value={model.dimensions.length} />
        <Stat label={t('model.canvas.measures')} value={metrics.length} />
      </div>
      {selectedColumn ? (
        <div className='border-primary/25 bg-primary/5 rounded-md border px-2.5 py-2'>
          <p className='text-muted-foreground text-dense font-semibold tracking-[0.12em] uppercase'>
            {t('model.canvas.selectedColumn')}
          </p>
          <p className='mt-0.5 font-mono text-xs'>{selectedColumn}</p>
        </div>
      ) : null}
      <div>
        <p className='text-muted-foreground mb-1 text-dense font-semibold tracking-[0.12em] uppercase'>
          {t('model.canvas.measures')}
        </p>
        {metrics.length === 0 ? (
          <p className='text-muted-foreground text-xs'>{t('model.canvas.noMeasures')}</p>
        ) : (
          <div className='space-y-1'>
            {metrics.slice(0, 8).map((metric) => (
              <div key={metric.id} className='flex items-center gap-2 text-xs'>
                <span className='bg-secondary text-secondary-foreground grid size-4 shrink-0 place-items-center rounded-sm font-mono text-dense font-semibold'>
                  {metric.formula ? 'fx' : 'Σ'}
                </span>
                <span className='min-w-0 flex-1 truncate'>{metric.name}</span>
                <span className='text-muted-foreground max-w-[50%] truncate font-mono text-dense'>
                  {formatMetricExpression(metric)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className='flex flex-wrap gap-2 pt-1'>
        <Button type='button' size='sm' variant='outline' onClick={onOpen}>
          {t('model.canvas.openModel')}
        </Button>
        {canMutate ? (
          <>
            <Button type='button' size='sm' variant='outline' onClick={onEdit}>
              {t('model.canvas.editModel')}
            </Button>
            <Button type='button' size='sm' variant='outline' onClick={onAddMeasure}>
              {t('model.canvas.addMeasure')}
            </Button>
            <Button type='button' size='sm' variant='outline' onClick={onDelete}>
              {t('model.canvas.deleteModel')}
            </Button>
          </>
        ) : null}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className='border-border/60 rounded-md border px-2.5 py-2'>
      <p className='text-muted-foreground text-dense font-semibold tracking-[0.12em] uppercase'>
        {label}
      </p>
      <p className='mt-0.5 text-base font-semibold tabular-nums'>{value}</p>
    </div>
  );
}

function RelationshipForm({
  relationship,
  onSaved,
  onDelete
}: {
  relationship: ModelRelationship;
  onSaved: (relationship: ModelRelationship) => void;
  onDelete: (relationship: ModelRelationship) => void;
}) {
  const { t } = useTranslation();
  const [cardinality, setCardinality] = React.useState<RelationshipCardinality>(
    relationship.cardinality
  );
  const [crossFilterDirection, setCrossFilterDirection] = React.useState<CrossFilterDirection>(
    relationship.crossFilterDirection
  );
  const [isActive, setIsActive] = React.useState(relationship.isActive);
  const [name, setName] = React.useState(relationship.name);
  const [description, setDescription] = React.useState(relationship.description ?? '');
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const canMutate = relationship.canMutate;

  async function save() {
    if (!canMutate) return;
    setSaving(true);
    setError(null);
    try {
      const saved = await updateRelationship(relationship.id, {
        cardinality,
        crossFilterDirection,
        isActive,
        name: name.trim() || undefined,
        description: description.trim() || null
      });
      onSaved(saved);
    } catch (reason) {
      setError(userFacingError(reason, t('model.canvas.relationshipSaveFailed')));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className='min-h-0 flex-1 space-y-3 overflow-auto p-3'>
      <div className='flex items-center gap-2'>
        <ModelSourceBadge source={relationship.source} />
        <span className='text-muted-foreground text-dense'>
          {relationship.isActive ? t('model.canvas.active') : t('model.canvas.inactive')}
        </span>
      </div>
      <div className='space-y-1'>
        <p className='text-muted-foreground text-dense font-semibold tracking-[0.12em] uppercase'>
          {t('model.canvas.relationshipPath')}
        </p>
        <p className='text-xs font-medium'>{relationshipLabel(relationship)}</p>
        <p className='text-muted-foreground font-mono text-dense'>
          {relationship.sourceColumns.join(', ')} = {relationship.targetColumns.join(', ')}
        </p>
      </div>

      <div className='space-y-1.5'>
        <Label>{t('model.canvas.cardinality')}</Label>
        <Select
          value={cardinality}
          onValueChange={(value) => setCardinality(value as RelationshipCardinality)}
          disabled={!canMutate}
        >
          <SelectTrigger>
            <SelectValue>{t(`model.canvas.cardinality_${cardinality}`)}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {CARDINALITIES.map((value) => (
              <SelectItem key={value} value={value}>
                {t(`model.canvas.cardinality_${value}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className='space-y-1.5'>
        <Label>{t('model.canvas.crossFilter')}</Label>
        <Select
          value={crossFilterDirection}
          onValueChange={(value) => setCrossFilterDirection(value as CrossFilterDirection)}
          disabled={!canMutate}
        >
          <SelectTrigger>
            <SelectValue>{t(`model.canvas.crossFilter_${crossFilterDirection}`)}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {CROSS_FILTERS.map((value) => (
              <SelectItem key={value} value={value}>
                {t(`model.canvas.crossFilter_${value}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className='text-muted-foreground text-dense'>{t('model.canvas.crossFilterHint')}</p>
      </div>

      <div className='border-border/60 flex items-center justify-between gap-3 border-y py-2'>
        <div>
          <p className='text-xs font-medium'>{t('model.canvas.active')}</p>
          <p className='text-muted-foreground text-dense'>{t('model.canvas.activeHint')}</p>
        </div>
        <Switch checked={isActive} onCheckedChange={setIsActive} disabled={!canMutate} />
      </div>

      <div className='space-y-1.5'>
        <Label>{t('model.canvas.relationshipName')}</Label>
        <Input
          value={name}
          onChange={(event) => setName(event.target.value)}
          className='font-mono text-xs'
          disabled={!canMutate}
        />
      </div>

      <div className='space-y-1.5'>
        <Label>{t('model.canvas.description')}</Label>
        <Textarea
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          className='min-h-16 text-xs'
          disabled={!canMutate}
        />
      </div>

      {error ? (
        <p className='border-destructive/30 bg-destructive/5 text-destructive rounded-md border px-2.5 py-2 text-xs'>
          {error}
        </p>
      ) : null}

      <div className='flex items-center justify-between gap-2 pt-1'>
        {canMutate ? (
          <Button type='button' size='sm' variant='outline' onClick={() => onDelete(relationship)}>
            {t('model.canvas.deleteRelationship')}
          </Button>
        ) : (
          <span />
        )}
        {canMutate ? (
          <Button type='button' size='sm' isLoading={saving} onClick={() => void save()}>
            {t('common.saveChanges')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
