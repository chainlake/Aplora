'use client';

import * as React from 'react';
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

import { createRelationship, updateRelationship } from '../api/service';
import type {
  CrossFilterDirection,
  ModelRelationship,
  ModelSummary,
  RelationshipCardinality
} from '../api/types';
import { inferCardinality } from '../utils/model-graph';
import { userFacingError } from '@/lib/user-error';

const CARDINALITIES: RelationshipCardinality[] = [
  'many_to_one',
  'one_to_many',
  'one_to_one',
  'many_to_many'
];

const CROSS_FILTERS: CrossFilterDirection[] = ['single', 'both'];

/** One ordered source/target column pair. Composite keys use several rows. */
interface ColumnPair {
  id: string;
  source: string;
  target: string;
}

export interface RelationshipDialogInitial {
  sourceModelId?: string;
  sourceColumn?: string;
  targetModelId?: string;
  targetColumn?: string;
  relationship?: ModelRelationship;
}

export function RelationshipDialog({
  open,
  onOpenChange,
  models,
  initial,
  onSaved
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  models: ModelSummary[];
  initial?: RelationshipDialogInitial;
  onSaved: (relationship: ModelRelationship) => void;
}) {
  const { t } = useTranslation();
  const editing = initial?.relationship;
  const pairSequence = React.useRef(0);
  const [sourceModelId, setSourceModelId] = React.useState('');
  const [targetModelId, setTargetModelId] = React.useState('');
  const [pairs, setPairs] = React.useState<ColumnPair[]>([]);
  const [cardinality, setCardinality] = React.useState<RelationshipCardinality>('many_to_one');
  const [cardinalityTouched, setCardinalityTouched] = React.useState(false);
  const [crossFilterDirection, setCrossFilterDirection] =
    React.useState<CrossFilterDirection>('single');
  const [isActive, setIsActive] = React.useState(true);
  const [name, setName] = React.useState('');
  const [description, setDescription] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  function makePair(source = '', target = ''): ColumnPair {
    pairSequence.current += 1;
    return { id: `pair-${pairSequence.current}`, source, target };
  }

  React.useEffect(() => {
    if (!open) return;
    const relationship = initial?.relationship;
    setSourceModelId(relationship?.sourceModelId ?? initial?.sourceModelId ?? '');
    setTargetModelId(relationship?.targetModelId ?? initial?.targetModelId ?? '');
    if (relationship) {
      const existing = relationship.sourceColumns.map((source, index) =>
        makePair(source, relationship.targetColumns[index] ?? '')
      );
      setPairs(existing.length > 0 ? existing : [makePair()]);
    } else if (initial?.sourceColumn || initial?.targetColumn) {
      setPairs([makePair(initial?.sourceColumn ?? '', initial?.targetColumn ?? '')]);
    } else {
      setPairs([makePair()]);
    }
    setCardinality(relationship?.cardinality ?? 'many_to_one');
    setCardinalityTouched(Boolean(relationship));
    setCrossFilterDirection(relationship?.crossFilterDirection ?? 'single');
    setIsActive(relationship?.isActive ?? true);
    setName(relationship?.name ?? '');
    setDescription(relationship?.description ?? '');
    setError(null);
    setSaving(false);
  }, [open, initial]);

  const sourceModel = models.find((model) => model.id === sourceModelId);
  const targetModel = models.find((model) => model.id === targetModelId);
  const sourceModelColumns = sourceModel?.dimensions ?? [];
  const targetModelColumns = targetModel?.dimensions ?? [];
  const firstSource = pairs[0]?.source ?? '';
  const firstTarget = pairs[0]?.target ?? '';

  React.useEffect(() => {
    if (cardinalityTouched || !sourceModel || !targetModel || !firstSource || !firstTarget) {
      return;
    }
    setCardinality(inferCardinality(sourceModel, targetModel, firstSource, firstTarget));
  }, [cardinalityTouched, sourceModel, targetModel, firstSource, firstTarget]);

  function changeSourceModel(value: string) {
    setSourceModelId(value);
    setPairs([makePair()]);
    if (value === targetModelId) setTargetModelId('');
    setError(null);
  }

  function changeTargetModel(value: string) {
    setTargetModelId(value);
    setPairs([makePair()]);
    setError(null);
  }

  function updatePair(id: string, side: 'source' | 'target', value: string) {
    setPairs((current) =>
      current.map((pair) => (pair.id === id ? { ...pair, [side]: value } : pair))
    );
    setError(null);
  }

  function addPair() {
    setPairs((current) => [...current, makePair()]);
  }

  function removePair(id: string) {
    setPairs((current) =>
      current.length === 1 ? current : current.filter((pair) => pair.id !== id)
    );
    setError(null);
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    if (!sourceModelId || !targetModelId) {
      setError(t('model.canvas.relationshipModelsRequired'));
      return;
    }
    if (sourceModelId === targetModelId) {
      setError(t('model.canvas.relationshipSelf'));
      return;
    }
    if (pairs.every((pair) => !pair.source && !pair.target)) {
      setError(t('model.canvas.relationshipColumnsRequired'));
      return;
    }
    if (pairs.some((pair) => !pair.source || !pair.target)) {
      setError(t('model.canvas.relationshipPairsIncomplete'));
      return;
    }
    const seenSources = new Set<string>();
    const seenTargets = new Set<string>();
    for (const pair of pairs) {
      if (seenSources.has(pair.source) || seenTargets.has(pair.target)) {
        setError(t('model.canvas.relationshipPairsDuplicate'));
        return;
      }
      seenSources.add(pair.source);
      seenTargets.add(pair.target);
    }
    setSaving(true);
    try {
      const payload = {
        sourceModelId,
        targetModelId,
        sourceColumns: pairs.map((pair) => pair.source),
        targetColumns: pairs.map((pair) => pair.target),
        cardinality,
        crossFilterDirection,
        isActive,
        name: name.trim() || undefined,
        description: description.trim() || undefined
      };
      const saved = editing
        ? await updateRelationship(editing.id, payload)
        : await createRelationship(payload);
      onSaved(saved);
    } catch (reason) {
      setError(userFacingError(reason, t('model.canvas.relationshipSaveFailed')));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-h-[90vh] max-w-lg overflow-y-auto'>
        <DialogHeader>
          <DialogTitle>
            {editing ? t('model.canvas.editRelationship') : t('model.canvas.newRelationship')}
          </DialogTitle>
          <DialogDescription>{t('model.canvas.relationshipDialogDesc')}</DialogDescription>
        </DialogHeader>
        <form className='space-y-4' onSubmit={handleSubmit}>
          <div className='grid grid-cols-2 gap-3'>
            <div className='space-y-1.5'>
              <Label>{t('model.canvas.relationshipFromModel')}</Label>
              <Select
                value={sourceModelId}
                onValueChange={(value) => changeSourceModel(value ?? '')}
              >
                <SelectTrigger aria-label={t('model.canvas.relationshipFromModel')}>
                  <SelectValue placeholder={t('model.canvas.selectModel')}>
                    {sourceModel?.name}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {models.map((model) => (
                    <SelectItem key={model.id} value={model.id}>
                      {model.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className='space-y-1.5'>
              <Label>{t('model.canvas.relationshipToModel')}</Label>
              <Select
                value={targetModelId}
                onValueChange={(value) => changeTargetModel(value ?? '')}
              >
                <SelectTrigger aria-label={t('model.canvas.relationshipToModel')}>
                  <SelectValue placeholder={t('model.canvas.selectModel')}>
                    {targetModel?.name}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {models
                    .filter((model) => model.id !== sourceModelId)
                    .map((model) => (
                      <SelectItem key={model.id} value={model.id}>
                        {model.name}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className='space-y-2'>
            <div className='flex items-center justify-between gap-2'>
              <Label>{t('model.canvas.relationshipColumnPairs')}</Label>
              <Button
                type='button'
                variant='outline'
                size='sm'
                onClick={addPair}
                disabled={!sourceModel || !targetModel}
              >
                <Icons.add className='size-3.5' />
                {t('model.canvas.addColumnPair')}
              </Button>
            </div>
            <div className='grid grid-cols-[1fr_1fr_auto] gap-2'>
              <Label>{t('model.canvas.relationshipFromColumn')}</Label>
              <Label>{t('model.canvas.relationshipToColumn')}</Label>
              <span />
            </div>
            <div className='space-y-2'>
              {pairs.map((pair, index) => (
                <div key={pair.id} className='grid grid-cols-[1fr_1fr_auto] items-center gap-2'>
                  <Select
                    value={pair.source}
                    onValueChange={(value) => updatePair(pair.id, 'source', value ?? '')}
                  >
                    <SelectTrigger
                      disabled={!sourceModel}
                      aria-label={t('model.canvas.relationshipFromColumnPair', {
                        index: index + 1
                      })}
                    >
                      <SelectValue placeholder={t('model.canvas.selectColumn')}>
                        {pair.source || undefined}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {sourceModelColumns.map((column) => (
                        <SelectItem key={column.name} value={column.name}>
                          {column.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Select
                    value={pair.target}
                    onValueChange={(value) => updatePair(pair.id, 'target', value ?? '')}
                  >
                    <SelectTrigger
                      disabled={!targetModel}
                      aria-label={t('model.canvas.relationshipToColumnPair', {
                        index: index + 1
                      })}
                    >
                      <SelectValue placeholder={t('model.canvas.selectColumn')}>
                        {pair.target || undefined}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {targetModelColumns.map((column) => (
                        <SelectItem key={column.name} value={column.name}>
                          {column.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button
                    type='button'
                    variant='ghost'
                    size='sm'
                    className='px-2'
                    onClick={() => removePair(pair.id)}
                    disabled={pairs.length === 1}
                    aria-label={t('model.canvas.removeColumnPair')}
                  >
                    <Icons.trash className='size-3.5' />
                  </Button>
                </div>
              ))}
            </div>
            <p className='text-muted-foreground text-dense'>
              {t('model.canvas.relationshipCompositeHint')}
            </p>
          </div>

          <div className='grid grid-cols-2 gap-3'>
            <div className='space-y-1.5'>
              <Label>{t('model.canvas.cardinality')}</Label>
              <Select
                value={cardinality}
                onValueChange={(value) => {
                  setCardinality(value as RelationshipCardinality);
                  setCardinalityTouched(true);
                }}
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
              {cardinality === 'many_to_many' ? (
                <p className='text-destructive text-dense'>{t('model.canvas.manyToManyWarning')}</p>
              ) : null}
            </div>
            <div className='space-y-1.5'>
              <Label>{t('model.canvas.crossFilter')}</Label>
              <Select
                value={crossFilterDirection}
                onValueChange={(value) => setCrossFilterDirection(value as CrossFilterDirection)}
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
              <p className='text-muted-foreground text-dense'>
                {t('model.canvas.crossFilterHint')}
              </p>
            </div>
          </div>

          <div className='border-border/60 flex items-center justify-between gap-4 rounded-md border px-3 py-2'>
            <div>
              <p className='text-xs font-medium'>{t('model.canvas.active')}</p>
              <p className='text-muted-foreground text-dense'>{t('model.canvas.activeHint')}</p>
            </div>
            <Switch checked={isActive} onCheckedChange={setIsActive} />
          </div>

          <div className='space-y-1.5'>
            <Label>
              {t('model.canvas.relationshipName')}{' '}
              <span className='text-muted-foreground font-normal'>
                {t('model.canvas.optional')}
              </span>
            </Label>
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t('model.canvas.relationshipNamePlaceholder')}
              className='font-mono text-xs'
            />
            <p className='text-muted-foreground text-dense'>
              {t('model.canvas.relationshipNameHint')}
            </p>
          </div>

          <div className='space-y-1.5'>
            <Label>{t('model.canvas.description')}</Label>
            <Textarea
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder={t('model.canvas.descriptionPlaceholder')}
              className='min-h-16 text-xs'
            />
          </div>

          {error ? (
            <p className='border-destructive/30 bg-destructive/5 text-destructive rounded-md border px-3 py-2 text-xs'>
              {error}
            </p>
          ) : null}

          <DialogFooter>
            <Button type='button' variant='outline' onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button type='submit' isLoading={saving}>
              {editing ? t('common.saveChanges') : t('model.canvas.createRelationship')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
