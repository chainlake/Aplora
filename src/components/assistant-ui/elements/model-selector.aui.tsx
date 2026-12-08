'use client';

// Icon exception: assistant-ui fork, see DESIGN §2.4
//
// Model + reasoning-effort selector following the official assistant-ui
// `ModelSelector` element (runtime popover variant, standalone/controlled
// lane — no auto-registration; our gateway wiring keeps reading React
// state, see AuiModelSelector). Docs:
// https://www.assistant-ui.com/elements/model-selector
//
// Deviations from the official element (all deliberate):
// - Controlled only: `value`/`effort` + change handlers. No
//   `defaultValue`/`defaultEffort`/uncontrolled open.
// - `efforts` is an explicit list only — no `true` default Low/Med/High
//   set (our catalog always ships concrete option ids).
// - Trigger keeps Base UI popover semantics (no `role="combobox"`
//   override); the list itself is a cmdk listbox with options.
// - Styling follows our composer tokens, not the docs theme.

import { Command as CommandPrimitive } from 'cmdk';
import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList
} from '@/components/ui/command';

export type ModelEffortOption = {
  id: string;
  name: string;
};

export type ModelSelectorModel = {
  id: string;
  name: string;
  description?: string;
  icon?: React.ReactNode;
  disabled?: boolean;
  keywords?: string[];
  /** Omitted/empty = the Thinking row hides for this model. */
  efforts?: ModelEffortOption[];
};

type ModelSelectorContextValue = {
  models: ModelSelectorModel[];
  value: string;
  effort: string | undefined;
  onValueChange: (value: string) => void;
  onEffortChange: (effort: string) => void;
  open: boolean;
  setOpen: (open: boolean) => void;
  anchorRef: React.MutableRefObject<HTMLInputElement | null>;
};

const ModelSelectorContext = React.createContext<ModelSelectorContextValue | null>(null);

function useModelSelectorContext(): ModelSelectorContextValue {
  const context = React.useContext(ModelSelectorContext);
  if (!context) throw new Error('ModelSelector parts must be used inside <ModelSelectorRoot>');
  return context;
}

/**
 * Sticky-selection rule (mirrors the official element): returns `effort`
 * when the given model offers it, otherwise undefined. Switching to a
 * model without that level hides the choice but keeps it stored, so
 * switching back restores it.
 */
export function resolveModelEffort(
  models: ModelSelectorModel[],
  modelId: string,
  effort: string | undefined
): string | undefined {
  if (!effort) return undefined;
  const model = models.find((entry) => entry.id === modelId);
  if (!model?.efforts?.length) return undefined;
  return model.efforts.some((level) => level.id === effort) ? effort : undefined;
}

export function useModelSelectorEfforts(): {
  efforts: ModelEffortOption[] | undefined;
  effort: string | undefined;
  setEffort: (effort: string) => void;
} {
  const { models, value, effort, onEffortChange } = useModelSelectorContext();
  const model = models.find((entry) => entry.id === value);
  return {
    efforts: model?.efforts?.length ? model.efforts : undefined,
    effort: resolveModelEffort(models, value, effort),
    setEffort: onEffortChange
  };
}

export function ModelSelectorRoot({
  models,
  value,
  effort,
  onValueChange,
  onEffortChange,
  open: controlledOpen,
  onOpenChange,
  children
}: {
  models: ModelSelectorModel[];
  value: string;
  effort?: string;
  onValueChange: (value: string) => void;
  onEffortChange: (effort: string) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: React.ReactNode;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = React.useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange]
  );
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const context = React.useMemo(
    () => ({
      models,
      value,
      effort,
      onValueChange,
      onEffortChange,
      open,
      setOpen,
      anchorRef: inputRef
    }),
    [models, value, effort, onValueChange, onEffortChange, open, setOpen]
  );
  return (
    <ModelSelectorContext.Provider value={context}>
      <Popover open={open} onOpenChange={setOpen}>
        {children}
      </Popover>
    </ModelSelectorContext.Provider>
  );
}

export function ModelSelectorValue({
  showEffort = true,
  placeholder,
  className
}: {
  showEffort?: boolean;
  placeholder?: React.ReactNode;
  className?: string;
}) {
  const { models, value, effort } = useModelSelectorContext();
  const model = models.find((entry) => entry.id === value);
  if (!model)
    return <span className={cn('min-w-0 flex-1 truncate', className)}>{placeholder}</span>;
  const activeEffort = showEffort ? resolveModelEffort(models, value, effort) : undefined;
  const effortName = activeEffort
    ? (model.efforts?.find((level) => level.id === activeEffort)?.name ?? activeEffort)
    : undefined;
  return (
    <>
      {model.icon}
      <span className={cn('min-w-0 flex-1 truncate', className)}>{model.name}</span>
      {effortName ? (
        <span className='text-muted-foreground/65 shrink-0 truncate text-sm'>{effortName}</span>
      ) : null}
    </>
  );
}

export function ModelSelectorTrigger({
  className,
  showEffort = true,
  placeholder,
  children,
  ...rest
}: Omit<React.ComponentProps<'button'>, 'onClick'> & {
  showEffort?: boolean;
  placeholder?: React.ReactNode;
}) {
  const { open, setOpen } = useModelSelectorContext();
  return (
    <PopoverTrigger
      render={
        <button
          type='button'
          aria-expanded={open}
          onKeyDown={(event) => {
            // Arrow-to-open only (never toggles): Base UI owns click/Enter/
            // Space toggling, and a custom onClick toggle was verified to
            // fight it (popover never opened). Arrows have no Base UI
            // trigger binding, so this can't conflict.
            if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !open) {
              event.preventDefault();
              setOpen(true);
            }
          }}
          className={cn(
            'text-body flex h-8 max-w-60 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 pointer-coarse:h-11',
            className
          )}
          {...rest}
        >
          {children ?? <ModelSelectorValue showEffort={showEffort} placeholder={placeholder} />}
          <Icons.chevronDown className='size-3 shrink-0 opacity-60' />
        </button>
      }
    />
  );
}

export function ModelSelectorContent({
  side = 'top',
  align = 'start',
  sideOffset = 8,
  className,
  searchable = false,
  children
}: {
  side?: 'top' | 'bottom';
  align?: 'start' | 'center' | 'end';
  sideOffset?: number;
  className?: string;
  searchable?: boolean;
  children?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const { models, onValueChange, setOpen } = useModelSelectorContext();
  return (
    <PopoverContent
      side={side}
      align={align}
      sideOffset={sideOffset}
      className={cn('w-72 p-1', className)}
    >
      <Command label={t('agentV2.modelPicker')}>
        {searchable && <CommandInput placeholder={t('agentV2.searchModels')} />}
        {!searchable && <ModelSelectorFocusAnchor />}
        {children ?? (
          <ModelSelectorList>
            {models.map((model) => (
              <ModelSelectorItem
                key={model.id}
                model={model}
                onSelect={(next) => {
                  onValueChange(next.id);
                  setOpen(false);
                }}
              />
            ))}
            <ModelSelectorEffort />
          </ModelSelectorList>
        )}
      </Command>
    </PopoverContent>
  );
}

export function ModelSelectorList({
  className,
  children,
  ...rest
}: React.ComponentProps<typeof CommandList>) {
  return (
    <CommandList className={cn('max-h-80 overflow-y-auto', className)} {...rest}>
      {children}
    </CommandList>
  );
}

export function ModelSelectorEmpty({
  children,
  ...rest
}: React.ComponentProps<typeof CommandEmpty>) {
  const { t } = useTranslation();
  return <CommandEmpty {...rest}>{children ?? t('agentV2.noModelsFound')}</CommandEmpty>;
}

export function ModelSelectorItem({
  model,
  className,
  children,
  onSelect,
  ...rest
}: Omit<React.ComponentProps<typeof CommandItem>, 'value' | 'onSelect'> & {
  model: ModelSelectorModel;
  onSelect?: (model: ModelSelectorModel) => void;
}) {
  const { value, onValueChange, setOpen } = useModelSelectorContext();
  const isSelected = model.id === value;
  return (
    <CommandItem
      value={`${model.id} ${model.name} ${(model.keywords ?? []).join(' ')}`}
      disabled={model.disabled}
      onSelect={() => {
        onValueChange(model.id);
        setOpen(false);
        onSelect?.(model);
      }}
      aria-selected={isSelected}
      className={cn(
        'group flex h-7 w-full cursor-pointer items-center gap-2.5 rounded-sm px-2.5 text-sm transition-colors hover:bg-accent',
        className
      )}
      {...rest}
    >
      {children ?? (
        <>
          {model.icon}
          <span className='min-w-0 flex-1 truncate text-start font-medium'>
            {model.name}
            {model.description ? (
              <span className='text-muted-foreground block truncate text-xs font-normal'>
                {model.description}
              </span>
            ) : null}
          </span>
          <span className='flex w-4 shrink-0 justify-end'>
            {isSelected && <Icons.check className='size-3.5' />}
          </span>
        </>
      )}
    </CommandItem>
  );
}

/**
 * Visually hidden cmdk input that anchors keyboard navigation when there is
 * no visible search box (same role as the official element's FocusAnchor).
 * Tab reaches it; arrows/Enter then drive the list. Typing is intentionally
 * a no-op (controlled empty) so there is no invisible filtering.
 */
export function ModelSelectorFocusAnchor() {
  const { anchorRef } = useModelSelectorContext();
  return (
    <CommandPrimitive.Input
      ref={anchorRef}
      aria-label='model-selector-keyboard'
      className='sr-only'
      value=''
      onValueChange={() => {}}
    />
  );
}

/**
 * Thinking row. Renders null when the selected model declares no efforts.
 * Selecting a level keeps the popover open so levels can be compared.
 * Key handling mirrors the official element: the radiogroup owns Enter
 * (stopPropagation so cmdk doesn't also pick the highlighted model) and
 * Left/Right/Home/End (stopPropagation so cmdk doesn't jump the model
 * list); Up/Down hand focus back to the list and let cmdk drive from
 * there (no preventDefault — cmdk skips default-prevented keys).
 */
export function ModelSelectorEffort({ label, className }: { label?: string; className?: string }) {
  const { t } = useTranslation();
  const { efforts, effort, setEffort } = useModelSelectorEfforts();
  const { anchorRef } = useModelSelectorContext();
  const rowLabel = label ?? t('agentV2.modelEffort');
  const buttonsRef = React.useRef<Array<HTMLButtonElement | null>>([]);
  if (!efforts?.length) return null;
  const activeIndex = Math.max(
    0,
    efforts.findIndex((level) => level.id === effort)
  );
  const move = (delta: number) => {
    const next = efforts[(activeIndex + delta + efforts.length) % efforts.length];
    if (next) {
      setEffort(next.id);
      buttonsRef.current[efforts.indexOf(next)]?.focus();
    }
  };
  const jump = (index: number) => {
    const next = efforts[index];
    if (next) {
      setEffort(next.id);
      buttonsRef.current[index]?.focus();
    }
  };
  return (
    <div
      className={cn('flex items-center gap-2 border-t border-border px-2.5 pt-2 pb-2', className)}
    >
      <span className='text-muted-foreground shrink-0 text-sm font-medium'>{rowLabel}</span>
      <div
        role='radiogroup'
        aria-label={rowLabel}
        tabIndex={-1}
        className='flex min-w-0 flex-1 flex-wrap items-center gap-1'
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            // Native click already fires on the focused radio; stop cmdk
            // from also selecting the highlighted model.
            event.stopPropagation();
          } else if (event.key === 'ArrowLeft') {
            event.preventDefault();
            event.stopPropagation();
            move(-1);
          } else if (event.key === 'ArrowRight') {
            event.preventDefault();
            event.stopPropagation();
            move(1);
          } else if (event.key === 'Home') {
            event.preventDefault();
            event.stopPropagation();
            jump(0);
          } else if (event.key === 'End') {
            event.preventDefault();
            event.stopPropagation();
            jump(efforts.length - 1);
          } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            // Back to the model list: focus cmdk's input and let cmdk own
            // the highlight from there.
            anchorRef.current?.focus({ preventScroll: true });
          }
        }}
      >
        {efforts.map((level, index) => {
          const isActive = level.id === effort;
          return (
            <button
              key={level.id}
              ref={(element) => {
                buttonsRef.current[index] = element;
              }}
              type='button'
              role='radio'
              aria-checked={isActive}
              onClick={() => setEffort(level.id)}
              className={cn(
                'h-7 shrink-0 cursor-pointer rounded-md px-2 text-sm transition-colors outline-none',
                isActive
                  ? 'bg-sidebar-active text-sidebar-active-foreground font-medium'
                  : 'text-muted-foreground/65 hover:bg-accent hover:text-foreground'
              )}
            >
              {level.name}
            </button>
          );
        })}
      </div>
    </div>
  );
}
