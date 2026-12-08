'use client';

import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { Icons } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { invalidateAgentModels } from '@/features/ai-agent/utils/queries';
import {
  aiSettingsKeys,
  aiProviderModelsQueryOptions,
  aiProvidersQueryOptions,
  organizationAiModelsQueryOptions,
  sharedAiModelsQueryOptions
} from './queries';
import {
  createAiProvider,
  createSharedAiModel,
  deleteAiProvider,
  deleteAiProviderModel,
  deleteSharedAiModel,
  updateAiProvider,
  updateAiProviderModel,
  updateOrganizationAiModel,
  updateSharedAiModel,
  createAiProviderModel
} from './service';
import {
  addOrgProviderModel,
  createOrgProvider,
  deleteOrgProvider,
  deleteOrgProviderModel,
  getOrgProviders,
  rotateOrgProviderCredential,
  updateOrgProvider,
  updateOrgProviderModel,
  type OrgProvider
} from './org-providers-service';
import {
  ProviderConnectFlow,
  type ProviderConnectPayload,
  type ProviderEditValues,
  type ProviderScope
} from './provider-connect-flow';
import type { OrganizationAiModel, SharedAiModel } from './types';

/**
 * Merged AI Connections page: Providers + Models in one provider-grouped
 * view (replaces providers-tab.tsx + models-tab.tsx).
 *
 * - Each provider is an expandable group; expanding shows its models with
 *   the full model-row powers (enable switch, set default, rename,
 *   delete, org override, promote entry point at page top).
 * - Provider entity operations (connect/edit/delete/credential) live on
 *   the group header "…" menu and the catalog section below.
 * - Deletion semantics are converged: model rows delete the *visible
 *   entry* (shared entry for platform, tenant model for org/personal);
 *   underlying provider-model add/remove/rename happens ONLY in the
 *   provider Edit dialog (which pre-validates references and refuses to
 *   half-save). This removes the old "deleted but still there" confusion
 *   where two places could delete the underlying row.
 */

type ScopeBadge = 'platform' | 'org' | 'personal';

type TFn = (key: string, options?: Record<string, unknown>) => string;

/** Fixed provider catalog. Order matches the product spec (screenshot).
 *  slug=null means the custom OpenAI-compatible flow. */
const PROVIDER_CATALOG = [
  {
    slug: 'anthropic',
    name: 'Anthropic',
    descKey: 'aiSettings.descAnthropic'
  },
  {
    slug: 'github-copilot',
    name: 'GitHub Copilot',
    descKey: 'aiSettings.descGithubCopilot'
  },
  { slug: 'openai', name: 'OpenAI', descKey: 'aiSettings.descOpenai' },
  { slug: 'google', name: 'Google', descKey: 'aiSettings.descGoogle' },
  { slug: 'deepseek', name: 'DeepSeek', descKey: 'aiSettings.descDeepseek' },
  {
    slug: 'opencode',
    name: 'OpenCode',
    descKey: 'aiSettings.descOpencode'
  },
  {
    slug: 'openrouter',
    name: 'OpenRouter',
    descKey: 'aiSettings.descOpenrouter'
  },
  {
    slug: 'vercel',
    name: 'Vercel AI Gateway',
    descKey: 'aiSettings.descVercel'
  },
  {
    slug: null,
    name: 'custom',
    nameKey: 'aiSettings.customProviderName',
    descKey: 'aiSettings.descCustom'
  }
] as const;

import { PROVIDER_BRAND_COLORS } from '@/components/provider-brand-colors';
import { userFacingError } from '@/lib/user-error';

function ProviderLogo({ slug }: { slug: string | null | undefined }): React.ReactElement {
  if (!slug) {
    return <Icons.sparkles className='size-4 text-muted-foreground' />;
  }
  const color = PROVIDER_BRAND_COLORS[slug];
  return (
    <svg
      width={20}
      height={20}
      aria-hidden='true'
      style={color ? { color, flexShrink: 0 } : { flexShrink: 0 }}
    >
      <use href={`/provider-icons.svg#${slug}`} />
    </svg>
  );
}

const SCOPE_BADGE_STYLE: Record<ScopeBadge, string> = {
  platform: 'border-blue-500/35 bg-blue-500/10 text-blue-700 dark:text-blue-400',
  org: 'border-violet-500/35 bg-violet-500/10 text-violet-600 dark:text-violet-400',
  personal: 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
};

const scopeLabel = (scope: ScopeBadge, t: TFn): string =>
  scope === 'platform'
    ? t('aiSettings.scopePlatform')
    : scope === 'org'
      ? t('aiSettings.scopeOrg')
      : t('aiSettings.scopePersonal');

interface ModelRow {
  key: string;
  scope: ScopeBadge;
  id: string;
  name: string;
  provider: string;
  providerSlug?: string;
  model: string;
  enabled: boolean;
  isDefault: boolean;
  /** Current org-level default flag (distinct from the platform default). */
  orgDefault?: boolean;
  orgOverrideKey?: string;
  /** Can the current user directly edit/delete this model record. */
  editable: boolean;
  /** Can the current user set an org-level override on this platform model. */
  orgOverrideable: boolean;
  /** Underlying provider model with no shared entry yet: muted row with
   *  only a Promote action (no toggle/rename/delete). */
  unpublished?: boolean;
}

/**
 * One provider group: the provider entity (when known) plus its visible
 * model rows. `providerModels` are the UNDERLYING provider-model rows
 * used by the Edit dialog + sync (backend ids); `rows` are the DISPLAY
 * rows (shared entries for platform, tenant models for org/personal).
 * Ungrouped fallback groups (shared entries whose provider entity can't
 * be resolved) carry no provider actions.
 */
interface ProviderGroupData {
  key: string;
  scope: ScopeBadge;
  providerId?: string;
  name: string;
  slug?: string;
  providerType?: 'native' | 'openai-compatible';
  baseUrl?: string | null;
  nativeSlug?: string;
  hasCredential?: boolean;
  editableProvider: boolean;
  providerModels: Array<{ id: string; name: string; model: string; isActive?: number }>;
  rows: ModelRow[];
}

function ModelEditDialog({
  open,
  onOpenChange,
  title,
  initialName,
  onSave
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  initialName: string;
  onSave: (name: string) => void;
}) {
  const [name, setName] = React.useState(initialName);
  const { t } = useTranslation();
  React.useEffect(() => {
    if (open) setName(initialName);
  }, [open, initialName]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-w-md'>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{t('aiSettings.renameModelDesc')}</DialogDescription>
        </DialogHeader>
        <form
          id='model-edit-form'
          className='space-y-4'
          onSubmit={(event) => {
            event.preventDefault();
            if (!name.trim()) {
              toast.error(t('aiSettings.nameRequired'));
              return;
            }
            onSave(name.trim());
          }}
        >
          <div className='space-y-1.5'>
            <p className='text-body font-normal'>{t('aiSettings.nameLabel')}</p>
            <Input value={name} onChange={(event) => setName(event.target.value)} required />
          </div>
        </form>
        <DialogFooter>
          <Button variant='outline' onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button variant='outline' type='submit' form='model-edit-form'>
            {t('common.saveChanges')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DeleteModelDialog({
  open,
  onOpenChange,
  name,
  isPending,
  onConfirm
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  isPending: boolean;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open={open} onOpenChange={isPending ? undefined : onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className='text-destructive'>{t('aiSettings.deleteModel')}</DialogTitle>
          <DialogDescription>{t('aiSettings.deleteModelDesc', { name })}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type='button'
            variant='outline'
            onClick={() => onOpenChange(false)}
            disabled={isPending}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type='button'
            variant='destructive'
            onClick={onConfirm}
            disabled={isPending}
            isLoading={isPending}
          >
            {t('aiSettings.delete')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ProviderGroup({
  group,
  expanded,
  onToggleExpand,
  onToggleModel,
  onSetDefault,
  onEditRow,
  onDeleteRow,
  onPromoteRow,
  onPromoteUnderlying,
  canPromoteDemote,
  onEditProvider,
  onDeleteProvider
}: {
  group: ProviderGroupData;
  expanded: boolean;
  onToggleExpand: () => void;
  onToggleModel: (row: ModelRow) => void;
  onSetDefault: (row: ModelRow, scope: 'platform' | 'org' | 'personal') => void;
  onEditRow: (row: ModelRow) => void;
  onDeleteRow: (row: ModelRow) => void;
  /** Per-row promote (tenant) / no-op for platform rows (delete reuses onDeleteRow). */
  onPromoteRow: (row: ModelRow) => void;
  /** Promote an unpublished underlying row to a shared entry. */
  onPromoteUnderlying: (row: ModelRow) => void;
  /** platformAdmin: unlocks promote menu items. */
  canPromoteDemote: boolean;
  onEditProvider: () => void;
  onDeleteProvider: () => void;
}): React.ReactElement {
  const { t } = useTranslation();
  const enabledCount = group.rows.filter((m) => m.enabled).length;
  // Controlled popover state: row menus must close BEFORE a Dialog mounts.
  // Otherwise the Base UI Dialog marks the app root (sidebar-wrapper) as
  // aria-hidden while focus is still on the Popover trigger / menu item,
  // and Chrome blocks it: "Blocked aria-hidden on an element because its
  // descendant retained focus". `finalFocus={false}` below stops Base UI
  // from returning focus to the trigger on close; blurActive() moves focus
  // to <body> (outside the soon-hidden subtree) so the Dialog can safely
  // take focus for itself.
  const [providerMenuOpen, setProviderMenuOpen] = React.useState(false);
  const [openRowMenuKey, setOpenRowMenuKey] = React.useState<string | null>(null);
  const blurActive = React.useCallback(() => {
    const active = document.activeElement as HTMLElement | null;
    if (active && typeof active.blur === 'function') active.blur();
  }, []);
  /** Close the row menu, drop focus, then run the menu action. */
  const runRowAction = React.useCallback(
    (row: ModelRow, action: (r: ModelRow) => void) => {
      setOpenRowMenuKey(null);
      blurActive();
      action(row);
    },
    [blurActive]
  );
  /** Close the provider menu, drop focus, then run the menu action. */
  const runProviderAction = React.useCallback(
    (action: () => void) => {
      setProviderMenuOpen(false);
      blurActive();
      action();
    },
    [blurActive]
  );
  return (
    <div className='border-b last:border-b-0'>
      <div className='hover:bg-muted/40 flex w-full items-center gap-3 px-4 py-3 transition-colors'>
        <button
          type='button'
          onClick={onToggleExpand}
          aria-expanded={expanded}
          aria-label={t('aiSettings.toggleProviderAria', { name: group.name })}
          className='flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left'
        >
          <Icons.chevronRight
            className={cn(
              'text-muted-foreground size-3.5 shrink-0 transition-transform',
              expanded && 'rotate-90'
            )}
          />
          <span className='bg-popover flex size-8 shrink-0 items-center justify-center rounded-md'>
            <ProviderLogo slug={group.slug} />
          </span>
          <span className='min-w-0 flex-1 truncate text-body font-normal'>{group.name}</span>
          <Badge
            variant='outline'
            className={cn('shrink-0 font-medium', SCOPE_BADGE_STYLE[group.scope])}
          >
            {scopeLabel(group.scope, t)}
          </Badge>
          <span className='text-muted-foreground shrink-0 text-xs'>
            {t('aiSettings.enabledCount', { enabled: enabledCount, total: group.rows.length })}
          </span>
        </button>
        {group.editableProvider && (
          <Popover open={providerMenuOpen} onOpenChange={setProviderMenuOpen}>
            <PopoverTrigger
              render={
                <button
                  type='button'
                  aria-label={t('aiSettings.manageProviderAria', { name: group.name })}
                  className='text-muted-foreground hover:text-foreground hover:bg-muted inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors'
                >
                  <Icons.ellipsis className='size-4' />
                </button>
              }
            />
            <PopoverContent align='end' className='w-44 p-1' finalFocus={false}>
              <button
                type='button'
                onClick={() => runProviderAction(onEditProvider)}
                className='hover:bg-muted inline-flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs leading-none transition-colors'
              >
                <Icons.edit className='size-3.5' />
                {t('aiSettings.editProvider')}
              </button>
              <button
                type='button'
                onClick={() => runProviderAction(onDeleteProvider)}
                className='text-destructive hover:bg-destructive/10 inline-flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs leading-none transition-colors'
              >
                <Icons.trash className='size-3.5' />
                {t('aiSettings.delete')}
              </button>
            </PopoverContent>
          </Popover>
        )}
      </div>

      {expanded && (
        <ul className='border-t bg-card'>
          {group.rows.map((row, idx) => {
            const canPromoteRow = Boolean(row.unpublished) && canPromoteDemote;
            const hasActions = row.editable || row.orgOverrideable || canPromoteRow;
            return (
              <React.Fragment key={row.key}>
                {idx > 0 && <div role='none' className='mx-4 border-t border-border/50' />}
                <li
                  className={cn(
                    'flex items-center gap-3 px-4 py-3',
                    row.unpublished && 'opacity-70'
                  )}
                >
                  <div className='flex min-w-0 flex-1 items-center gap-2 pl-10'>
                    <p className='truncate text-body font-normal leading-tight'>{row.name}</p>
                    {row.unpublished && (
                      <Badge
                        variant='outline'
                        className='shrink-0 border-dashed px-1.5 py-0.5 text-dense font-medium text-muted-foreground'
                      >
                        {t('aiSettings.unpublishedBadge')}
                      </Badge>
                    )}
                    {row.isDefault && (
                      <Badge
                        variant='outline'
                        className='shrink-0 gap-0.5 border-amber-300/60 bg-amber-50 px-1.5 py-0.5 text-dense font-medium text-amber-700 dark:border-amber-600/40 dark:bg-amber-950/30 dark:text-amber-400'
                      >
                        <Icons.star className='size-2.5' />
                        {t('aiSettings.defaultBadge')}
                      </Badge>
                    )}
                    {/* Scope badge mirrors the provider header: only show it
                        when the row scope differs (e.g. mixed fallback rows).
                        Default always stays. */}
                    {row.scope !== group.scope && !row.isDefault && (
                      <Badge
                        variant='outline'
                        className={cn(
                          'shrink-0 px-1.5 py-0.5 text-dense font-medium',
                          SCOPE_BADGE_STYLE[row.scope]
                        )}
                      >
                        {scopeLabel(row.scope, t)}
                      </Badge>
                    )}
                  </div>
                  <Switch
                    checked={row.enabled}
                    onCheckedChange={() => onToggleModel(row)}
                    disabled={!row.editable && !row.orgOverrideable}
                    aria-label={
                      row.enabled
                        ? t('aiSettings.disableModelAria', { name: row.name })
                        : t('aiSettings.enableModelAria', { name: row.name })
                    }
                  />
                  {hasActions && (
                    <Popover
                      open={openRowMenuKey === row.key}
                      onOpenChange={(open) => setOpenRowMenuKey(open ? row.key : null)}
                    >
                      <PopoverTrigger
                        render={
                          <button
                            type='button'
                            aria-label={t('aiSettings.moreOptionsAria', { name: row.name })}
                            className='text-muted-foreground hover:text-foreground hover:bg-muted inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors'
                          >
                            <Icons.ellipsis className='size-3.5' />
                          </button>
                        }
                      />
                      <PopoverContent align='end' className='w-52 p-1' finalFocus={false}>
                        {/* Unpublished underlying row: the only action is promoting it */}
                        {row.unpublished && canPromoteRow && (
                          <button
                            type='button'
                            onClick={() => runRowAction(row, onPromoteUnderlying)}
                            className='hover:bg-muted inline-flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs leading-none transition-colors'
                          >
                            <Icons.arrowUp className='size-3.5' />
                            {t('aiSettings.promoteToPlatform')}
                          </button>
                        )}
                        {/* Org admin overriding a platform model */}
                        {row.orgOverrideable && !row.editable && row.enabled && !row.orgDefault && (
                          <button
                            type='button'
                            onClick={() => runRowAction(row, (r) => onSetDefault(r, 'org'))}
                            className='hover:bg-muted inline-flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs leading-none transition-colors'
                          >
                            <Icons.star className='size-3.5' />
                            {t('aiSettings.setAsOrgDefault')}
                          </button>
                        )}
                        {/* Platform admin or editable tenant model */}
                        {row.editable && (
                          <>
                            {row.enabled && !row.isDefault && (
                              <button
                                type='button'
                                onClick={() =>
                                  runRowAction(row, (r) =>
                                    onSetDefault(
                                      r,
                                      r.scope === 'platform'
                                        ? 'platform'
                                        : r.scope === 'org'
                                          ? 'org'
                                          : 'personal'
                                    )
                                  )
                                }
                                className='hover:bg-muted inline-flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs leading-none transition-colors'
                              >
                                <Icons.star className='size-3.5' />
                                {row.scope === 'platform'
                                  ? t('aiSettings.setAsPlatformDefault')
                                  : row.scope === 'org'
                                    ? t('aiSettings.setAsOrgDefault')
                                    : t('aiSettings.setAsPersonalDefault')}
                              </button>
                            )}
                            {canPromoteDemote && row.scope !== 'platform' && (
                              <button
                                type='button'
                                onClick={() => runRowAction(row, onPromoteRow)}
                                className='hover:bg-muted inline-flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs leading-none transition-colors'
                              >
                                <Icons.arrowUp className='size-3.5' />
                                {t('aiSettings.promoteToPlatform')}
                              </button>
                            )}
                            <button
                              type='button'
                              onClick={() => runRowAction(row, onEditRow)}
                              className='hover:bg-muted inline-flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs leading-none transition-colors'
                            >
                              <Icons.edit className='size-3.5' />
                              {t('aiSettings.rename')}
                            </button>
                            <button
                              type='button'
                              onClick={() => runRowAction(row, onDeleteRow)}
                              className='text-destructive hover:bg-destructive/10 inline-flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs leading-none transition-colors'
                            >
                              <Icons.trash className='size-3.5' />
                              {t('aiSettings.delete')}
                            </button>
                          </>
                        )}
                      </PopoverContent>
                    </Popover>
                  )}
                </li>
              </React.Fragment>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function toEditValues(group: ProviderGroupData): ProviderEditValues {
  return {
    id: group.providerId ?? group.key,
    providerType: group.providerType ?? 'openai-compatible',
    name: group.name,
    baseUrl: group.baseUrl,
    nativeSlug: group.nativeSlug,
    models: group.providerModels.map(({ id, name, model }) => ({ id, name, model }))
  };
}

/**
 * Brings the backend model list in sync with the form submission.
 * Entries are matched by backend id (carried through the form), NOT by
 * model string:
 * - rename (name changed) -> PATCH name. Platform renames also propagate
 *   to linked shared entries so the name shown under the expanded
 *   provider always matches what was edited here.
 * - model-string changed -> platform: PATCH the underlying row AND
 *   propagate the new string to every linked shared row (their snapshot
 *   is the live routing key -- leaving it stale would strand the expanded
 *   list and silently keep calling the old id; UNIQUE collisions 409
 *   loudly instead of merging); tenant: delete + recreate (tenant
 *   strings are read live, no snapshots, and the backend has no
 *   reference guard).
 * - removed entries -> DELETE (platform callers pre-check references).
 * - new entries (no id) -> create.
 */
async function syncModels(
  group: Pick<ProviderGroupData, 'providerId' | 'scope' | 'providerModels'>,
  payloadModels: Array<{ id?: string; name: string; model: string }>,
  linkedSharedIds: Map<string, string[]>
): Promise<void> {
  const existingById = new Map((group.providerModels ?? []).map((m) => [m.id, m]));
  const clean = payloadModels.filter((m) => m.name.trim() && m.model.trim());
  const payloadById = new Map(
    clean.filter((m) => m.id && existingById.has(m.id)).map((m) => [m.id as string, m])
  );
  const added = clean.filter((m) => !m.id || !existingById.has(m.id));
  const removed = (group.providerModels ?? []).filter((m) => !payloadById.has(m.id));

  // Renames (and platform id-changes, pre-checked by the caller).
  for (const [id, entry] of payloadById) {
    const current = existingById.get(id);
    if (!current) continue;
    const nameChanged = current.name !== entry.name;
    const modelChanged = current.model !== entry.model;
    if (!nameChanged && !modelChanged) continue;
    if (group.scope === 'platform') {
      const patch: Record<string, string> = {};
      if (nameChanged) patch.name = entry.name;
      if (modelChanged) patch.model = entry.model;
      await updateAiProviderModel(id, patch);
      // Propagate renames AND id changes to linked shared rows so the
      // expanded list always matches what was edited here.
      if (nameChanged || modelChanged) {
        const sharedPatch: { name?: string; model?: string } = {};
        if (nameChanged) sharedPatch.name = entry.name;
        if (modelChanged) sharedPatch.model = entry.model;
        for (const sharedId of linkedSharedIds.get(id) ?? []) {
          await updateSharedAiModel(sharedId, sharedPatch);
        }
      }
    } else if (modelChanged) {
      // Tenant PATCH has no `model` field: recreate under a new id.
      await deleteOrgProviderModel(id);
      if (!group.providerId) continue;
      await addOrgProviderModel(group.providerId, { name: entry.name, model: entry.model });
    } else {
      await updateOrgProviderModel(id, { name: entry.name });
    }
  }

  // Delete models that were removed from the form
  for (const m of removed) {
    if (group.scope === 'platform') {
      await deleteAiProviderModel(m.id);
    } else {
      await deleteOrgProviderModel(m.id);
    }
  }

  // Add models that are new
  for (const entry of added) {
    if (group.scope === 'platform') {
      if (!group.providerId) continue;
      const created = await createAiProviderModel({
        providerId: group.providerId,
        name: entry.name,
        model: entry.model
      });
      // Auto-publish so the new model shows under the expanded provider
      // immediately -- previously this required a manual promote step and
      // the model stayed invisible. A stale duplicate shared entry 409s
      // here; that only means the model is already visible, so skip it
      // instead of failing the whole save.
      try {
        await createSharedAiModel({
          name: created.name,
          providerModelId: created.id,
          enabled: true,
          isDefault: false
        });
      } catch (error) {
        if (!(error instanceof Error && /already registered/i.test(error.message))) throw error;
      }
    } else {
      if (!group.providerId) continue;
      await addOrgProviderModel(group.providerId, { name: entry.name, model: entry.model });
    }
  }
}

export function AiConnectionsPage({
  platformAdmin,
  organizationAdmin,
  organizationMember
}: {
  platformAdmin: boolean;
  organizationAdmin: boolean;
  organizationMember: boolean;
}): React.ReactElement {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [connectOpen, setConnectOpen] = React.useState(false);
  const [openCount, setOpenCount] = React.useState(0);
  const [editingKey, setEditingKey] = React.useState<string | null>(null);
  const [preselected, setPreselected] = React.useState<{
    mode: 'catalog' | 'custom';
    nativeSlug?: string;
  } | null>(null);
  const [editingRow, setEditingRow] = React.useState<ModelRow | null>(null);
  const [deleteRow, setDeleteRow] = React.useState<ModelRow | null>(null);
  const [deleteProviderGroup, setDeleteProviderGroup] = React.useState<ProviderGroupData | null>(
    null
  );
  const [isDeletingProvider, setIsDeletingProvider] = React.useState(false);
  const [expandedProviders, setExpandedProviders] = React.useState<Set<string>>(() => {
    try {
      const stored =
        localStorage.getItem('chainlake:connections:expanded') ??
        localStorage.getItem('chainlake:models-tab:expanded');
      return stored ? new Set(JSON.parse(stored) as string[]) : new Set();
    } catch {
      return new Set();
    }
  });

  const { data: sharedModels = [] } = useQuery(sharedAiModelsQueryOptions());
  const { data: platformProviderModels = [] } = useQuery(aiProviderModelsQueryOptions());
  const { data: platformProviders = [] } = useQuery(aiProvidersQueryOptions());
  const { data: orgModels = [] } = useQuery({
    ...organizationAiModelsQueryOptions(),
    enabled: organizationMember
  });
  const { data: orgProviders = [] } = useQuery({
    queryKey: ['ai-settings', 'org-providers', 'org'],
    queryFn: () => getOrgProviders('org')
  });
  const { data: personalProviders = [] } = useQuery({
    queryKey: ['ai-settings', 'org-providers', 'personal'],
    queryFn: () => getOrgProviders('personal')
  });

  // Awaited everywhere below BEFORE toasts close dialogs: invalidation
  // alone only schedules a background refetch, so closing on it can
  // leave the list showing pre-save data ("saved but nothing changed").
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: aiSettingsKeys.all });
    await queryClient.invalidateQueries({ queryKey: ['ai-settings', 'org-providers'] });
    invalidateAgentModels(queryClient);
  };

  // No page-level header actions: "Connect provider" lives contextually
  // on each catalog entry below, and promoting happens per model row.
  // (Standalone header entries were removed -- they duplicated what each
  // row/group already offers in place.)

  // ---- model-row mutations (shared entries + tenant models) ----

  const platformUpdate = useMutation({
    mutationFn: ({
      model,
      nextEnabled,
      nextDefault
    }: {
      model: SharedAiModel;
      nextEnabled: boolean;
      nextDefault: boolean;
    }) => updateSharedAiModel(model.id, { enabled: nextEnabled, isDefault: nextDefault }),
    onSuccess: () => {
      void refresh();
    },
    onError: (error) => toast.error(userFacingError(error))
  });
  // Renaming a shared entry also renames the underlying provider model
  // (display-only on both sides), so the name edited under the expanded
  // provider always matches. Deletes cascade to the underlying row only
  // when nothing else references it (see platformDelete below).
  const platformRename = useMutation({
    mutationFn: async ({ id, name }: { id: string; name: string }) => {
      await updateSharedAiModel(id, { name });
      const providerModelId = platformById.get(id)?.providerModelId;
      if (providerModelId) {
        await updateAiProviderModel(providerModelId, { name });
      }
    },
    onSuccess: () => {
      refresh();
      setEditingRow(null);
      toast.success(t('aiSettings.modelRenamed'));
    },
    onError: (error) => toast.error(userFacingError(error))
  });
  // Deletes the shared entry (and the underlying provider model when
  // nothing else references it: if other shared
  // entries still point at it, it stays configured under the provider.
  // A stale read can still 409 the cascade DELETE -- the awaited
  // refresh() then shows the truth and the error toast carries the
  // backend message.
  const platformDelete = useMutation({
    mutationFn: async (model: SharedAiModel) => {
      await deleteSharedAiModel(model.id);
      const providerModelId = model.providerModelId;
      if (!providerModelId) return;
      const others = sharedModels.filter(
        (s) => s.id !== model.id && s.providerModelId === providerModelId
      );
      if (others.length === 0) {
        await deleteAiProviderModel(providerModelId);
      }
    },
    onSuccess: async () => {
      await refresh();
      setDeleteRow(null);
      toast.success(t('aiSettings.platformModelRemoved'));
    },
    onError: (error) => toast.error(userFacingError(error))
  });

  const orgOverride = useMutation({
    mutationFn: ({
      modelId,
      nextEnabled,
      nextDefault
    }: {
      modelId: string;
      nextEnabled: boolean;
      nextDefault: boolean;
    }) => updateOrganizationAiModel(modelId, nextEnabled, nextDefault),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: aiSettingsKeys.organization() });
      invalidateAgentModels(queryClient);
      toast.success(t('aiSettings.orgModelPolicyUpdated'));
    },
    onError: (error) => toast.error(userFacingError(error))
  });

  const tenantUpdate = useMutation({
    mutationFn: ({
      row,
      nextEnabled,
      nextDefault
    }: {
      row: ModelRow;
      nextEnabled: boolean;
      nextDefault: boolean;
    }) => updateOrgProviderModel(row.id, { isActive: nextEnabled, isDefault: nextDefault }),
    onSuccess: () => {
      void refresh();
    },
    onError: (error) => toast.error(userFacingError(error))
  });
  const tenantRename = useMutation({
    mutationFn: ({ row, name }: { row: ModelRow; name: string }) =>
      updateOrgProviderModel(row.id, { name }),
    onSuccess: async () => {
      await refresh();
      setEditingRow(null);
      toast.success(t('aiSettings.modelRenamed'));
    },
    onError: (error) => toast.error(userFacingError(error))
  });
  // Deletes the tenant model ENTRY. Underlying provider-model add/remove
  // for tenant scopes also lives in the provider Edit dialog now.
  const tenantDelete = useMutation({
    mutationFn: (row: ModelRow) => deleteOrgProviderModel(row.id),
    onSuccess: async () => {
      await refresh();
      setDeleteRow(null);
      toast.success(t('aiSettings.modelRemoved'));
    },
    onError: (error) => toast.error(userFacingError(error))
  });

  // Promotes one tenant model row to a platform shared entry (per-row
  // replacement for the old standalone promote dialog). A duplicate
  // (already promoted) 409s with the backend message.
  const promoteTenantRow = useMutation({
    mutationFn: (row: ModelRow) =>
      createSharedAiModel({
        name: row.name,
        orgProviderModelId: row.id,
        enabled: row.enabled,
        isDefault: false
      }),
    onSuccess: async () => {
      await refresh();
      toast.success(t('aiSettings.modelPublished'));
    },
    onError: (error) => toast.error(userFacingError(error))
  });

  // Promotes an unpublished underlying platform row: creates the shared
  // entry so the model becomes visible/usable. After refresh the muted
  // row is replaced by the regular shared row.
  const promoteUnderlyingRow = useMutation({
    mutationFn: (row: ModelRow) =>
      createSharedAiModel({
        name: row.name,
        providerModelId: row.id,
        enabled: row.enabled,
        isDefault: false
      }),
    onSuccess: async () => {
      await refresh();
      toast.success(t('aiSettings.modelPublished'));
    },
    onError: (error) => toast.error(userFacingError(error))
  });

  // ---- provider mutations (connect / edit / delete) ----

  const createPlatform = useMutation({
    mutationFn: (payload: ProviderConnectPayload) =>
      createAiProvider({
        name: payload.name,
        slug: payload.slug ?? `custom-${payload.name.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`,
        providerType: payload.providerType,
        baseUrl: payload.baseUrl,
        credentialAlias: 'default',
        apiKey: payload.apiKey
      }),
    onSuccess: refresh
  });

  const createTenant = useMutation({
    mutationFn: ({
      scope,
      payload
    }: {
      scope: 'org' | 'personal';
      payload: ProviderConnectPayload;
    }) =>
      createOrgProvider({
        scope,
        name: payload.name,
        providerType: payload.providerType,
        slug: payload.providerType === 'native' ? payload.slug : undefined,
        baseUrl: payload.baseUrl,
        apiKey: payload.apiKey
      }),
    onSuccess: refresh
  });

  const handleSubmit = (scope: ProviderScope) => async (payload: ProviderConnectPayload) => {
    try {
      let createdId: string;
      let createdScope: ScopeBadge;
      if (scope === 'platform') {
        const created = await createPlatform.mutateAsync(payload);
        createdId = created.id;
        createdScope = 'platform';
      } else {
        const created = await createTenant.mutateAsync({ scope, payload });
        createdId = created.id;
        createdScope = scope;
      }
      await syncModels(
        { providerId: createdId, scope: createdScope, providerModels: [] },
        payload.models,
        new Map()
      );
      await refresh();
      // Connected toast goes LAST, after models + fresh list.
      toast.success(
        t(
          scope === 'platform'
            ? 'aiSettings.platformProviderConnected'
            : scope === 'org'
              ? 'aiSettings.orgProviderConnected'
              : 'aiSettings.personalProviderConnected'
        )
      );
    } catch (error) {
      // Rethrow for the same reason as handleEditSubmit: single toast,
      // dialog stays open.
      throw error instanceof Error ? error : new Error(t('aiSettings.providerConnectFailed'));
    }
  };

  const handleEditSubmit =
    (group: ProviderGroupData) => async (payload: ProviderConnectPayload) => {
      // Pre-validate REMOVALS before writing anything: dropping a
      // platform row still referenced by shared rows would 409 in
      // syncModels below, after the provider PATCH already succeeded --
      // leaving half-applied state plus a misleading success toast.
      // THROW (don't toast+return): the flow catches errors into a single
      // toast and, crucially, keeps the dialog open with the form intact.
      // ID edits need no pre-check: syncModels propagates the new string
      // to every linked shared row, so nothing strands. Renames are
      // always fine (display-only, propagated the same way).
      if (group.scope === 'platform') {
        const usersByProviderModel = new Map<string, string[]>();
        for (const sm of sharedModels) {
          if (!sm.providerModelId) continue;
          const users = usersByProviderModel.get(sm.providerModelId) ?? [];
          users.push(sm.name);
          usersByProviderModel.set(sm.providerModelId, users);
        }
        const clean = payload.models.filter((m) => m.name.trim() && m.model.trim());
        const existingById = new Map((group.providerModels ?? []).map((m) => [m.id, m]));
        const keptIds = new Set(
          clean.filter((m) => m.id && existingById.has(m.id)).map((m) => m.id as string)
        );
        const blockedRemoved = (group.providerModels ?? []).filter(
          (m) => !keptIds.has(m.id) && (usersByProviderModel.get(m.id) ?? []).length > 0
        );
        if (blockedRemoved.length > 0) {
          const detail = blockedRemoved
            .map((m) => `${m.name} (${(usersByProviderModel.get(m.id) ?? []).join(', ')})`)
            .join('; ');
          throw new Error(t('aiSettings.providerModelInUse', { detail }));
        }
      }
      try {
        const linkedSharedIds = new Map<string, string[]>();
        if (group.scope === 'platform') {
          for (const sm of sharedModels) {
            if (!sm.providerModelId) continue;
            const ids = linkedSharedIds.get(sm.providerModelId) ?? [];
            ids.push(sm.id);
            linkedSharedIds.set(sm.providerModelId, ids);
          }
        }
        if (group.scope === 'platform') {
          if (!group.providerId) return;
          const patch: Record<string, unknown> = { name: payload.name };
          if (payload.baseUrl !== undefined) patch.baseUrl = payload.baseUrl;
          await updateAiProvider(group.providerId, patch);
          if (payload.apiKey) {
            await updateAiProvider(group.providerId, { apiKey: payload.apiKey });
          }
        } else {
          if (!group.providerId) return;
          await updateOrgProvider(group.providerId, {
            name: payload.name,
            baseUrl: payload.baseUrl ?? null
          });
          if (payload.apiKey) {
            await rotateOrgProviderCredential(group.providerId, payload.apiKey);
          }
        }
        await syncModels(group, payload.models, linkedSharedIds);
        await queryClient.invalidateQueries({ queryKey: ['ai-settings', 'org-providers', 'org'] });
        await refresh();
        // Success toast goes LAST: only when provider PATCH, credential
        // rotation, and model sync all applied.
        toast.success(
          t(
            group.scope === 'platform'
              ? 'aiSettings.platformProviderUpdated'
              : group.scope === 'org'
                ? 'aiSettings.orgProviderUpdated'
                : 'aiSettings.personalProviderUpdated'
          )
        );
        setEditingKey(null);
      } catch (error) {
        // Rethrow (don't toast here): the flow catches into ONE toast and
        // keeps the dialog open with the form intact. Toasting here too
        // would double-toast, and swallowing would close the dialog on a
        // half-applied save.
        throw error instanceof Error ? error : new Error(t('aiSettings.providerUpdateFailed'));
      }
    };

  const handleEditDelete = (group: ProviderGroupData) => async () => {
    if (isDeletingProvider) return;
    setIsDeletingProvider(true);
    try {
      if (group.scope === 'platform') {
        if (!group.providerId) return;
        // Cascade: the confirm dialog already listed the counts; the
        // backend removes underlying models + their shared listings.
        await deleteAiProvider(group.providerId, true);
      } else {
        if (!group.providerId) return;
        await deleteOrgProvider(group.providerId);
      }
      await refresh();
      setEditingKey(null);
      setConnectOpen(false);
      setDeleteProviderGroup(null);
      toast.success(t('aiSettings.providerDeleted'));
    } catch (error) {
      toast.error(userFacingError(error, t('aiSettings.providerDeleteFailed')));
    } finally {
      setIsDeletingProvider(false);
    }
  };

  // ---- grouping: one group per provider entity, models underneath ----

  // platform provider-model id -> platform provider id
  const platformProviderByModel = React.useMemo(
    () => new Map(platformProviderModels.map((m) => [m.id, m.providerId])),
    [platformProviderModels]
  );
  // shared-model id -> platform provider id (via its providerModelId)
  const providerIdBySharedId = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const s of sharedModels) {
      if (!s.providerModelId) continue;
      const pid = platformProviderByModel.get(s.providerModelId);
      if (pid) map.set(s.id, pid);
    }
    return map;
  }, [sharedModels, platformProviderByModel]);
  const platformById = new Map(sharedModels.map((m) => [m.id, m]));
  const orgOverrideByModel = new Map(orgModels.map((m: OrganizationAiModel) => [m.id, m]));

  // Hard-off semantics: the platform `enabled` flag is the master switch.
  // A globally-disabled model is invisible to non-platform-admins, and an
  // org override can never re-enable it (AND, not override-wins).
  const visibleSharedModels = platformAdmin
    ? sharedModels
    : sharedModels.filter((m) => Boolean(m.enabled));
  const platformRows: ModelRow[] = visibleSharedModels.map((m) => {
    const override = orgOverrideByModel.get(m.id);
    const orgHasDefault = [...orgOverrideByModel.values()].some(
      (o) => o.organizationDefault === 1 && o.organizationEnabled !== 0
    );
    const globalEnabled = Boolean(m.enabled);
    const orgEnabled = override ? override.organizationEnabled !== 0 : true;
    const enabled = globalEnabled && orgEnabled;
    const baseIsDefault = override
      ? orgHasDefault
        ? override.organizationDefault === 1
        : Boolean(m.isDefault)
      : Boolean(m.isDefault);
    // A disabled model is never shown as default.
    const isDefault = enabled && baseIsDefault;
    const orgDefault = override ? override.organizationDefault === 1 : undefined;
    return {
      key: `platform-${m.id}`,
      scope: 'platform',
      id: m.id,
      name: m.name,
      provider: m.provider,
      model: m.model,
      enabled,
      isDefault,
      orgDefault,
      orgOverrideKey: override?.id,
      editable: platformAdmin,
      // Org admin (not platform admin) can set org-level overrides on platform models
      orgOverrideable: organizationAdmin && !platformAdmin
    };
  });

  const groups: ProviderGroupData[] = [];

  for (const p of platformProviders) {
    const providerModels = platformProviderModels
      .filter((m) => m.providerId === p.id)
      .map((m) => ({ id: m.id, name: m.name, model: m.model, isActive: m.isActive }));
    const rows = platformRows.filter((r) => providerIdBySharedId.get(r.id) === p.id);
    // Underlying rows with no shared entry yet (created before
    // auto-publish, or deleted without cascade): show them muted with a
    // one-click Promote instead of leaving them invisible.
    const linkedIds = new Set(
      sharedModels
        .filter((s) => s.providerModelId && platformProviderByModel.get(s.providerModelId) === p.id)
        .map((s) => s.providerModelId as string)
    );
    for (const m of providerModels) {
      if (linkedIds.has(m.id)) continue;
      // Unpublished underlying rows are platform-admin tooling (one-click
      // Promote): hidden from everyone else.
      if (!platformAdmin) continue;
      rows.push({
        key: `unpublished-${m.id}`,
        scope: 'platform',
        id: m.id,
        name: m.name,
        provider: p.name,
        model: m.model,
        enabled: Boolean(m.isActive),
        isDefault: false,
        editable: false,
        orgOverrideable: false,
        unpublished: true
      });
    }
    groups.push({
      key: `platform-${p.id}`,
      scope: 'platform',
      providerId: p.id,
      name: p.name,
      slug: p.providerType === 'native' ? p.slug : undefined,
      providerType: p.providerType,
      baseUrl: p.baseUrl,
      nativeSlug: p.providerType === 'native' ? p.slug : undefined,
      editableProvider: platformAdmin,
      providerModels,
      rows
    });
  }

  // Shared entries whose provider entity can't be resolved stay manageable
  // in name-keyed fallback groups (same coverage as the old Models page,
  // which grouped purely by provider name).
  const resolvedSharedIds = new Set(groups.flatMap((g) => g.rows.map((r) => r.id)));
  const fallbackByName = new Map<string, ModelRow[]>();
  for (const row of platformRows) {
    if (resolvedSharedIds.has(row.id)) continue;
    const list = fallbackByName.get(row.provider) ?? [];
    list.push(row);
    fallbackByName.set(row.provider, list);
  }
  for (const [name, rows] of fallbackByName) {
    groups.push({
      key: `ungrouped-${name}`,
      scope: 'platform',
      name,
      editableProvider: false,
      providerModels: [],
      rows
    });
  }

  const toTenantGroup = (provider: OrgProvider, scope: 'org' | 'personal'): ProviderGroupData => ({
    key: `${scope}-${provider.id}`,
    scope,
    providerId: provider.id,
    name: provider.name,
    slug: provider.nativeProviderSlug,
    providerType: provider.providerType,
    baseUrl: provider.baseUrl,
    nativeSlug: provider.nativeProviderSlug,
    hasCredential: provider.hasCredential,
    editableProvider: scope === 'org' ? organizationAdmin : true,
    providerModels: provider.models.map((m) => ({ id: m.id, name: m.name, model: m.model })),
    rows: provider.models.map((model) => ({
      key: `${scope}-${model.id}`,
      scope,
      id: model.id,
      name: model.name,
      provider: provider.name,
      providerSlug: provider.nativeProviderSlug,
      model: model.model,
      enabled: Boolean(model.isActive),
      isDefault: Boolean(model.isDefault),
      editable: scope === 'org' ? organizationAdmin : true,
      orgOverrideable: false
    }))
  });
  for (const provider of orgProviders) groups.push(toTenantGroup(provider, 'org'));
  for (const provider of personalProviders) groups.push(toTenantGroup(provider, 'personal'));

  // Non-platform-admins never see globally-disabled platform models (filtered
  // above), so drop platform groups left with zero visible rows instead of
  // rendering empty "0/0" headers. `groups` itself stays unfiltered for
  // connected-slug detection below.
  const visibleGroups = platformAdmin
    ? groups
    : groups.filter((g) => g.scope !== 'platform' || g.rows.length > 0);

  const toggleGroup = (key: string) => {
    setExpandedProviders((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      try {
        localStorage.setItem('chainlake:connections:expanded', JSON.stringify([...next]));
      } catch {}
      return next;
    });
  };

  const handleToggleModel = (row: ModelRow) => {
    const nextEnabled = !row.enabled;
    const nextDefault = nextEnabled ? row.isDefault : false;

    if (row.orgOverrideable && !row.editable) {
      // Org admin toggling a platform model (UPSERT org override)
      const orgCurrentDefault = row.orgDefault ?? false;
      orgOverride.mutate({
        modelId: row.id,
        nextEnabled,
        nextDefault: nextEnabled ? orgCurrentDefault : false
      });
    } else if (row.scope === 'platform') {
      const sharedModel = platformById.get(row.id);
      if (sharedModel) platformUpdate.mutate({ model: sharedModel, nextEnabled, nextDefault });
    } else {
      tenantUpdate.mutate({ row, nextEnabled, nextDefault });
    }
  };

  const handleSetDefault = (row: ModelRow, scope: 'platform' | 'org' | 'personal') => {
    if (scope === 'org' && row.orgOverrideable && !row.editable) {
      // Org admin sets org-level default on a platform model
      orgOverride.mutate({ modelId: row.id, nextEnabled: true, nextDefault: true });
    } else if (row.scope === 'platform') {
      const sharedModel = platformById.get(row.id);
      if (sharedModel)
        platformUpdate.mutate({ model: sharedModel, nextEnabled: true, nextDefault: true });
    } else {
      tenantUpdate.mutate({ row, nextEnabled: true, nextDefault: true });
    }
  };

  const handleDeleteConfirm = () => {
    if (!deleteRow) return;
    if (deleteRow.scope === 'platform') platformDelete.mutate(platformById.get(deleteRow.id)!);
    else tenantDelete.mutate(deleteRow);
  };

  // Derive editing group from live query data so it always reflects the
  // latest fetched models — a stored snapshot wouldn't update after save.
  const editingGroup = editingKey ? (groups.find((g) => g.key === editingKey) ?? null) : null;

  const defaultScope: ProviderScope = platformAdmin
    ? 'platform'
    : organizationAdmin
      ? 'org'
      : 'personal';

  // Slugs already connected at any scope — hide Connect button for these.
  const connectedSlugs = new Set(
    groups.filter((g) => g.nativeSlug).map((g) => g.nativeSlug as string)
  );

  return (
    <Card className='border-0 bg-transparent shadow-none'>
      <CardContent className='space-y-6 px-0'>
        {visibleGroups.length > 0 ? (
          <div className='overflow-hidden rounded-lg border bg-card'>
            {visibleGroups.map((group) => (
              <ProviderGroup
                key={group.key}
                group={group}
                expanded={expandedProviders.has(group.key)}
                onToggleExpand={() => toggleGroup(group.key)}
                onToggleModel={handleToggleModel}
                onSetDefault={handleSetDefault}
                onEditRow={(row) => setEditingRow(row)}
                onDeleteRow={(row) => setDeleteRow(row)}
                onPromoteRow={(row) => promoteTenantRow.mutate(row)}
                onPromoteUnderlying={(row) => promoteUnderlyingRow.mutate(row)}
                canPromoteDemote={platformAdmin}
                onEditProvider={() => {
                  setExpandedProviders((prev) => {
                    const next = new Set(prev);
                    next.add(group.key);
                    try {
                      localStorage.setItem(
                        'chainlake:connections:expanded',
                        JSON.stringify([...next])
                      );
                    } catch {}
                    return next;
                  });
                  setEditingKey(group.key);
                  setPreselected(null);
                  setOpenCount((c) => c + 1);
                  setConnectOpen(true);
                }}
                onDeleteProvider={() => setDeleteProviderGroup(group)}
              />
            ))}
          </div>
        ) : (
          <p className='text-muted-foreground rounded-lg border border-dashed py-6 text-center text-body'>
            {t('aiSettings.noModelsConfigured')}
          </p>
        )}

        <section>
          <p className='text-muted-foreground mb-2 text-dense font-medium uppercase tracking-wider'>
            {t('aiSettings.availableProviders')}
          </p>
          <ul className='divide-y divide-border rounded-lg border bg-card px-4'>
            {PROVIDER_CATALOG.map((item) => {
              const isConnected = item.slug !== null && connectedSlugs.has(item.slug);
              return (
                <li key={item.slug ?? 'custom'} className='flex items-center gap-3 py-3'>
                  <span
                    className='bg-muted/50 flex size-8 shrink-0 items-center justify-center rounded-md'
                    aria-hidden='true'
                  >
                    <ProviderLogo slug={item.slug ?? null} />
                  </span>
                  <div className='min-w-0 flex-1'>
                    <p className='text-body leading-tight font-normal truncate'>
                      {'nameKey' in item ? t(item.nameKey) : item.name}
                      {item.slug === null && (
                        <Badge
                          variant='outline'
                          className='ml-2 bg-sidebar-hover dark:bg-sidebar-hover/50 text-dense'
                        >
                          {t('aiSettings.customBadge')}
                        </Badge>
                      )}
                    </p>
                    <p className='text-muted-foreground mt-1 truncate text-body leading-tight'>
                      {t(item.descKey)}
                    </p>
                  </div>
                  {isConnected ? (
                    <Badge
                      variant='outline'
                      className='border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                    >
                      {t('aiSettings.connectedBadge')}
                    </Badge>
                  ) : (
                    <Button
                      size='sm'
                      variant='outline'
                      onClick={() => {
                        setEditingKey(null);
                        setPreselected(
                          item.slug !== null
                            ? { mode: 'catalog', nativeSlug: item.slug }
                            : { mode: 'custom' }
                        );
                        setOpenCount((c) => c + 1);
                        setConnectOpen(true);
                      }}
                    >
                      <Icons.add className='size-3.5' />
                      {t('aiSettings.connect')}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      </CardContent>

      {editingRow && (
        <ModelEditDialog
          open
          onOpenChange={(open) => {
            if (!open) setEditingRow(null);
          }}
          title={
            editingRow.scope === 'platform'
              ? t('aiSettings.renamePlatformModelTitle')
              : editingRow.scope === 'org'
                ? t('aiSettings.renameOrgModelTitle')
                : t('aiSettings.renamePersonalModelTitle')
          }
          initialName={editingRow.name}
          onSave={(name) => {
            if (editingRow.scope === 'platform') {
              platformRename.mutate({ id: editingRow.id, name });
            } else {
              tenantRename.mutate({ row: editingRow, name });
            }
          }}
        />
      )}

      {deleteRow && (
        <DeleteModelDialog
          open
          onOpenChange={(open) => {
            if (!open) setDeleteRow(null);
          }}
          name={deleteRow.name}
          isPending={platformDelete.isPending || tenantDelete.isPending}
          onConfirm={handleDeleteConfirm}
        />
      )}

      {deleteProviderGroup && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !isDeletingProvider) setDeleteProviderGroup(null);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle className='text-destructive'>
                {t('aiSettings.deleteProvider')}
              </DialogTitle>
              <DialogDescription>
                {deleteProviderGroup.scope === 'platform'
                  ? t('aiSettings.deleteProviderDescPlatform', {
                      name: deleteProviderGroup.name,
                      models: deleteProviderGroup.providerModels.length,
                      shared: sharedModels.filter((sm) =>
                        deleteProviderGroup.providerModels.some((m) => m.id === sm.providerModelId)
                      ).length
                    })
                  : t('aiSettings.deleteProviderDescTenant', {
                      name: deleteProviderGroup.name,
                      models: deleteProviderGroup.providerModels.length
                    })}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                type='button'
                variant='outline'
                onClick={() => setDeleteProviderGroup(null)}
                disabled={isDeletingProvider}
              >
                {t('common.cancel')}
              </Button>
              <Button
                type='button'
                variant='destructive'
                disabled={isDeletingProvider}
                isLoading={isDeletingProvider}
                onClick={() => {
                  void handleEditDelete(deleteProviderGroup)();
                }}
              >
                {t('aiSettings.delete')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      <ProviderConnectFlow
        open={connectOpen}
        onOpenChange={(next) => {
          setConnectOpen(next);
          if (!next) {
            setEditingKey(null);
            setPreselected(null);
          }
        }}
        openKey={openCount}
        scope={editingGroup?.scope ?? defaultScope}
        editing={editingGroup ? toEditValues(editingGroup) : undefined}
        preselected={editingGroup ? undefined : (preselected ?? undefined)}
        onSubmit={editingGroup ? handleEditSubmit(editingGroup) : handleSubmit(defaultScope)}
        onDelete={editingGroup ? handleEditDelete(editingGroup) : undefined}
        deleteDescription={
          editingGroup
            ? editingGroup.scope === 'platform'
              ? t('aiSettings.deleteProviderDescPlatform', {
                  name: editingGroup.name,
                  models: editingGroup.providerModels.length,
                  shared: sharedModels.filter((sm) =>
                    editingGroup.providerModels.some((m) => m.id === sm.providerModelId)
                  ).length
                })
              : t('aiSettings.deleteProviderDescTenant', {
                  name: editingGroup.name,
                  models: editingGroup.providerModels.length
                })
            : undefined
        }
      />
    </Card>
  );
}
