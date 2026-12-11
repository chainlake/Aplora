'use client';

import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { nativeAiProvidersQueryOptions } from './queries';
import {
  initialProviderConnectState,
  isProviderDeleting,
  isProviderSubmitting,
  providerConnectTransition
} from './provider-connect-machine';
import { userFacingError } from '@/lib/user-error';
import { fetchProviderModels } from './org-providers-service';

export type ProviderScope = 'platform' | 'org' | 'personal';

/** Normalized payload emitted by the connect form. The caller maps this onto
 * its own backend endpoint (platform vs org/personal). */
export interface ProviderConnectPayload {
  /** 'native' selects a catalog item by slug; 'openai-compatible' is custom. */
  providerType: 'native' | 'openai-compatible';
  /** Catalog slug (native) or provider id slug (custom). */
  slug?: string;
  name: string;
  baseUrl?: string;
  apiKey?: string;
  models: Array<{ id?: string; name: string; model: string }>;
}

export interface ProviderConnectFlowProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Incremented by the caller each time the dialog is opened so the form
   * remounts with fresh data. Batched with the state updates that derive the
   * new editing row, ensuring the form always reads the latest cache snapshot. */
  openKey: number;
  /** Informational only — labels the dialog + copy; the caller decides the
   * backend endpoint, this component never branches on it. */
  scope: ProviderScope;
  title?: string;
  onSubmit: (payload: ProviderConnectPayload) => Promise<void>;
  /** When provided, the flow opens directly in "edit mode": it skips the
   * catalog picker, prefills the form from `editing`, and shows a Delete
   * button. Callers keep deciding the backend endpoint. */
  editing?: ProviderEditValues;
  /** Called when the user confirms deletion in edit mode. */
  onDelete?: (id: string) => Promise<void>;
  /** Overrides the delete-confirm description (e.g. with live model
   * counts). Falls back to the generic deleteProviderDesc copy. */
  deleteDescription?: string;
  /** When provided, the flow opens directly in the connect form (skipping the
   * search view) pre-selected to a catalog item or to the custom provider.
   * Used by the page-level "Popular providers" connect buttons. When absent
   * AND not editing, the flow opens in the searchable catalog view (used by
   * the "Show more providers" entry). */
  preselected?: { mode: 'catalog' | 'custom'; nativeSlug?: string };
}

/** Initial values passed to the connect form when editing an existing provider. */
export interface ProviderEditValues {
  id: string;
  providerType: 'native' | 'openai-compatible';
  name: string;
  baseUrl?: string | null;
  nativeSlug?: string;
  models?: Array<{ id?: string; name: string; model: string }>;
}

type Mode = 'catalog' | 'custom';

const emptyModels = (): Array<{ id?: string; name: string; model: string }> => [
  { name: '', model: '' }
];

/**
 * Searchable full catalog view. Lists every enabled native provider from
 * `ai_native_provider_catalog`, filtered by the search query, plus a "Custom
 * provider" entry at the bottom. This is the only place the Custom entry lives
 * once the page-level Popular list drops it in favor of "Show more providers".
 */
function ProviderSearchView({
  searchQuery,
  setSearchQuery,
  onSelect,
  onCustom
}: {
  searchQuery: string;
  setSearchQuery: (value: string) => void;
  onSelect: (slug: string, name: string) => void;
  onCustom: () => void;
}) {
  const { t } = useTranslation();
  const { data: catalog = [], isLoading } = useQuery(nativeAiProvidersQueryOptions());
  const filtered = React.useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return catalog.filter((item) => item.isActive);
    return catalog.filter(
      (item) =>
        item.isActive &&
        (item.name.toLowerCase().includes(q) || item.slug.toLowerCase().includes(q))
    );
  }, [catalog, searchQuery]);

  return (
    <div className='flex h-full min-h-0 flex-col'>
      <div className='relative mb-2'>
        <Icons.search className='text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2' />
        <Input
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.target.value)}
          placeholder={t('aiSettings.searchProvidersPlaceholder')}
          className='h-9 pl-8 text-sm'
          aria-label={t('aiSettings.searchProvidersPlaceholder')}
        />
      </div>
      {isLoading ? (
        <p className='text-muted-foreground py-8 text-center text-body'>
          {t('aiSettings.loadingCatalog')}
        </p>
      ) : (
        <div className='min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-1'>
          {filtered.map((item) => (
            <button
              key={item.id}
              type='button'
              className='flex w-full items-center justify-between gap-3 rounded-md px-3 py-2 text-left text-body hover:bg-muted/60'
              onClick={() => onSelect(item.slug, item.name)}
            >
              <span className='font-medium'>{item.name}</span>
              <span className='text-primary-strong text-xs font-medium'>
                {t('aiSettings.connect')}
              </span>
            </button>
          ))}
          <div className='my-1 border-t' />
          <button
            type='button'
            className='flex w-full items-center justify-between gap-3 rounded-md px-3 py-2 text-left text-body hover:bg-muted/60'
            onClick={onCustom}
          >
            <span className='font-medium'>{t('aiSettings.customProviderName')}</span>
            <span className='text-muted-foreground text-xs'>
              {t('aiSettings.openAiCompatible')}
            </span>
          </button>
          {filtered.length === 0 && (
            <p className='text-muted-foreground rounded-lg border border-dashed py-8 text-center text-body'>
              {t('aiSettings.noProvidersMatch', { query: searchQuery })}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The connect form. Field set follows the existing Platform connect form
 * (display name, slug/baseUrl, apiKey, models). For native providers the slug
 * is fixed from the chosen catalog item; base URL defaults to the catalog
 * well-known endpoint and is only editable when editing an existing
 * provider (clearing it restores the default). Headers are intentionally
 * not exposed — API key is the only supported auth method.
 */
function ProviderConnectForm({
  mode,
  nativeSlug,
  scope,
  submitting,
  deleting,
  editing,
  onDelete,
  onSubmit
}: {
  mode: Mode;
  nativeSlug: string;
  scope: ProviderScope;
  submitting: boolean;
  deleting: boolean;
  editing?: ProviderEditValues;
  onDelete?: () => void;
  onSubmit: (payload: ProviderConnectPayload) => void;
}) {
  const [name, setName] = React.useState(editing?.name ?? '');
  const [baseUrl, setBaseUrl] = React.useState(editing?.baseUrl ?? '');
  const [apiKey, setApiKey] = React.useState('');
  const [models, setModels] = React.useState<Array<{ id?: string; name: string; model: string }>>(
    editing?.models?.length
      ? editing.models.map((m) => ({ id: m.id, name: m.name, model: m.model }))
      : emptyModels()
  );
  // Astonish-style auto-discovery: probe the provider's /models endpoint
  // and let the user pick instead of typing ids by hand.
  const [fetchingModels, setFetchingModels] = React.useState(false);
  const [fetchedModels, setFetchedModels] = React.useState<string[] | null>(null);
  const [selectedFetched, setSelectedFetched] = React.useState<string[]>([]);
  const { t } = useTranslation();

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) {
      toast.error(t('aiSettings.displayNameRequired'));
      return;
    }
    if (!editing && mode === 'custom' && !baseUrl.trim()) {
      toast.error(t('aiSettings.baseUrlRequired'));
      return;
    }
    onSubmit({
      providerType: editing?.providerType ?? (mode === 'catalog' ? 'native' : 'openai-compatible'),
      slug: editing ? editing.nativeSlug : mode === 'catalog' ? nativeSlug : undefined,
      name: name.trim(),
      baseUrl: editing
        ? baseUrl.trim() || undefined
        : mode === 'custom'
          ? baseUrl.trim()
          : undefined,
      apiKey: scope === 'platform' ? undefined : apiKey.trim() || undefined,
      models: models.filter((m) => m.name.trim() && m.model.trim())
    });
  };

  return (
    <form id='provider-connect-form' className='space-y-4' onSubmit={submit}>
      {mode === 'catalog' && (
        <div className='space-y-1.5'>
          <Label>{t('aiSettings.providerLabel')}</Label>
          <Input value={nativeSlug} disabled className='font-medium' />
        </div>
      )}

      <div className='space-y-1.5'>
        <Label>{t('aiSettings.displayNameLabel')}</Label>
        <Input
          placeholder={t('aiSettings.displayNamePlaceholder')}
          value={name}
          onChange={(event) => setName(event.target.value)}
          required
        />
        <p className='text-muted-foreground text-body'>{t('aiSettings.displayNameHint')}</p>
      </div>

      {(mode === 'custom' || editing) && (
        <div className='space-y-1.5'>
          <Label>{t('aiSettings.baseUrlLabel')}</Label>
          <Input
            placeholder='https://api.example.com'
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            required={!editing}
          />
          <p className='text-muted-foreground text-body'>
            {editing && editing.providerType === 'native'
              ? t('aiSettings.baseUrlNativeEditHint')
              : t('aiSettings.baseUrlHint')}
          </p>
        </div>
      )}

      {scope === 'platform' ? (
        <p className='text-muted-foreground text-body'>{t('aiSettings.platformKeyManagedNote')}</p>
      ) : (
        <div className='space-y-1.5'>
          <Label>{t('aiSettings.apiKeyLabel')}</Label>
          <Input
            type='password'
            autoComplete='new-password'
            placeholder={editing ? t('aiSettings.apiKeyKeepPlaceholder') : '•••••••••'}
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
          />
          <p className='text-muted-foreground text-body'>
            {editing ? t('aiSettings.apiKeyStoredEdit') : t('aiSettings.apiKeyStoredNew')}
          </p>
        </div>
      )}

      <div className='space-y-1.5'>
        <div className='flex items-center justify-between'>
          <Label>{t('aiSettings.modelsLabel')}</Label>
          <div className='flex items-center gap-2'>
            {(mode === 'custom' || editing) && baseUrl.trim() && (
              <Button
                type='button'
                size='sm'
                variant='ghost'
                disabled={fetchingModels}
                onClick={async () => {
                  setFetchingModels(true);
                  setFetchedModels(null);
                  try {
                    const ids = await fetchProviderModels({
                      baseUrl: baseUrl.trim(),
                      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {})
                    });
                    setFetchedModels(ids);
                    setSelectedFetched(ids);
                    if (ids.length === 0) toast.error(t('aiSettings.noModelsFound'));
                  } catch (error) {
                    toast.error(userFacingError(error, t('aiSettings.fetchModelsFailed')));
                  } finally {
                    setFetchingModels(false);
                  }
                }}
              >
                {fetchingModels ? t('aiSettings.fetchingModels') : t('aiSettings.fetchModels')}
              </Button>
            )}
            <Button
              type='button'
              size='sm'
              variant='ghost'
              onClick={() => setModels([...models, { name: '', model: '' }])}
            >
              <Icons.add /> {t('aiSettings.addModel')}
            </Button>
          </div>
        </div>
        {(mode === 'custom' || editing) && baseUrl.trim() && (
          <p className='text-muted-foreground text-body'>{t('aiSettings.fetchModelsHint')}</p>
        )}
        {fetchedModels !== null && fetchedModels.length > 0 && (
          <div className='space-y-1.5 rounded-lg border border-border p-2.5'>
            <p className='text-xs font-medium'>{t('aiSettings.fetchedModelsLabel')}</p>
            <div className='flex max-h-44 flex-col gap-1 overflow-y-auto'>
              {fetchedModels.map((id) => (
                <label key={id} className='flex cursor-pointer items-center gap-2 text-sm'>
                  <input
                    type='checkbox'
                    className='size-4 accent-current'
                    checked={selectedFetched.includes(id)}
                    onChange={() =>
                      setSelectedFetched((prev) =>
                        prev.includes(id) ? prev.filter((s) => s !== id) : [...prev, id]
                      )
                    }
                  />
                  <span className='min-w-0 flex-1 truncate font-mono text-xs'>{id}</span>
                </label>
              ))}
            </div>
            <Button
              type='button'
              size='sm'
              variant='outline'
              disabled={selectedFetched.length === 0}
              onClick={() => {
                const existing = new Set(models.map((m) => m.model.trim()).filter(Boolean));
                const additions = selectedFetched
                  .filter((id) => !existing.has(id))
                  .map((id) => ({ name: id, model: id }));
                if (additions.length > 0) {
                  const rows = [
                    ...models.filter((m) => m.name.trim() || m.model.trim()),
                    ...additions
                  ];
                  setModels(rows.length ? rows : emptyModels());
                }
                setFetchedModels(null);
                setSelectedFetched([]);
              }}
            >
              {t('aiSettings.addSelectedModels')}
            </Button>
          </div>
        )}
        {models.map((row, index) => (
          <div key={index} className='flex items-center gap-2'>
            <Input
              placeholder={t('aiSettings.modelIdPlaceholder')}
              value={row.model}
              onChange={(event) =>
                setModels(
                  models.map((m, i) => (i === index ? { ...m, model: event.target.value } : m))
                )
              }
            />
            <Input
              placeholder={t('aiSettings.displayNameLabel')}
              value={row.name}
              onChange={(event) =>
                setModels(
                  models.map((m, i) => (i === index ? { ...m, name: event.target.value } : m))
                )
              }
            />
            <Button
              type='button'
              size='icon'
              variant='ghost'
              className='shrink-0'
              aria-label={t('aiSettings.removeModelAria')}
              // The last row stays deletable in edit mode (clearing the
              // whole list is a valid "remove all models" intent); create
              // mode still requires at least one row.
              disabled={models.length === 1 && !editing}
              onClick={() => setModels(models.filter((_, i) => i !== index))}
            >
              <Icons.trash />
            </Button>
          </div>
        ))}
      </div>

      <DialogFooter className={editing ? 'justify-between' : ''}>
        {editing && onDelete ? (
          <Button type='button' variant='destructive' onClick={onDelete} isLoading={deleting}>
            <Icons.trash /> {t('aiSettings.delete')}
          </Button>
        ) : (
          <span />
        )}
        <Button variant='outline' type='submit' isLoading={submitting}>
          {editing ? t('common.saveChanges') : t('aiSettings.connectProvider')}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * Shared connect flow used by Platform Admin, Org Admin and Org Member alike.
 * It never calls any backend itself — `onSubmit` is provided by the caller so
 * the same component can connect a Platform, Org or Personal provider without
 * branching internally.
 *
 * View model (single shared Dialog — no second nested dialog):
 *   - 'search' — searchable full catalog (opened via "Show more providers",
 *                or the default when not editing/preselected). Back here from
 *                the form returns the user to their search.
 *   - 'form'   — connect/edit form. Entered either directly (preselected or
 *                editing) or after picking an item in the search view.
 */
export function ProviderConnectFlow({
  open,
  onOpenChange,
  openKey,
  scope: _scope,
  title,
  onSubmit,
  editing,
  onDelete,
  deleteDescription,
  preselected
}: ProviderConnectFlowProps): React.ReactElement {
  const { t } = useTranslation();
  const isEditing = Boolean(editing);
  const connectType: Mode =
    preselected?.mode ??
    (isEditing ? (editing!.providerType === 'native' ? 'catalog' : 'custom') : 'catalog');
  const nativeSlug = preselected?.nativeSlug ?? editing?.nativeSlug ?? '';
  // Explicit async machine: submitting and deleting are mutually exclusive
  // by construction (the old boolean pair allowed "both"). `confirmDelete`
  // stays a plain UI toggle — it is not an async flag.
  const [connectState, dispatchConnect] = React.useReducer(
    providerConnectTransition,
    initialProviderConnectState
  );
  const submitting = isProviderSubmitting(connectState);
  const deleting = isProviderDeleting(connectState);
  const [confirmDelete, setConfirmDelete] = React.useState(false);

  const reset = () => {
    dispatchConnect({ type: 'RESET' });
    setConfirmDelete(false);
  };

  React.useEffect(() => {
    if (open) reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const handleSubmit = async (payload: ProviderConnectPayload) => {
    dispatchConnect({ type: 'SUBMIT' });
    try {
      await onSubmit(payload);
      dispatchConnect({ type: 'SUBMIT_OK' });
      onOpenChange(false);
      reset();
    } catch (error) {
      dispatchConnect({ type: 'SUBMIT_ERROR', error: userFacingError(error) });
      toast.error(userFacingError(error, t('aiSettings.providerConnectFailed')));
    }
  };

  const handleDelete = async () => {
    if (!editing || !onDelete) return;
    dispatchConnect({ type: 'DELETE' });
    try {
      await onDelete(editing.id);
      dispatchConnect({ type: 'DELETE_OK' });
      onOpenChange(false);
      reset();
    } catch (error) {
      dispatchConnect({ type: 'DELETE_ERROR', error: userFacingError(error) });
      toast.error(userFacingError(error, t('aiSettings.providerDeleteFailed')));
      setConfirmDelete(false);
    }
  };

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          onOpenChange(next);
          if (!next) reset();
        }}
      >
        <DialogContent className='max-h-[85vh] max-w-lg overflow-y-auto'>
          <DialogHeader>
            <DialogTitle>
              {isEditing
                ? (title ?? t('aiSettings.editProvider'))
                : connectType === 'custom'
                  ? t('aiSettings.customProviderName')
                  : t('aiSettings.connectProvider')}
            </DialogTitle>
            <DialogDescription>
              {isEditing
                ? t('aiSettings.editProviderDesc')
                : connectType === 'custom'
                  ? t('aiSettings.customProviderDesc')
                  : t('aiSettings.connectAccountDesc', { provider: nativeSlug })}
            </DialogDescription>
          </DialogHeader>
          {editing ? (
            <ProviderConnectForm
              key={openKey}
              mode={editing.providerType === 'native' ? 'catalog' : 'custom'}
              nativeSlug={editing.nativeSlug ?? ''}
              scope={_scope}
              submitting={submitting}
              deleting={deleting}
              editing={editing}
              onDelete={() => setConfirmDelete(true)}
              onSubmit={(payload) => void handleSubmit(payload)}
            />
          ) : (
            <ProviderConnectForm
              key={openKey}
              mode={connectType}
              nativeSlug={nativeSlug}
              scope={_scope}
              submitting={submitting}
              deleting={false}
              onSubmit={(payload) => void handleSubmit(payload)}
            />
          )}
        </DialogContent>
      </Dialog>

      {/* Delete confirmation — the shared ConfirmDeleteDialog, same shell as
          every other destructive confirm site-wide. */}
      <ConfirmDeleteDialog
        open={confirmDelete}
        onOpenChange={deleting ? undefined : setConfirmDelete}
        title={t('aiSettings.deleteProvider')}
        description={
          deleteDescription ?? t('aiSettings.deleteProviderDesc', { name: editing?.name })
        }
        confirmLabel={t('aiSettings.delete')}
        loading={deleting}
        onConfirm={() => void handleDelete()}
      />
    </>
  );
}
