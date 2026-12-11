'use client';

// Unified composer model + thinking-strength selector built on the official
// ModelSelector element pattern (standalone/controlled lane):
// https://www.assistant-ui.com/elements/model-selector
//
// One popover: provider-grouped models (tier badge + instant hover detail
// card, same as the retired AuiModelPicker) with a Thinking row for models
// that declare reasoning efforts (replaces the retired standalone
// AuiVariantPicker button). Selection state stays in React (model +
// useModelVariant) and keeps feeding the gateway through the existing
// paths — the element itself never touches the send pipeline.

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useAui } from '@assistant-ui/react';

import { Icons } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { AgentModelOption } from '../utils/types';
import { useModelFavorites } from './model-favorites';
import { ProviderLogo } from './provider-logo';
import { ModelTooltipContent } from './model-tooltip';
import {
  ModelSelectorContent,
  ModelSelectorEffort,
  ModelSelectorEmpty,
  ModelSelectorItem,
  ModelSelectorList,
  ModelSelectorRoot,
  ModelSelectorTrigger,
  type ModelSelectorModel
} from '@/components/assistant-ui/elements/model-selector.aui';

function tierLabel(tier: AgentModelOption['tier'], t: (key: string) => string): string | undefined {
  if (tier === 'platform') return t('aiSettings.scopePlatform');
  if (tier === 'org') return t('aiSettings.scopeOrg');
  if (tier === 'personal') return t('aiSettings.scopePersonal');
  return undefined;
}

function ModelSection({
  icon,
  label,
  children
}: {
  icon: React.ReactNode;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <>
      <div className='flex items-center gap-2 px-2.5 pt-2 pb-1'>
        <span className='text-muted-foreground flex shrink-0 items-center'>{icon}</span>
        <p className='text-muted-foreground min-w-0 flex-1 truncate text-dense font-medium tracking-wide uppercase'>
          {label}
        </p>
      </div>
      {children}
    </>
  );
}

function ModelRow({
  option,
  model,
  isSelected,
  starred,
  onToggleStar,
  starLabel
}: {
  option: AgentModelOption;
  model: ModelSelectorModel;
  isSelected: boolean;
  starred: boolean;
  onToggleStar: (id: string) => void;
  starLabel: string;
}) {
  return (
    <ModelSelectorItem key={option.value} model={model}>
      <Tooltip delay={0} closeDelay={0}>
        <TooltipTrigger render={<span className='flex min-w-0 flex-1 items-center gap-2.5' />}>
          {option.logoSlug ? (
            <ProviderLogo slug={option.logoSlug} className='size-4 shrink-0' />
          ) : (
            <option.Icon className='text-muted-foreground size-4 shrink-0' />
          )}
          <span className='min-w-0 flex-1 truncate text-start font-medium'>{option.label}</span>
          {/* Star must not select the row: cmdk's item click is stopped
              on both phases, so starring never changes the model or
              closes the popover (covered by e2e). */}
          <button
            type='button'
            aria-label={starLabel}
            aria-pressed={starred}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onToggleStar(option.value);
            }}
            className={
              'flex size-6 shrink-0 items-center justify-center rounded-md transition-opacity ' +
              'text-muted-foreground hover:text-foreground ' +
              (starred
                ? 'opacity-100'
                : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100')
            }
          >
            <Icons.star
              className={'size-3.5' + (starred ? ' fill-amber-500 text-amber-500' : '')}
            />
          </button>
          <span className='flex w-4 shrink-0 justify-end'>
            {isSelected && <Icons.check className='size-3.5' />}
          </span>
        </TooltipTrigger>
        <TooltipContent
          side='right'
          align='start'
          sideOffset={12}
          className='bg-popover text-popover-foreground rounded-lg border p-3 text-sm shadow-lg'
        >
          <ModelTooltipContent option={option} />
        </TooltipContent>
      </Tooltip>
    </ModelSelectorItem>
  );
}

export function AuiModelSelector({
  value,
  options,
  isLoading,
  onChange,
  effort,
  onEffortChange,
  side = 'top'
}: {
  value: string;
  options: AgentModelOption[];
  isLoading: boolean;
  onChange: (value: string) => void;
  /** Current thinking-strength ('default' = no override). */
  effort: string;
  onEffortChange: (effort: string) => void;
  side?: 'top' | 'bottom';
}) {
  const { t } = useTranslation();
  const aui = useAui();
  const selected = options.find((option) => option.value === value);
  const { favorites, recents, toggleFavorite, touchRecent, isFavorite } = useModelFavorites();

  const handleChange = React.useCallback(
    (next: string) => {
      touchRecent(next);
      onChange(next);
    },
    [touchRecent, onChange]
  );

  // Same bridge as the retired picker: the runtime reads the model name
  // from modelContext on every request.
  React.useEffect(() => {
    if (!selected) return;
    return aui.modelContext.register({
      getModelContext: () => ({ config: { modelName: selected.label } })
    });
  }, [aui, selected]);

  // Groups keyed by tier + provider so a provider name shared across
  // tiers never mixes rows; the tier badge therefore always matches
  // every row beneath it.
  const groups = React.useMemo(
    () =>
      (() => {
        const byGroup = new Map<
          string,
          { tier: AgentModelOption['tier']; provider: string; items: AgentModelOption[] }
        >();
        for (const option of options) {
          const key = `${option.tier ?? ' '}${option.meta ?? ''}`;
          const entry = byGroup.get(key) ?? {
            tier: option.tier,
            provider: option.meta ?? '',
            items: []
          };
          entry.items.push(option);
          byGroup.set(key, entry);
        }
        return [...byGroup.values()]
          .toSorted((a, b) => a.provider.localeCompare(b.provider))
          .map((group) => ({
            ...group,
            items: group.items.toSorted((a, b) => a.label.localeCompare(b.label))
          }));
      })(),
    [options]
  );

  const models = React.useMemo<ModelSelectorModel[]>(
    () =>
      options.map((option) => ({
        id: option.value,
        name: option.label,
        icon: option.logoSlug ? (
          <ProviderLogo slug={option.logoSlug} className='size-3.5 shrink-0' />
        ) : (
          <option.Icon className='size-3.5 shrink-0' />
        ),
        keywords: option.meta ? [option.meta] : undefined,
        efforts: option.reasoningEffortOptions?.map((id) => ({ id, name: id }))
      })),
    [options]
  );

  // Favorites + recents mirror opencode's model dialog groupings. Both
  // resolve against the live catalog so removed models never render.
  const favoriteOptions = React.useMemo(
    () =>
      favorites
        .map((id) => options.find((option) => option.value === id))
        .filter((option) => option !== undefined),
    [favorites, options]
  );
  const recentOptions = React.useMemo(
    () =>
      recents
        .map((id) => options.find((option) => option.value === id))
        .filter((option) => option !== undefined),
    [recents, options]
  );

  const renderOptionRow = (option: AgentModelOption) => {
    const model = models.find((entry) => entry.id === option.value);
    if (!model) return null;
    return (
      <ModelRow
        key={option.value}
        option={option}
        model={model}
        isSelected={option.value === value}
        starred={isFavorite(option.value)}
        onToggleStar={toggleFavorite}
        starLabel={
          isFavorite(option.value) ? t('agentV2.removeFavorite') : t('agentV2.addFavorite')
        }
      />
    );
  };

  return (
    <ModelSelectorRoot
      models={models}
      value={value}
      effort={effort === 'default' ? undefined : effort}
      onValueChange={handleChange}
      onEffortChange={onEffortChange}
    >
      <ModelSelectorTrigger
        aria-label={t('agentV2.modelPicker')}
        disabled={isLoading || options.length === 0}
        className='text-muted-foreground hover:bg-accent hover:text-foreground/90 composer-ctl-fade disabled:pointer-events-none disabled:opacity-50'
        placeholder={<span className='min-w-0 flex-1 truncate'>{t('agent.noModelSelected')}</span>}
      />
      <ModelSelectorContent side={side} align='start' className='w-72 rounded-lg p-1.5' searchable>
        <ModelSelectorList>
          {groups.length === 0 ? (
            <ModelSelectorEmpty />
          ) : (
            <>
              {favoriteOptions.length > 0 && (
                <ModelSection
                  icon={<Icons.star className='size-3.5 shrink-0' />}
                  label={t('agentV2.modelFavorites')}
                >
                  {favoriteOptions.map((option) => renderOptionRow(option))}
                </ModelSection>
              )}
              {recentOptions.length > 0 && (
                <ModelSection
                  icon={<Icons.clock className='size-3.5 shrink-0' />}
                  label={t('agentV2.modelRecent')}
                >
                  {recentOptions.map((option) => renderOptionRow(option))}
                </ModelSection>
              )}
              {groups.map((group) => {
                const badge = tierLabel(group.tier, t);
                return (
                  <React.Fragment key={`${group.tier ?? ''}${group.provider}`}>
                    <div className='flex items-center gap-2 px-2.5 pt-2 pb-1'>
                      <p className='text-muted-foreground min-w-0 flex-1 truncate text-dense font-medium tracking-wide uppercase'>
                        {group.provider || t('agentV2.modelPicker')}
                      </p>
                      {badge ? (
                        <Badge
                          variant='outline'
                          className='shrink-0 px-1.5 py-0 text-xs font-medium'
                        >
                          {badge}
                        </Badge>
                      ) : null}
                    </div>
                    {group.items.map((option) => renderOptionRow(option))}
                  </React.Fragment>
                );
              })}
            </>
          )}
        </ModelSelectorList>
        <ModelSelectorEffort />
      </ModelSelectorContent>
    </ModelSelectorRoot>
  );
}
