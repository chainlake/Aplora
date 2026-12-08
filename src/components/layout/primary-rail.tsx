'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Icons } from '@/components/icons';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import Link from '@/spa/link';
import { usePathname } from '@/spa/router';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import {
  getPrimaryNavActiveId,
  getPrimaryNavItems,
  resolvePrimaryNavItems,
  type ResolvedPrimaryNavItem
} from '@/config/nav-config';
import {
  PRIMARY_RAIL_COLLAPSED_WIDTH,
  PRIMARY_RAIL_EXPANDED_WIDTH,
  usePrimaryNavStore
} from '@/lib/primary-nav-store';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { RAIL_ICON_SIZE, RAIL_ICON_STROKE, RailActiveIndicator } from './rail-button';
import { railIconButton, railIdleHoverClasses } from './rail-button';
import { requestKBarOpen } from '@/components/kbar/kbar-open-signal';
import { UserAccountMenu } from './user-account-menu';
import {
  useAgentPanel,
  getAgentWorkspaceId,
  isAgentWorkspace
} from '@/features/ai-agent/components/agent-panel';
import { usePushPanelStore } from '@/lib/push-panel-store';

/**
 * Primary Rail — the always-present left column for Tier 1 navigation.
 *
 * MotherDuck-style, no app header above it: the rail owns the collapse
 * toggle + brand wordmark + search in its own top row (Claude-style: the
 * left-most icon IS the toggle, no separate logo mark), the flat nav
 * list below,
 * an Ask AI row, and the account button + workspace switcher pinned to
 * the bottom (the account popup opens upward, notifications included).
 *
 * A fixed-width icon rail when collapsed, icon + label when expanded. The
 * single persisted state (`usePrimaryNavStore`, localStorage-backed) is
 * toggled by the top button: left-most icon button next to the wordmark
 * when expanded, the first nav row (same icon column as every item) when
 * collapsed. There
 * is deliberately NO hover-to-expand behavior in collapsed mode: hovering an icon only reveals
 * an instant tooltip rendered through a Portal, so the rail width never
 * changes on hover and Tier2 / page content is never overlaid or pushed.
 *
 * Layout: the `<nav>` itself is the flex item in the shell's layout row —
 * its width is `EXPANDED_WIDTH` or `COLLAPSED_WIDTH`, animated via a single
 * `transition-[width] duration-200`. No absolute overlay, no spacer wrapper.
 *
 * This is NOT the Tier2 per-page tree state (`tree-sidebar-store.ts`) — the
 * two collapse systems are deliberately independent.
 */

export function PrimaryRail() {
  const { t } = useTranslation();
  const pathname = usePathname();
  const routes = useWorkspaceRoutes();
  const activeId = getPrimaryNavActiveId(pathname);
  const items = resolvePrimaryNavItems(routes, getPrimaryNavItems());

  const railState = usePrimaryNavStore((s) => s.state);
  const toggleRail = usePrimaryNavStore((s) => s.toggle);
  const persistedExpanded = railState === 'expanded';
  // Tablet (768-1023px): force icon-only 48px. The 200px expanded rail
  // would eat content width on a 768-820px portrait tablet, so the
  // persisted desktop preference is ignored here — same rule as Tier2's
  // tablet overlay in `app-sidebar.tsx`.
  const { isTablet } = useBreakpoint();
  const expanded = persistedExpanded && !isTablet;

  // `expanded` drives BOTH the panel width and every item's label reveal.
  const navWidth = expanded ? PRIMARY_RAIL_EXPANDED_WIDTH : PRIMARY_RAIL_COLLAPSED_WIDTH;

  // Flat IA: AI Agent first, then every destination in config order — no
  // group labels (removed 2026-11-20: the rail is one scannable list).

  return (
    <nav
      aria-label={t('common.primaryNavAria')}
      className='bg-sidebar relative flex min-h-0 shrink-0 flex-col transition-[width] duration-200 ease-out'
      style={{ width: navWidth }}
    >
      {/* Top row: collapse toggle + wordmark (expanded only) + search
          (expanded only). Claude-style: the left-most icon is the toggle
          itself, no separate logo mark. Collapsed: the toggle renders as
          a full-width nav row so its icon box aligns exactly with the nav
          icon column below. `pb-0.5` keeps the toggle→first-item gap equal
          to the `gap-0.5` between nav items. */}
      <div
        className={cn(
          'flex shrink-0 items-center gap-1 pt-2 pb-0.5',
          expanded ? 'px-3' : 'px-1.5'
        )}
      >
        <RailCollapseButton expanded={expanded} onClick={toggleRail} />
        {expanded && <RailWordmark />}
        {expanded && <RailSearchButton />}
      </div>
      {/* Items render inline in config order. `dividerBefore` items (just
          Project Settings on the project rail -- Org Home never sets the
          flag) get an inset horizontal rule immediately above them via
          RailDivider, matching Supabase's project rail pattern where
          Project Settings sits apart from the page-switcher items above it
          without being pushed to the panel's bottom edge. */}
      {/* Rows run full-bleed inside the rail's own side gutters (12px
          expanded / 6px collapsed-icon) so hover/active backgrounds sit at
          uniform insets — Databricks nav convention. */}
      {/* Rows run full-bleed inside the rail's own side gutters (12px
          expanded / 6px collapsed-icon) so hover/active backgrounds sit at
          uniform insets. */}
      <div
        className={cn('flex min-h-0 flex-1 flex-col overflow-y-auto', expanded ? 'px-3' : 'px-1.5')}
      >
        <div className='flex w-full flex-col gap-0.5'>
          {items.map((item) => (
            <React.Fragment key={item.id}>
              {item.dividerBefore && <RailDivider />}
              <RailNavItem
                item={item}
                isActive={item.id === activeId}
                showLabel={expanded}
                showTooltip={!expanded}
              />
            </React.Fragment>
          ))}
        </div>
        {/* Ask AI — opens the same right drawer as the per-page toolbar
            button. Hidden on the agent page itself (you are already there)
            and wherever there is no workspace context. */}
        <AskAiRailRow showLabel={expanded} showTooltip={!expanded} />
      </div>

      {/* Bottom block: the single account entry. The workspace switcher
          lives inside its popup — one stop, not two squeezed rows. */}
      <div className={cn('flex shrink-0 flex-col gap-1 pb-1.5', expanded ? 'px-3' : 'px-1.5')}>
        <UserAccountMenu />
      </div>
    </nav>
  );
}

/**
 * Brand wordmark — text only (the left-most collapse toggle replaced the
 * logo mark, Claude-style). Links to the workspace agent landing (or the
 * organizations list with no active workspace).
 */
function RailWordmark() {
  const { t } = useTranslation();
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  const href = activeOrgId ? `/w/${activeOrgId}/agent` : '/organizations';
  return (
    <Link
      href={href}
      aria-label={t('common.appName')}
      className='flex min-w-0 flex-1 items-center rounded-md py-1 pr-1 outline-none focus-visible:border-ring focus-visible:ring-[2px] focus-visible:ring-ring/30'
    >
      <span className='text-card-foreground truncate text-body leading-normal font-semibold tracking-[-0.04px]'>
        {t('common.appName')}
      </span>
    </Link>
  );
}

/** Global search — icon button opening the kbar command menu. */
function RailSearchButton() {
  const { t } = useTranslation();
  const label = t('common.searchShortcut');
  return (
    <Tooltip delay={0} closeDelay={0}>
      <TooltipTrigger
        render={
          <button
            type='button'
            aria-label={label}
            onClick={() => requestKBarOpen()}
            className={cn(railIconButton, railIdleHoverClasses, 'size-8 pointer-coarse:size-9')}
          />
        }
      >
        <Icons.search className='size-4' />
      </TooltipTrigger>
      <TooltipContent side='bottom'>{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The single expand/collapse toggle — always the left-most header icon.
 *
 * Expanded: an icon button (same size-8 as search). Collapsed: a
 * full-width nav row (same h-8 + size-8 icon box + size-5 glyph as every
 * RailNavItem, plus `cursor-pointer` since plain buttons default to the
 * arrow cursor) so the expand icon sits exactly on the nav icon column
 * instead of drifting in size/position.
 */
function RailCollapseButton({ expanded, onClick }: { expanded: boolean; onClick: () => void }) {
  const { t } = useTranslation();
  const ariaLabel = expanded ? t('sidebar.collapseNav') : t('sidebar.expandNav');
  const Icon = expanded ? Icons.panelRight : Icons.panelLeft;
  // Collapsed geometry mirrors RailNavItem exactly (row + icon box +
  // glyph size/stroke); the tooltip side matches the nav items too.
  const button = expanded ? (
    <button
      type='button'
      aria-label={ariaLabel}
      onClick={onClick}
      className={cn(railIconButton, railIdleHoverClasses, 'size-8 pointer-coarse:size-9')}
    >
      <Icon className='size-4' stroke={1.5} />
    </button>
  ) : (
    <button
      type='button'
      aria-label={ariaLabel}
      onClick={onClick}
      className='app-sidebar-item relative flex h-8 w-full cursor-pointer items-center overflow-hidden rounded-md outline-none'
    >
      <span className='flex size-8 shrink-0 items-center justify-center'>
        <Icon className={RAIL_ICON_SIZE} stroke={RAIL_ICON_STROKE} />
      </span>
    </button>
  );
  return (
    <Tooltip delay={0} closeDelay={0}>
      <TooltipTrigger render={button}>{ariaLabel}</TooltipTrigger>
      <TooltipContent side={expanded ? 'bottom' : 'right'} sideOffset={8}>
        {ariaLabel}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Ask AI rail row — per-page assistant entry (the other door is the
 * toolbar button PageContainer renders). Opens/closes the right push
 * drawer; null on the agent page and without workspace context, same rule
 * as AgentPanelTrigger.
 */
function AskAiRailRow({
  showLabel,
  showTooltip
}: {
  showLabel: boolean;
  showTooltip: boolean;
}) {
  const { t } = useTranslation();
  const panel = useAgentPanel();
  const activePushPanel = usePushPanelStore((s) => s.activePushPanel);
  const pathname = usePathname();
  const workspaceId = getAgentWorkspaceId(pathname);
  const onAgentPage = isAgentWorkspace(pathname);

  if (!workspaceId || onAgentPage) return null;

  const isActive = activePushPanel === 'ai_agent';
  const label = isActive ? t('agent.closeAssistant') : t('agent.openAssistant');

  const button = (
    <button
      type='button'
      aria-label={label}
      data-active={isActive ? 'true' : undefined}
      onClick={() => (isActive ? panel.close() : panel.open())}
      className='app-sidebar-item relative flex h-8 w-full items-center overflow-hidden rounded-md outline-none'
    >
      <span className='flex size-8 shrink-0 items-center justify-center'>
        <Icons.sparkles className={RAIL_ICON_SIZE} stroke={RAIL_ICON_STROKE} />
      </span>
      <span
        className={cn(
          'overflow-hidden text-body whitespace-nowrap transition-[max-width,opacity] duration-200 ease-out',
          showLabel ? 'max-w-[10rem] opacity-100' : 'max-w-0 opacity-0'
        )}
      >
        {t('agent.askAi')}
      </span>
    </button>
  );

  return (
    <div className='mt-3 w-full border-t border-sidebar-border pt-2'>
      {showTooltip ? (
        <Tooltip delay={0} closeDelay={0}>
          <TooltipTrigger render={button}>{label}</TooltipTrigger>
          <TooltipContent side='right' sideOffset={8}>
            {label}
          </TooltipContent>
        </Tooltip>
      ) : (
        button
      )}
    </div>
  );
}

function RailNavItem({
  item,
  isActive,
  showLabel,
  showTooltip
}: {
  item: ResolvedPrimaryNavItem;
  isActive: boolean;
  showLabel: boolean;
  showTooltip: boolean;
}) {
  const Icon = Icons[item.icon];

  // `.app-sidebar-item` + `data-active` is the SAME shared CSS class (plain
  // CSS, no `transition`, `src/spa/styles.css`) that Explorer / Dashboards /
  // the AI Agent thread list all already use for their own list rows. Using
  // it here too -- instead of the Tailwind `hover:`/`transition-colors`
  // classes this had before -- is what makes hover instant with no dropped
  // frames on a fast mouse sweep across the icons, and gives "hovering an
  // already-active item doesn't change its background" for free: the CSS
  // resolves both `:hover` and `[data-active='true']` to the same
  // `var(--sidebar-accent)` at different alpha (50% on hover, 100% on
  // active), so the active row is the only place the color steps up to
  // full. Visual contract is modeled on Supabase Studio's /account/*
  // Menu.Item with type="pills" (see `src/spa/styles.css` for the full
  // rationale and the default-text-muted-vs-active-text-dimmer choice).
  //
  // font-weight lives entirely in CSS for `.app-sidebar-item` and never
  // changes with state (always 450): even a 450 -> 500 bump alters glyph
  // widths and makes labels jitter on selection, so active is background +
  // text color only. Never add a conditional `font-medium` here — the
  // utilities layer would beat the components-layer rule and pin active
  // rows at 500.
  const button = (
    <Link
      href={item.url}
      aria-label={item.title}
      aria-current={isActive ? 'page' : undefined}
      data-active={isActive ? 'true' : undefined}
      className='app-sidebar-item relative flex h-8 items-center overflow-hidden rounded-md outline-none'
    >
      {isActive && !showLabel && <RailActiveIndicator />}
      <span className='flex size-8 shrink-0 items-center justify-center'>
        <Icon className={RAIL_ICON_SIZE} stroke={RAIL_ICON_STROKE} />
      </span>
      <span
        className={cn(
          'overflow-hidden text-body whitespace-nowrap transition-[max-width,opacity] duration-200 ease-out',
          showLabel ? 'max-w-[10rem] opacity-100' : 'max-w-0 opacity-0'
        )}
      >
        {item.title}
      </span>
    </Link>
  );

  if (showTooltip) {
    return (
      <Tooltip delay={0} closeDelay={0}>
        <TooltipTrigger render={button}>{item.title}</TooltipTrigger>
        <TooltipContent side='right' sideOffset={8}>
          {item.title}
        </TooltipContent>
      </Tooltip>
    );
  }

  return button;
}

/**
 * Inset horizontal rule between rail items. Full-bleed like the row buttons
 * (the rail container owns the 12px side gutters now) so the line spans
 * exactly the row width. Uses native `<hr>` (implicit
 * `role="separator"`) instead of a `<div role="separator">` so the
 * jsx-a11y control-has-associated-label rule has no element to flag.
 */
function RailDivider() {
  return <hr className='border-sidebar-border my-1 border-t' />;
}
