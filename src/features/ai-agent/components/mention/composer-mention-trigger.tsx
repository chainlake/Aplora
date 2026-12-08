'use client';

import {
  ComposerPrimitive,
  unstable_useTriggerPopoverScopeContext,
  useAuiState,
  type DirectiveFormatter,
  type TriggerAdapter,
  type TriggerItem
} from '@assistant-ui/react';
import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { useMentions } from './mention-context';
import { FileKindIcon } from './file-kind-icon';
import { useMentionSources } from './mention-sources';
import type { OutgoingMention } from '../../utils/workspace';

/**
 * Plain `@label` insertion — the same shape the send path resolves via
 * `resolveMentions`, so trigger picks and + menu picks stay identical.
 */
const atFormatter: DirectiveFormatter = {
  serialize: (item) => `@${item.label}`,
  parse: () => []
};

/**
 * Full-list search (no item cap): the container shows 8 rows and scrolls
 * internally. Capping in the adapter would desync keyboard navigation —
 * the official navigable list is the full search result, so arrows could
 * highlight unrendered rows.
 */

interface TriggerMeta {
  label: string;
  target: OutgoingMention;
  kind?: string;
  mime?: string;
}

/**
 * Official assistant-ui @ trigger (caret-anchored, keyboard-navigable),
 * complementary to the + menu: type `@` for a flat grouped Files /
 * Knowledge list, pick once, done. Tables stay menu-only — the official
 * adapter is synchronous and cannot host the 3-level connection → database
 * → table drill.
 *
 * Must be rendered via the Thread/Composer `composerTriggerSlot`: the
 * declarations have to share the composer's TriggerPopoverRoot with the
 * Input, otherwise cursor/keyboard events never reach the trigger.
 */
export function ComposerMentionTrigger({
  workspaceId,
  threadId
}: {
  workspaceId: string;
  threadId: string | null;
}) {
  return <MentionTriggerBody workspaceId={workspaceId} threadId={threadId} />;
}

function MentionTriggerBody({
  workspaceId,
  threadId
}: {
  workspaceId: string;
  threadId: string | null;
}) {
  const { t } = useTranslation();
  const { addMention } = useMentions();
  // Queries only run while completion is plausible (an @ is present);
  // results share the react-query cache with the + menu.
  const textHasAt = useAuiState((s) => s.composer.text.includes('@'));
  const sources = useMentionSources({ workspaceId, threadId, enabled: textHasAt });
  const pending = sources.filesPending || sources.knowledgePending;
  // No blank-flash: the official popover opens as soon as the trigger char
  // is detected, so while the first fetch is still pending it would render
  // an empty box that pops into the full list a beat later. Withholding the
  // adapter keeps `open` false (open requires adapter) until data settles —
  // the popover then appears fully formed on the first paint.
  const settled = !pending;

  const adapter = React.useMemo<TriggerAdapter>(() => {
    const toItem = (
      kind: string,
      id: string,
      label: string,
      description: string,
      target: OutgoingMention,
      fileKind: string,
      fileMime: string
    ): TriggerItem => ({
      id: `${kind}:${id}`,
      type: kind,
      label,
      description,
      metadata: { label, target, kind: fileKind, mime: fileMime }
    });
    const files = [...sources.threadFiles, ...sources.recentFiles].map((p) =>
      toItem('upload', targetIdOf(p), p.label, p.hint, p.target, p.kind, p.mime)
    );
    const knowledge = sources.knowledgeDocs.map((p) =>
      toItem('knowledge_doc', targetIdOf(p), p.label, p.hint, p.target, p.kind, p.mime)
    );
    const all = [...files, ...knowledge];
    return {
      // No category drill: an empty array forces search mode with
      // `search("")`, so a bare `@` lists everything flat (grouped below).
      categories: () => [],
      categoryItems: () => [],
      search: (query) => {
        const q = query.trim().toLowerCase();
        if (!q) return all;
        return all.filter(
          (item) =>
            item.label.toLowerCase().includes(q) ||
            (item.description ?? '').toLowerCase().includes(q)
        );
      }
    };
  }, [sources.threadFiles, sources.recentFiles, sources.knowledgeDocs]);

  // The official popover inserts `@label` text itself (via atFormatter);
  // only the staged chip is ours — unlike the + menu path, no setText here.
  const handleExecute = React.useCallback(
    (item: TriggerItem) => {
      const meta = item.metadata as unknown as TriggerMeta | undefined;
      if (meta?.target) addMention(meta.label ?? item.label, meta.target);
    },
    [addMention]
  );

  // Float above the composer (bottom-docked 99% of the time); flip below
  // when the composer sits too close to the viewport top. Measured against
  // the composer shell — the popover is absolutely positioned inside it,
  // so long lists scroll internally instead of stretching the composer.
  const [placement, setPlacement] = React.useState<'above' | 'below'>('above');
  const [listEl, setListEl] = React.useState<HTMLDivElement | null>(null);
  React.useLayoutEffect(() => {
    if (!listEl) return;
    const popover = listEl.closest('[role="listbox"]') as HTMLElement | null;
    const shell = listEl.closest('[data-slot="aui_composer-shell"]') as HTMLElement | null;
    if (!popover || !shell) return;
    const need = Math.min(popover.offsetHeight || 320, 360);
    setPlacement(shell.getBoundingClientRect().top < need + 8 ? 'below' : 'above');
  }, [listEl, sources.filesCount, sources.knowledgeCount, pending]);

  return (
    <ComposerPrimitive.TriggerPopover
      char='@'
      adapter={settled ? adapter : undefined}
      isLoading={pending}
      render={
        <div
          className={
            placement === 'above'
              ? 'bg-popover text-popover-foreground absolute inset-x-0 bottom-full z-50 mb-2 rounded-md border p-1 shadow-md outline-hidden'
              : 'bg-popover text-popover-foreground absolute inset-x-0 top-full z-50 mt-2 rounded-md border p-1 shadow-md outline-hidden'
          }
        />
      }
    >
      <ComposerPrimitive.TriggerPopover.Action onExecute={handleExecute} formatter={atFormatter} />
      <ComposerPrimitive.TriggerPopoverItems>
        {(items) => (
          // 8 rows visible (8×28 + up to 2 group headers ≈ 272px); the rest
          // scrolls internally instead of stretching the composer.
          <div ref={setListEl} className='max-h-68 overflow-y-auto'>
            <HighlightScroller listEl={listEl} />
            <DismissOnOutsidePress listEl={listEl} />
            {items.length === 0 ? (
              <p className='px-2 py-4 text-center text-xs text-muted-foreground'>
                {pending ? t('common.loading') : t('workspace.mentionEmpty')}
              </p>
            ) : (
              <>
                {items.some((item) => item.type === 'upload') && (
                  <ItemGroup label={t('agentV2.menuFiles')}>
                    {items
                      .filter((item) => item.type === 'upload')
                      .map((item) => (
                        <ItemRow key={item.id} item={item} />
                      ))}
                  </ItemGroup>
                )}
                {items.some((item) => item.type !== 'upload') && (
                  <ItemGroup label={t('agentV2.menuKnowledge')}>
                    {items
                      .filter((item) => item.type !== 'upload')
                      .map((item) => (
                        <ItemRow key={item.id} item={item} />
                      ))}
                  </ItemGroup>
                )}
              </>
            )}
          </div>
        )}
      </ComposerPrimitive.TriggerPopoverItems>
    </ComposerPrimitive.TriggerPopover>
  );
}

function ItemGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div role='presentation'>
      <div className='text-muted-foreground px-2 pt-1.5 pb-0.5 text-dense font-medium'>{label}</div>
      {children}
    </div>
  );
}

function ItemRow({ item }: { item: TriggerItem }) {
  const meta = item.metadata as unknown as TriggerMeta | undefined;
  return (
    <ComposerPrimitive.TriggerPopoverItem
      key={item.id}
      item={item}
      className='hover:bg-muted flex h-7 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left [&[data-highlighted]]:bg-muted'
    >
      <FileKindIcon kind={meta?.kind} mime={meta?.mime} />
      <span className='min-w-0 flex-1 truncate text-sm'>{item.label}</span>
      {item.description ? (
        <span className='shrink-0 text-dense text-muted-foreground'>{item.description}</span>
      ) : null}
    </ComposerPrimitive.TriggerPopoverItem>
  );
}

/**
 * Keyboard scroll-follow: the official resource moves `data-highlighted`
 * (and aria-activedescendant) but never scrolls the container, so arrows
 * past the 8th row would highlight invisible items. `highlightedItemId`
 * comes from the trigger scope (unstable_ hook — pinned assistant-ui
 * version, no stable export yet).
 */
function HighlightScroller({ listEl }: { listEl: HTMLDivElement | null }) {
  const scope = unstable_useTriggerPopoverScopeContext();
  const highlightedId = scope.highlightedItemId;
  React.useEffect(() => {
    if (!listEl || !highlightedId) return;
    listEl.querySelector('[data-highlighted]')?.scrollIntoView({ block: 'nearest' });
  }, [listEl, highlightedId]);
  return null;
}

/**
 * Outside-press dismiss: the official resource closes on select / Escape /
 * text change, but never on outside clicks — so clicking away leaves the
 * popover stuck open. A document pointerdown outside the popover invokes
 * the official `close()` (same as Escape: dismiss, keep `@query` text,
 * resume normal chatting). Clicks landing back inside the trigger range
 * re-open via detection, exactly like retyping. The popover's own item
 * clicks are excluded (pointerdown precedes click).
 */
function DismissOnOutsidePress({ listEl }: { listEl: HTMLDivElement | null }) {
  const scope = unstable_useTriggerPopoverScopeContext();
  const close = scope.close;
  React.useEffect(() => {
    if (!listEl) return;
    const popover = listEl.closest('[role="listbox"]');
    const onPointerDown = (event: PointerEvent) => {
      if (popover && popover.contains(event.target as Node)) return;
      close();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [listEl, close]);
  return null;
}

function targetIdOf(p: { label: string; target: OutgoingMention }): string {
  return p.target.type === 'db_table' ? p.label : p.target.id;
}
