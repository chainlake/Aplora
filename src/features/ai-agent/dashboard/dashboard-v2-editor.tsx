'use client';

// DashboardSpec v2 editor (Batch 3b).
//
// Workspace-only editing surface for stored v2 dashboards: drag/resize via
// react-grid-layout, add/edit text/stat/chart cards (chart cards bind an
// existing chart asset), tab + filter managers, undo/redo, localStorage
// drafts, and a single PATCH save. Every mutation goes through `applyOps`
// so the spec is schema-valid after each step and undo is exact.
import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import GridLayout, { type Layout } from 'react-grid-layout';
import { WidthProvider } from 'react-grid-layout';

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
import { Textarea } from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { Checkbox } from '@/components/ui/checkbox';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Icons } from '@/components/icons';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { AiMarkdown } from '../components/ai-markdown';
import { saveDashboardSpec } from '@/features/dashboards/api/service';
import { listCharts } from '@/features/dashboards/api/charts-service';
import {
  DashboardSpecV2Schema,
  type DashboardCard,
  type DashboardFilter,
  type DashboardFilterType,
  type DashboardSpecV2
} from './spec-v2';
import { applyOps, type PatchOp } from './spec-ops';
import { ChartCardView, RefChartCard, StatCardView } from './v2-card';
import { userFacingError } from '@/lib/user-error';

const EditableGridLayout = WidthProvider(GridLayout);

const GRID_COLS = 12;
const GRID_ROW_HEIGHT = 34;

function draftKey(dashboardId: string): string {
  return `chainlake:v2-editor-draft:${dashboardId}`;
}

function loadDraft(dashboardId: string): DashboardSpecV2 | null {
  try {
    const raw = window.localStorage.getItem(draftKey(dashboardId));
    if (!raw) return null;
    const parsed = DashboardSpecV2Schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function newId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

const VIZ_TYPES = [
  'bar',
  'horizontal_bar',
  'stacked_bar',
  'line',
  'area',
  'stacked_area',
  'pie',
  'donut',
  'scatter',
  'table'
] as const;

/** One undoable step: the ops that were applied plus their exact inverse. */
interface HistoryEntry {
  do: PatchOp[];
  undo: PatchOp[];
}

function cardLabel(card: DashboardCard, fallback: string): string {
  if (card.title) return card.title;
  if (card.kind === 'text') return card.markdown.slice(0, 40) || fallback;
  if (card.kind === 'stat') return card.label || card.value || fallback;
  return fallback;
}

// ---------------------------------------------------------------------------
// Chart asset picker
// ---------------------------------------------------------------------------

function ChartAssetPickerDialog({
  open,
  onOpenChange,
  onPick
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (chartId: string, title: string) => void;
}) {
  const { t } = useTranslation();
  const assets = useQuery({
    queryKey: ['chart-assets'],
    queryFn: () => listCharts(50),
    enabled: open,
    staleTime: 30 * 1000,
    retry: false
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-w-md'>
        <DialogHeader>
          <DialogTitle>{t('dashboard.pickChartAsset')}</DialogTitle>
          <DialogDescription>{t('dashboard.pickChartAssetDesc')}</DialogDescription>
        </DialogHeader>
        {assets.isLoading ? (
          <p className='text-muted-foreground py-6 text-center text-xs'>
            {t('dashboard.loadingChart')}
          </p>
        ) : assets.isError ? (
          <p className='text-muted-foreground py-6 text-center text-xs'>
            {userFacingError(assets.error, t('dashboard.refreshFailed'))}
          </p>
        ) : (assets.data ?? []).length === 0 ? (
          <p className='text-muted-foreground py-6 text-center text-xs'>
            {t('dashboard.noChartAssets')}
          </p>
        ) : (
          <div className='max-h-80 min-w-0 overflow-auto rounded-lg border border-border'>
            {(assets.data ?? []).map((asset) => (
              <button
                key={asset.id}
                type='button'
                className='hover:bg-muted/60 flex w-full min-w-0 items-center gap-2 border-b border-border px-3 py-2 text-left last:border-b-0'
                onClick={() => onPick(asset.id, asset.title)}
              >
                <Icons.chartBar className='size-3.5 shrink-0 text-muted-foreground' />
                <span className='min-w-0 flex-1 truncate text-xs'>{asset.title}</span>
                <span className='text-muted-foreground shrink-0 text-dense'>
                  {asset.chartType in VIZ_TYPE_LABEL_KEYS
                    ? t(VIZ_TYPE_LABEL_KEYS[asset.chartType as keyof typeof VIZ_TYPE_LABEL_KEYS])
                    : asset.chartType}
                </span>
              </button>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Card edit dialog
// ---------------------------------------------------------------------------

function CardEditDialog({
  card,
  layout,
  tabs,
  onClose,
  onSave
}: {
  card: DashboardCard;
  /** Current grid placement: re-added cards keep their position. */
  layout?: { x: number; y: number; w: number; h: number; minW?: number; minH?: number };
  tabs: Array<{ id: string; label: string }>;
  onClose: () => void;
  onSave: (ops: PatchOp[]) => void;
}) {
  const { t } = useTranslation();
  const [title, setTitle] = React.useState(card.title ?? '');
  const [tabId, setTabId] = React.useState(card.tabId ?? '');
  const [markdown, setMarkdown] = React.useState(card.kind === 'text' ? card.markdown : '');
  const [label, setLabel] = React.useState(card.kind === 'stat' ? (card.label ?? '') : '');
  const [value, setValue] = React.useState(card.kind === 'stat' ? (card.value ?? '') : '');
  const [delta, setDelta] = React.useState(card.kind === 'stat' ? (card.delta ?? '') : '');
  const [vizType, setVizType] = React.useState<string>(
    card.kind === 'chart' && card.inline ? card.inline.viz.type : 'bar'
  );

  const handleSave = () => {
    const ops: PatchOp[] = [];
    const nextTab: string | null = tabId === '' ? null : tabId;
    const tabChanged = (card.tabId ?? null) !== nextTab;
    // Title/label/value edits have no dedicated op: they rebuild the card
    // (remove + re-add) in one undoable batch, keeping its grid placement.
    const rebuild = (next: DashboardCard): void => {
      ops.push({ op: 'remove_card', cardId: card.id });
      ops.push({
        op: 'add_card',
        card: { ...next, tabId: nextTab ?? undefined } as DashboardCard,
        ...(layout ? { layout: { ...layout, cardId: card.id } } : {})
      });
    };
    if (card.kind === 'text') {
      if (tabChanged && markdown === card.markdown && title === (card.title ?? '')) {
        ops.push({ op: 'set_card_tab', cardId: card.id, tabId: nextTab });
      } else {
        if (markdown !== card.markdown || title !== (card.title ?? '') || tabChanged) {
          rebuild({
            ...card,
            title: title === '' ? undefined : title,
            markdown
          });
        }
      }
    } else if (card.kind === 'stat') {
      const next: DashboardCard = {
        ...card,
        title: title === '' ? undefined : title,
        label: label === '' ? undefined : label,
        value: value === '' ? undefined : value,
        delta: delta === '' ? undefined : delta
      };
      if (
        tabChanged ||
        JSON.stringify({ ...next, tabId: undefined }) !==
          JSON.stringify({ ...card, tabId: undefined })
      ) {
        rebuild(next);
      }
    } else if (card.kind === 'chart' && card.inline) {
      const vizChanged = vizType !== card.inline.viz.type;
      const titleChanged = title !== (card.title ?? '');
      if (titleChanged || tabChanged) {
        // Rebuild carries the new viz too — a separate update_card_viz op
        // ahead of the remove would be discarded with the old card.
        rebuild(
          vizChanged
            ? {
                ...card,
                title: title === '' ? undefined : title,
                inline: {
                  ...card.inline,
                  viz: { ...card.inline.viz, type: vizType as (typeof VIZ_TYPES)[number] }
                }
              }
            : { ...card, title: title === '' ? undefined : title }
        );
      } else if (vizChanged) {
        ops.push({
          op: 'update_card_viz',
          cardId: card.id,
          viz: { ...card.inline.viz, type: vizType as (typeof VIZ_TYPES)[number] }
        });
      }
    } else {
      // Referenced-asset cards: only title + tab assignment are editable
      // here (the asset itself is swapped via the picker on add).
      if (tabChanged || title !== (card.title ?? '')) {
        rebuild({ ...card, title: title === '' ? undefined : title });
      }
    }
    if (ops.length === 0) {
      onClose();
      return;
    }
    onSave(ops);
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className='max-w-md'>
        <DialogHeader>
          <DialogTitle>{t('dashboard.editCardTitle')}</DialogTitle>
        </DialogHeader>
        <div className='flex min-w-0 flex-col gap-3'>
          <div className='flex min-w-0 flex-col gap-1.5'>
            <Label htmlFor='v2-card-title'>{t('dashboard.cardTitleLabel')}</Label>
            <Input
              id='v2-card-title'
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          <div className='flex min-w-0 flex-col gap-1.5'>
            <Label htmlFor='v2-card-tab'>{t('dashboard.cardTabLabel')}</Label>
            <Select
              value={tabId === '' ? '__none' : tabId}
              onValueChange={(v: string | null) => setTabId(!v || v === '__none' ? '' : v)}
            >
              <SelectTrigger id='v2-card-tab'>
                <SelectValue placeholder={t('dashboard.noTabOption')} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='__none'>{t('dashboard.noTabOption')}</SelectItem>
                {tabs.map((tab) => (
                  <SelectItem key={tab.id} value={tab.id}>
                    {tab.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {card.kind === 'text' ? (
            <div className='flex min-w-0 flex-col gap-1.5'>
              <Label htmlFor='v2-card-markdown'>{t('dashboard.markdownLabel')}</Label>
              <Textarea
                id='v2-card-markdown'
                value={markdown}
                rows={6}
                onChange={(event) => setMarkdown(event.target.value)}
              />
            </div>
          ) : null}
          {card.kind === 'stat' ? (
            <>
              <div className='flex min-w-0 flex-col gap-1.5'>
                <Label htmlFor='v2-stat-label'>{t('dashboard.statLabelLabel')}</Label>
                <Input
                  id='v2-stat-label'
                  value={label}
                  onChange={(event) => setLabel(event.target.value)}
                />
              </div>
              <div className='flex min-w-0 flex-col gap-1.5'>
                <Label htmlFor='v2-stat-value'>{t('dashboard.statValueLabel')}</Label>
                <Input
                  id='v2-stat-value'
                  value={value}
                  onChange={(event) => setValue(event.target.value)}
                />
              </div>
              <div className='flex min-w-0 flex-col gap-1.5'>
                <Label htmlFor='v2-stat-delta'>{t('dashboard.statDeltaLabel')}</Label>
                <Input
                  id='v2-stat-delta'
                  value={delta}
                  onChange={(event) => setDelta(event.target.value)}
                />
              </div>
            </>
          ) : null}
          {card.kind === 'chart' && card.inline ? (
            <div className='flex min-w-0 flex-col gap-1.5'>
              <Label htmlFor='v2-viz-type'>{t('dashboard.vizTypeLabel')}</Label>
              <Select value={vizType} onValueChange={(v: string | null) => setVizType(v ?? 'bar')}>
                <SelectTrigger id='v2-viz-type'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {VIZ_TYPES.map((type) => (
                    <SelectItem key={type} value={type}>
                      {t(VIZ_TYPE_LABEL_KEYS[type])}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button type='button' variant='outline' onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type='button' onClick={handleSave}>
            {t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Tabs manager
// ---------------------------------------------------------------------------

function TabsManagerDialog({
  open,
  onOpenChange,
  tabs,
  onAdd,
  onRename,
  onRemove
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tabs: Array<{ id: string; label: string }>;
  onAdd: (label: string) => void;
  onRename: (tabId: string, label: string) => void;
  onRemove: (tabId: string) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = React.useState('');
  const [renaming, setRenaming] = React.useState<string | null>(null);
  const [renameValue, setRenameValue] = React.useState('');
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-w-md'>
        <DialogHeader>
          <DialogTitle>{t('dashboard.tabsTitle')}</DialogTitle>
          <DialogDescription>{t('dashboard.tabsDesc')}</DialogDescription>
        </DialogHeader>
        <div className='flex min-w-0 flex-col gap-2'>
          {tabs.length === 0 ? (
            <p className='text-muted-foreground py-2 text-center text-xs'>
              {t('dashboard.noTabsYet')}
            </p>
          ) : (
            tabs.map((tab) => (
              <div key={tab.id} className='flex min-w-0 items-center gap-2'>
                {renaming === tab.id ? (
                  <Input
                    value={renameValue}
                    onChange={(event) => setRenameValue(event.target.value)}
                    onKeyDown={(event) => {
                      if (
                        event.key === 'Enter' &&
                        !event.nativeEvent.isComposing &&
                        event.keyCode !== 229 &&
                        renameValue.trim()
                      ) {
                        onRename(tab.id, renameValue.trim());
                        setRenaming(null);
                      }
                    }}
                  />
                ) : (
                  <span className='min-w-0 flex-1 truncate text-xs'>{tab.label}</span>
                )}
                {renaming === tab.id ? (
                  <Button
                    type='button'
                    size='sm'
                    variant='outline'
                    className='h-7 px-2 text-xs'
                    disabled={!renameValue.trim()}
                    onClick={() => {
                      if (renameValue.trim()) onRename(tab.id, renameValue.trim());
                      setRenaming(null);
                    }}
                  >
                    {t('common.save')}
                  </Button>
                ) : (
                  <Button
                    type='button'
                    size='sm'
                    variant='ghost'
                    className='h-7 px-2 text-xs'
                    onClick={() => {
                      setRenaming(tab.id);
                      setRenameValue(tab.label);
                    }}
                  >
                    {t('dashboard.rename')}
                  </Button>
                )}
                <Button
                  type='button'
                  size='sm'
                  variant='ghost'
                  className='h-7 px-2 text-xs text-destructive'
                  onClick={() => onRemove(tab.id)}
                >
                  {t('dashboard.delete')}
                </Button>
              </div>
            ))
          )}
          <div className='mt-1 flex min-w-0 items-center gap-2'>
            <Input
              value={draft}
              placeholder={t('dashboard.tabNamePlaceholder')}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.nativeEvent.isComposing &&
                  event.keyCode !== 229 &&
                  draft.trim()
                ) {
                  onAdd(draft.trim());
                  setDraft('');
                }
              }}
            />
            <Button
              type='button'
              size='sm'
              disabled={!draft.trim()}
              onClick={() => {
                onAdd(draft.trim());
                setDraft('');
              }}
            >
              {t('dashboard.addTabLabel')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Filters manager
// ---------------------------------------------------------------------------

const FILTER_TYPE_LABEL_KEYS: Record<DashboardFilterType, string> = {
  date_range: 'dashboard.varTypeDateRange',
  dimension_filter: 'dashboard.varTypeDimensionFilter',
  text: 'dashboard.varTypeText'
};

const VIZ_TYPE_LABEL_KEYS = {
  bar: 'chartType.bar',
  horizontal_bar: 'chartType.horizontal_bar',
  stacked_bar: 'chartType.stacked_bar',
  line: 'chartType.line',
  area: 'chartType.area',
  stacked_area: 'chartType.stacked_area',
  pie: 'chartType.pie',
  donut: 'chartType.donut',
  scatter: 'chartType.scatter',
  table: 'chartType.table'
} as const;

function FiltersManagerDialog({
  open,
  onOpenChange,
  filters,
  onAdd,
  onRemove
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  filters: DashboardFilter[];
  onAdd: (filter: DashboardFilter) => void;
  onRemove: (filterId: string) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = React.useState('');
  const [type, setType] = React.useState<DashboardFilterType>('dimension_filter');
  const [dimension, setDimension] = React.useState('');
  const [modelId, setModelId] = React.useState('');
  const [multi, setMulti] = React.useState(false);
  const valid = name.trim() !== '' && dimension.trim() !== '';
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-w-md'>
        <DialogHeader>
          <DialogTitle>{t('dashboard.filters')}</DialogTitle>
          <DialogDescription>{t('dashboard.filtersDesc')}</DialogDescription>
        </DialogHeader>
        <div className='flex min-w-0 flex-col gap-2'>
          {filters.length === 0 ? (
            <p className='text-muted-foreground py-2 text-center text-xs'>
              {t('dashboard.noFiltersYet')}
            </p>
          ) : (
            filters.map((filter) => (
              <div key={filter.id} className='flex min-w-0 items-center gap-2'>
                <span className='min-w-0 flex-1 truncate text-xs'>
                  {filter.name}
                  <span className='text-muted-foreground'> · {filter.type}</span>
                </span>
                <Button
                  type='button'
                  size='sm'
                  variant='ghost'
                  className='h-7 px-2 text-xs text-destructive'
                  onClick={() => onRemove(filter.id)}
                >
                  {t('dashboard.delete')}
                </Button>
              </div>
            ))
          )}
          <div className='mt-1 flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3'>
            <div className='flex min-w-0 flex-col gap-1.5'>
              <Label htmlFor='v2-filter-name'>{t('dashboard.name')}</Label>
              <Input
                id='v2-filter-name'
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className='flex min-w-0 flex-col gap-1.5'>
              <Label htmlFor='v2-filter-type'>{t('dashboard.filterTypeLabel')}</Label>
              <Select
                value={type}
                onValueChange={(v: string | null) =>
                  setType((v ?? 'dimension_filter') as DashboardFilterType)
                }
              >
                <SelectTrigger id='v2-filter-type'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(FILTER_TYPE_LABEL_KEYS) as DashboardFilterType[]).map((item) => (
                    <SelectItem key={item} value={item}>
                      {t(FILTER_TYPE_LABEL_KEYS[item])}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className='flex min-w-0 flex-col gap-1.5'>
              <Label htmlFor='v2-filter-dimension'>{t('dashboard.dimension')}</Label>
              <Input
                id='v2-filter-dimension'
                value={dimension}
                placeholder={t('dashboard.dimensionPlaceholder')}
                onChange={(event) => setDimension(event.target.value)}
              />
            </div>
            <div className='flex min-w-0 flex-col gap-1.5'>
              <Label htmlFor='v2-filter-model'>{t('dashboard.modelIdLabel')}</Label>
              <Input
                id='v2-filter-model'
                value={modelId}
                placeholder={t('dashboard.modelIdPlaceholder')}
                onChange={(event) => setModelId(event.target.value)}
              />
            </div>
            <label className='flex cursor-pointer items-center gap-2 text-xs'>
              <Checkbox checked={multi} onCheckedChange={(v) => setMulti(v === true)} />
              {t('dashboard.multiLabel')}
            </label>
            <Button
              type='button'
              size='sm'
              disabled={!valid}
              onClick={() => {
                onAdd({
                  id: newId('f'),
                  name: name.trim(),
                  type,
                  target: {
                    dimension: dimension.trim(),
                    ...(modelId.trim() ? { modelId: modelId.trim() } : {})
                  },
                  multi
                });
                setName('');
                setDimension('');
                setModelId('');
                setMulti(false);
              }}
            >
              {t('dashboard.createFilter')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------

export function DashboardV2Editor({
  initial,
  workspaceId,
  dashboardId,
  onSaved,
  onExit
}: {
  initial: DashboardSpecV2;
  workspaceId: string;
  /** Persisted dashboard id: PATCH target and localStorage draft key. */
  dashboardId: string;
  onSaved?: (spec: DashboardSpecV2) => void;
  onExit?: () => void;
}) {
  const { t } = useTranslation();
  const [spec, setSpec] = React.useState<DashboardSpecV2>(() => loadDraft(dashboardId) ?? initial);
  const [savedSpec, setSavedSpec] = React.useState<DashboardSpecV2>(initial);
  const [undoStack, setUndoStack] = React.useState<HistoryEntry[]>([]);
  const [redoStack, setRedoStack] = React.useState<HistoryEntry[]>([]);
  const [saving, setSaving] = React.useState(false);
  const [draftRestored] = React.useState(() => loadDraft(dashboardId) !== null);
  const [pickerOpen, setPickerOpen] = React.useState(false);
  const [tabsOpen, setTabsOpen] = React.useState(false);
  const [filtersOpen, setFiltersOpen] = React.useState(false);
  const [editingCardId, setEditingCardId] = React.useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = React.useState<
    | { kind: 'card'; cardId: string; label: string }
    | { kind: 'tab'; tabId: string; label: string }
    | { kind: 'filter'; filterId: string; label: string }
    | null
  >(null);
  const [activeTab, setActiveTab] = React.useState<string | undefined>(undefined);
  // Title keystrokes stay local (one undo step per keystroke would be
  // noise); blur/Enter commits a single set_title op.
  const [titleDraft, setTitleDraft] = React.useState(spec.title);
  const titleRef = React.useRef<HTMLInputElement>(null);
  React.useEffect(() => {
    if (document.activeElement !== titleRef.current) setTitleDraft(spec.title);
  }, [spec.title]);

  const dirty = JSON.stringify(spec) !== JSON.stringify(savedSpec);

  // Autosave a draft on every change; cleared on save / revert.
  React.useEffect(() => {
    try {
      if (dirty) window.localStorage.setItem(draftKey(dashboardId), JSON.stringify(spec));
      else window.localStorage.removeItem(draftKey(dashboardId));
    } catch {
      // Storage full or unavailable: the editor still works, the draft just
      // does not persist. Surface nothing — save remains the source of truth.
    }
  }, [spec, dirty, dashboardId]);

  const commit = (ops: PatchOp[]): boolean => {
    try {
      const result = applyOps(spec, ops);
      setSpec(result.spec);
      setUndoStack((prev) => [...prev, { do: ops, undo: result.inverse }]);
      setRedoStack([]);
      return true;
    } catch (error) {
      toast.error(t('dashboard.opFailed', { message: userFacingError(error) }));
      return false;
    }
  };

  const handleUndo = (): void => {
    const entry = undoStack[undoStack.length - 1];
    if (!entry) return;
    try {
      const result = applyOps(spec, entry.undo);
      setSpec(result.spec);
      setUndoStack((prev) => prev.slice(0, -1));
      setRedoStack((prev) => [...prev, entry]);
    } catch (error) {
      toast.error(t('dashboard.opFailed', { message: userFacingError(error) }));
    }
  };

  const handleRedo = (): void => {
    const entry = redoStack[redoStack.length - 1];
    if (!entry) return;
    try {
      const result = applyOps(spec, entry.do);
      setSpec(result.spec);
      setRedoStack((prev) => prev.slice(0, -1));
      setUndoStack((prev) => [...prev, entry]);
    } catch (error) {
      toast.error(t('dashboard.opFailed', { message: userFacingError(error) }));
    }
  };

  const handleSave = React.useCallback(async () => {
    if (saving || !dirty) return;
    setSaving(true);
    try {
      await saveDashboardSpec(dashboardId, spec);
      setSavedSpec(spec);
      try {
        window.localStorage.removeItem(draftKey(dashboardId));
      } catch {
        // Non-fatal: the draft key may already be gone.
      }
      toast.success(t('dashboard.saveSuccess'));
      onSaved?.(spec);
    } catch (error) {
      toast.error(userFacingError(error, t('dashboard.saveFailed')));
    } finally {
      setSaving(false);
    }
  }, [saving, dirty, workspaceId, dashboardId, spec, t, onSaved]);

  const handleRevert = React.useCallback(() => {
    setSpec(savedSpec);
    setUndoStack([]);
    setRedoStack([]);
    try {
      window.localStorage.removeItem(draftKey(dashboardId));
    } catch {
      // Non-fatal.
    }
  }, [savedSpec, dashboardId]);

  const handleLayoutStop = (layout: Layout[]): void => {
    // Diff the whole grid, not just the dragged card: vertical compaction
    // moves neighbours too, and those moves must persist as well.
    const ops: PatchOp[] = [];
    for (const item of layout) {
      const prev = spec.layout.find((entry) => entry.cardId === item.i);
      if (!prev) continue;
      if (prev.x !== item.x || prev.y !== item.y) {
        ops.push({ op: 'move_card', cardId: item.i, x: item.x, y: item.y });
      }
      if (prev.w !== item.w || prev.h !== item.h) {
        ops.push({
          op: 'resize_card',
          cardId: item.i,
          w: Math.max(1, item.w),
          h: Math.max(1, item.h)
        });
      }
    }
    if (ops.length > 0) commit(ops);
  };

  /** New cards land on the active tab when the board has tabs — otherwise
      they would be invisible until assigned. */
  const addCard = (card: DashboardCard): void => {
    const tabId = spec.tabs.length > 0 ? (activeTab ?? spec.tabs[0]?.id) : undefined;
    commit([{ op: 'add_card', card: tabId ? { ...card, tabId } : card }]);
  };

  /** Keyboard alternative to drag/resize: arrows move, Shift+arrows resize. */
  const nudgeCard = (cardId: string, dx: number, dy: number, resize: boolean): void => {
    const item = spec.layout.find((entry) => entry.cardId === cardId);
    if (!item) return;
    if (resize) {
      commit([
        {
          op: 'resize_card',
          cardId,
          w: Math.max(1, item.w + dx),
          h: Math.max(1, item.h + dy)
        }
      ]);
    } else {
      commit([
        { op: 'move_card', cardId, x: Math.max(0, item.x + dx), y: Math.max(0, item.y + dy) }
      ]);
    }
  };

  const visibleCards = React.useMemo(() => {
    if (spec.tabs.length === 0) return spec.cards;
    const tabId = activeTab ?? spec.tabs[0]?.id;
    return spec.cards.filter((card) => card.tabId === tabId);
  }, [spec.cards, spec.tabs, activeTab]);

  const gridLayout = React.useMemo<Layout[]>(
    () =>
      spec.layout
        .filter((item) => visibleCards.some((card) => card.id === item.cardId))
        .map((item) => ({
          i: item.cardId,
          x: item.x,
          y: item.y,
          w: item.w,
          h: item.h,
          ...(item.minW !== undefined ? { minW: item.minW } : {}),
          ...(item.minH !== undefined ? { minH: item.minH } : {})
        })),
    [spec.layout, visibleCards]
  );

  const editingCard = editingCardId
    ? (spec.cards.find((c) => c.id === editingCardId) ?? null)
    : null;

  return (
    <div className='flex min-w-0 flex-col gap-3'>
      {/* Toolbar */}
      <div className='flex min-w-0 flex-wrap items-center gap-1.5'>
        <Input
          ref={titleRef}
          value={titleDraft}
          aria-label={t('dashboard.dashboardName')}
          className='h-7 min-w-36 max-w-60 flex-1 text-xs font-medium'
          onChange={(event) => setTitleDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229)
              (event.target as HTMLInputElement).blur();
          }}
          onBlur={() => {
            const next = titleDraft.trim();
            if (!next) {
              setTitleDraft(spec.title);
              return;
            }
            if (next !== spec.title) commit([{ op: 'set_title', title: next }]);
          }}
        />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type='button'
                size='sm'
                variant='ghost'
                className='h-7 px-2'
                disabled={undoStack.length === 0}
                onClick={handleUndo}
                aria-label={t('dashboard.undo')}
              >
                <Icons.undo className='size-3.5' />
              </Button>
            }
          />
          <TooltipContent>{t('dashboard.undo')}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type='button'
                size='sm'
                variant='ghost'
                className='h-7 px-2'
                disabled={redoStack.length === 0}
                onClick={handleRedo}
                aria-label={t('dashboard.redo')}
              >
                <Icons.redo className='size-3.5' />
              </Button>
            }
          />
          <TooltipContent>{t('dashboard.redo')}</TooltipContent>
        </Tooltip>
        <span className='text-muted-foreground hidden text-dense sm:inline'>
          {dirty ? t('dashboard.editorUnsaved') : t('dashboard.editorSaved')}
        </span>
        <div className='ml-auto flex min-w-0 flex-wrap items-center gap-1.5'>
          <Button
            type='button'
            size='sm'
            variant='outline'
            className='h-7 px-2.5 text-xs'
            onClick={() => addCard({ id: newId('c'), kind: 'text', markdown: '' })}
          >
            <Icons.add className='size-3.5' />
            {t('dashboard.addTextCard')}
          </Button>
          <Button
            type='button'
            size='sm'
            variant='outline'
            className='h-7 px-2.5 text-xs'
            onClick={() => addCard({ id: newId('c'), kind: 'stat', label: '', value: '' })}
          >
            <Icons.add className='size-3.5' />
            {t('dashboard.addStatCard')}
          </Button>
          <Button
            type='button'
            size='sm'
            variant='outline'
            className='h-7 px-2.5 text-xs'
            onClick={() => setPickerOpen(true)}
          >
            <Icons.add className='size-3.5' />
            {t('dashboard.addChartCard')}
          </Button>
          <Button
            type='button'
            size='sm'
            variant='outline'
            className='h-7 px-2.5 text-xs'
            onClick={() => setTabsOpen(true)}
          >
            {t('dashboard.manageTabs')}
          </Button>
          <Button
            type='button'
            size='sm'
            variant='outline'
            className='h-7 px-2.5 text-xs'
            onClick={() => setFiltersOpen(true)}
          >
            {t('dashboard.manageFilters')}
          </Button>
          {dirty ? (
            <Button
              type='button'
              size='sm'
              variant='ghost'
              className='h-7 px-2.5 text-xs'
              onClick={handleRevert}
            >
              {t('dashboard.revertChanges')}
            </Button>
          ) : null}
          <Button
            type='button'
            size='sm'
            className='h-7 px-2.5 text-xs'
            disabled={saving || !dirty}
            onClick={() => void handleSave()}
          >
            {saving ? <Icons.spinner className='size-3.5 animate-spin' /> : null}
            {t('common.save')}
          </Button>
          {onExit ? (
            <Button
              type='button'
              size='sm'
              variant='ghost'
              className='h-7 px-2.5 text-xs'
              onClick={onExit}
            >
              {t('dashboard.exitEdit')}
            </Button>
          ) : null}
        </div>
      </div>
      {draftRestored && dirty ? (
        <p className='text-muted-foreground text-dense'>{t('dashboard.draftRestored')}</p>
      ) : null}

      {/* Tabs strip (preview mirror) */}
      {spec.tabs.length > 0 ? (
        <Tabs value={activeTab ?? spec.tabs[0].id} onValueChange={setActiveTab} className='min-w-0'>
          <TabsList>
            {spec.tabs.map((tab) => (
              <TabsTrigger key={tab.id} value={tab.id} className='text-xs'>
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      ) : null}

      {/* Editable grid (single 12-col space: the canonical coordinates the
          spec stores; the renderer derives smaller breakpoints from it). */}
      {visibleCards.length === 0 ? (
        <p className='text-muted-foreground rounded-xl border border-dashed border-border py-10 text-center text-xs'>
          {t('dashboard.v2Empty')}
        </p>
      ) : (
        <EditableGridLayout
          className='dashboard-chart-grid min-h-48'
          cols={GRID_COLS}
          rowHeight={GRID_ROW_HEIGHT}
          margin={[16, 16]}
          containerPadding={[0, 0]}
          compactType='vertical'
          preventCollision={false}
          isDraggable
          isResizable
          draggableHandle='.v2-drag-handle'
          layout={gridLayout}
          onDragStop={handleLayoutStop}
          onResizeStop={handleLayoutStop}
        >
          {visibleCards.map((card) => (
            <div key={card.id} className='flex min-h-0 min-w-0 flex-col'>
              <div className='flex min-w-0 items-center gap-1 rounded-t-xl border border-b-0 border-border/60 bg-muted/60 px-2 py-1'>
                <div
                  className='v2-drag-handle focus-visible:ring-ring/30 flex min-w-0 flex-1 cursor-move items-center gap-1 rounded focus-visible:ring-[2px] focus-visible:outline-none'
                  role='button'
                  tabIndex={0}
                  aria-label={t('dashboard.dragHandleAria', { label: cardLabel(card, card.kind) })}
                  onKeyDown={(event) => {
                    let dx = 0;
                    let dy = 0;
                    if (event.key === 'ArrowLeft') dx = -1;
                    else if (event.key === 'ArrowRight') dx = 1;
                    else if (event.key === 'ArrowUp') dy = -1;
                    else if (event.key === 'ArrowDown') dy = 1;
                    else return;
                    event.preventDefault();
                    nudgeCard(card.id, dx, dy, event.shiftKey);
                  }}
                >
                  <Icons.gripVertical className='size-3.5 shrink-0 text-muted-foreground' />
                  <span className='text-muted-foreground min-w-0 flex-1 truncate text-dense'>
                    {cardLabel(card, card.kind)}
                  </span>
                </div>
                <button
                  type='button'
                  aria-label={t('dashboard.editCardAria', { kind: card.kind })}
                  className='text-muted-foreground hover:text-foreground focus-visible:ring-ring/30 shrink-0 rounded p-0.5 focus-visible:ring-[2px] focus-visible:outline-none'
                  onClick={() => setEditingCardId(card.id)}
                >
                  <Icons.edit className='size-3.5' />
                </button>
                <button
                  type='button'
                  aria-label={t('dashboard.deleteCardAria', { kind: card.kind })}
                  className='text-muted-foreground hover:text-destructive focus-visible:ring-ring/30 shrink-0 rounded p-0.5 focus-visible:ring-[2px] focus-visible:outline-none'
                  onClick={() =>
                    setPendingDelete({
                      kind: 'card',
                      cardId: card.id,
                      label: cardLabel(card, card.kind)
                    })
                  }
                >
                  <Icons.trash className='size-3.5' />
                </button>
              </div>
              <div className='min-h-0 min-w-0 flex-1 [&>*]:rounded-t-none'>
                {card.kind === 'text' ? (
                  <div className='border-border/60 bg-card h-full min-w-0 overflow-auto rounded-xl rounded-t-none border p-3 text-sm leading-relaxed'>
                    {card.markdown ? (
                      <AiMarkdown content={card.markdown} />
                    ) : (
                      <p className='text-muted-foreground text-xs'>
                        {t('dashboard.emptyTextCard')}
                      </p>
                    )}
                  </div>
                ) : card.kind === 'stat' ? (
                  <StatCardView card={card} workspaceId={workspaceId} />
                ) : card.kind === 'chart' && card.ref ? (
                  <RefChartCard chartId={card.ref.chartId} workspaceId={workspaceId} />
                ) : card.kind === 'chart' && card.inline ? (
                  <ChartCardView card={card} workspaceId={workspaceId} />
                ) : null}
              </div>
            </div>
          ))}
        </EditableGridLayout>
      )}

      {/* Dialogs */}
      <ChartAssetPickerDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        onPick={(chartId, title) => {
          setPickerOpen(false);
          addCard({ id: newId('c'), kind: 'chart', title, ref: { chartId } });
        }}
      />
      {editingCard ? (
        <CardEditDialog
          card={editingCard}
          layout={spec.layout.find((item) => item.cardId === editingCard.id)}
          tabs={spec.tabs}
          onClose={() => setEditingCardId(null)}
          onSave={commit}
        />
      ) : null}
      <TabsManagerDialog
        open={tabsOpen}
        onOpenChange={setTabsOpen}
        tabs={spec.tabs}
        onAdd={(label) => commit([{ op: 'add_tab', tab: { id: newId('t'), label } }])}
        onRename={(tabId, label) => commit([{ op: 'rename_tab', tabId, label }])}
        onRemove={(tabId) => {
          const tab = spec.tabs.find((item) => item.id === tabId);
          setPendingDelete({ kind: 'tab', tabId, label: tab?.label ?? tabId });
        }}
      />
      <FiltersManagerDialog
        open={filtersOpen}
        onOpenChange={setFiltersOpen}
        filters={spec.filters}
        onAdd={(filter) => commit([{ op: 'set_filter', filter }])}
        onRemove={(filterId) => {
          const filter = spec.filters.find((item) => item.id === filterId);
          setPendingDelete({ kind: 'filter', filterId, label: filter?.name ?? filterId });
        }}
      />
      <ConfirmDeleteDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => !open && setPendingDelete(null)}
        title={
          pendingDelete?.kind === 'card'
            ? t('dashboard.deleteCardTitle', { label: pendingDelete.label })
            : pendingDelete?.kind === 'tab'
              ? t('dashboard.deleteTabTitle', { label: pendingDelete.label })
              : t('dashboard.deleteFilterTitle', { label: pendingDelete?.label ?? '' })
        }
        description={t('dashboard.deleteUndoableDesc')}
        confirmLabel={t('dashboard.delete')}
        cancelLabel={t('common.cancel')}
        onConfirm={() => {
          const target = pendingDelete;
          setPendingDelete(null);
          if (!target) return;
          if (target.kind === 'card') commit([{ op: 'remove_card', cardId: target.cardId }]);
          else if (target.kind === 'tab') commit([{ op: 'remove_tab', tabId: target.tabId }]);
          else commit([{ op: 'remove_filter', filterId: target.filterId }]);
        }}
      />
    </div>
  );
}
