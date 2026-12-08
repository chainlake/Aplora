'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Icons } from '@/components/icons';
import Link from '@/spa/link';
import { usePathname } from '@/spa/router';
import { cn } from '@/lib/utils';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { settingsHomeHref } from '@/features/settings/settings-navigation';
import {
  getPrimaryNavActiveId,
  getPrimaryNavItems,
  resolvePrimaryNavItems,
  type ResolvedPrimaryNavItem
} from '@/config/nav-config';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { requestKBarOpen } from '@/components/kbar/kbar-open-signal';
import { useAuthUser } from '@/lib/auth/use-auth-user';
import { useSignOut } from '@/lib/auth/use-sign-out';
import { UserAvatarProfile } from '@/components/user-avatar-profile';
import {
  useAgentPanel,
  getAgentWorkspaceId,
  isAgentWorkspace
} from '@/features/ai-agent/components/agent-panel';
import { usePushPanelStore } from '@/lib/push-panel-store';

/**
 * Mobile bottom tab bar (Batch 2 of the tablet + phone responsive pass).
 *
 * Phone (<768px) only — rendered as the last child of the shell's flex
 * column so it docks at the bottom without covering content (no `fixed`,
 * no content padding hacks). Tablet/desktop render nothing.
 *
 * 4 tabs + More (5 thumb-friendly slots): the two lowest-traffic project
 * destinations (Models, Project Settings) and Org Settings live inside the
 * More bottom-sheet, alongside Account / Notifications / Organizations.
 */
export function MobileBottomNav() {
  const { isPhone } = useBreakpoint();
  const [moreOpen, setMoreOpen] = React.useState(false);
  const pathname = usePathname();

  // Close the More sheet on navigation.
  React.useEffect(() => {
    setMoreOpen(false);
  }, [pathname]);

  if (!isPhone) return null;

  return (
    <>
      <MobileTabBar onMore={() => setMoreOpen(true)} />
      <MoreSheet open={moreOpen} onOpenChange={setMoreOpen} />
    </>
  );
}

function useMobileNav(): {
  tabs: ResolvedPrimaryNavItem[];
  overflow: ResolvedPrimaryNavItem[];
  activeId: string | null;
} {
  const pathname = usePathname();
  const routes = useWorkspaceRoutes();
  const activeId = getPrimaryNavActiveId(pathname);
  const all = resolvePrimaryNavItems(routes, getPrimaryNavItems());
  // 4 tabs + More: the first four primary destinations stay in the bar,
  // the rest go to the sheet.
  const tabs = all.slice(0, 4);
  const overflow = all.slice(4);
  return { tabs, overflow, activeId };
}

function MobileTabBar({ onMore }: { onMore: () => void }) {
  const { t } = useTranslation();
  const { tabs, activeId } = useMobileNav();
  return (
    <nav
      aria-label={t('common.primaryNavAria')}
      className='bg-background/95 border-t pb-safe shrink-0 backdrop-blur-md'
    >
      <div className='grid grid-cols-5'>
        {tabs.map((item) => (
          <MobileTabItem key={item.id} item={item} isActive={item.id === activeId} />
        ))}
        <button
          type='button'
          aria-label={t('common.more', 'More')}
          onClick={onMore}
          className='text-muted-foreground flex min-h-[56px] cursor-pointer flex-col items-center justify-center gap-1 text-xs font-medium'
        >
          <Icons.moreHorizontal className='size-5' />
          <span>{t('common.more', 'More')}</span>
        </button>
      </div>
    </nav>
  );
}

function MobileTabItem({ item, isActive }: { item: ResolvedPrimaryNavItem; isActive: boolean }) {
  const Icon = Icons[item.icon];
  return (
    <Link
      href={item.url}
      aria-label={item.title}
      aria-current={isActive ? 'page' : undefined}
      className={cn(
        'flex min-h-[56px] flex-col items-center justify-center gap-1 text-xs font-medium',
        isActive ? 'text-foreground' : 'text-muted-foreground'
      )}
    >
      <Icon className='size-5' stroke={isActive ? 2 : 1.5} />
      <span className='max-w-full truncate px-1'>{item.title}</span>
    </Link>
  );
}

function MoreSheet({
  open,
  onOpenChange
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const { overflow, activeId } = useMobileNav();
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side='bottom' className='max-h-[70dvh] overflow-y-auto px-4 pt-2 pb-safe'>
        <SheetHeader>
          <SheetTitle className='text-left text-sm'>{t('common.more', 'More')}</SheetTitle>
        </SheetHeader>
        <ul className='flex flex-col gap-1 pb-4'>
          {overflow.map((item) => {
            const Icon = Icons[item.icon];
            const isActive = item.id === activeId;
            return (
              <li key={item.id}>
                <Link
                  href={item.url}
                  aria-current={isActive ? 'page' : undefined}
                  className='app-sidebar-item flex h-11 items-center gap-3 rounded-md px-3 text-sm outline-none'
                >
                  <Icon className='size-5 shrink-0' />
                  <span className='truncate'>{item.title}</span>
                </Link>
              </li>
            );
          })}
          <MoreLink
            href={activeOrgId ? `/w/${activeOrgId}/agent` : '/organizations'}
            icon='buildingCommunity'
            label={t('nav.allOrganizations', 'All organizations')}
          />
          {/* No app header on phone — global search lives here. */}
          <li>
            <button
              type='button'
              onClick={() => {
                onOpenChange(false);
                requestKBarOpen();
              }}
              className='app-sidebar-item flex h-11 w-full cursor-pointer items-center gap-3 rounded-md px-3 text-sm outline-none'
            >
              <Icons.search className='size-5 shrink-0' />
              <span className='truncate'>{t('menu.commandMenu', 'Open command menu')}</span>
            </button>
          </li>
          {/* Per-page Ask AI entry for phone (same drawer as desktop). */}
          <AskAiSheetRow onDone={() => onOpenChange(false)} />
          <MoreLink
            href='/notifications'
            icon='notification'
            label={t('nav.notifications', 'Notifications')}
          />
          <MoreLink
            href={settingsHomeHref(activeOrgId)}
            icon='settings'
            label={t('nav.settings', 'Settings')}
          />
          {/* No rail on phone, so the sheet owns the only account surface:
              profile entry + sign out. (Theme/language stay in the desktop
              rail popup for now — follow-up.) */}
          <MoreAccount />
        </ul>
      </SheetContent>
    </Sheet>
  );
}

/**
 * Phone Ask AI entry — same push drawer as the desktop rail row. Null on
 * the agent page and without workspace context (same rule as
 * AgentPanelTrigger). Closes the sheet before toggling the drawer.
 */
function AskAiSheetRow({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  const panel = useAgentPanel();
  const activePushPanel = usePushPanelStore((s) => s.activePushPanel);
  const pathname = usePathname();
  if (!getAgentWorkspaceId(pathname) || isAgentWorkspace(pathname)) return null;
  const isActive = activePushPanel === 'ai_agent';
  return (
    <li>
      <button
        type='button'
        onClick={() => {
          onDone();
          if (isActive) panel.close();
          else panel.open();
        }}
        className='app-sidebar-item flex h-11 w-full cursor-pointer items-center gap-3 rounded-md px-3 text-sm outline-none'
      >
        <Icons.sparkles className='size-5 shrink-0' />
        <span className='truncate'>{t('agent.askAi')}</span>
      </button>
    </li>
  );
}

/**
 * Phone account surface (the rail popup doesn't exist below 768px):
 * profile entry linking to /account/me, plus sign out.
 */
function MoreAccount() {
  const { t } = useTranslation();
  const { user } = useAuthUser();
  const signOut = useSignOut();
  const displayName = user?.fullName || t('menu.account', 'Account');
  const email = user?.primaryEmail || '';
  return (
    <>
      <li>
        <Link
          href='/account/me'
          className='app-sidebar-item flex h-11 items-center gap-3 rounded-md px-3 text-sm outline-none'
        >
          <UserAvatarProfile className='size-7 shrink-0 rounded-full' showInfo={false} user={user ?? null} />
          <span className='min-w-0 flex-1'>
            <span className='block truncate'>{displayName}</span>
            {email && <span className='text-muted-foreground block truncate text-xs'>{email}</span>}
          </span>
        </Link>
      </li>
      <li>
        <button
          type='button'
          onClick={() => void signOut()}
          className='app-sidebar-item flex h-11 w-full cursor-pointer items-center gap-3 rounded-md px-3 text-sm outline-none'
        >
          <Icons.logout className='size-5 shrink-0' />
          <span className='truncate'>{t('menu.signOut')}</span>
        </button>
      </li>
    </>
  );
}

function MoreLink({
  href,
  icon,
  label
}: {
  href: string;
  icon: keyof typeof Icons;
  label: string;
}) {
  const Icon = Icons[icon];
  return (
    <li>
      <Link
        href={href}
        className='app-sidebar-item flex h-11 items-center gap-3 rounded-md px-3 text-sm outline-none'
      >
        <Icon className='size-5 shrink-0' />
        <span className='truncate'>{label}</span>
      </Link>
    </li>
  );
}
