'use client';

import * as React from 'react';
import { useTheme } from 'next-themes';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useAuthUser } from '@/lib/auth/use-auth-user';
import { useAuthContext } from '@/lib/auth/auth-context';
import { useSignOut } from '@/lib/auth/use-sign-out';
import { usePathname, useRouter } from '@/spa/router';
import {
  getMyProfile,
  peekCachedMyProfile,
  type MyProfile
} from '@/features/settings/self-service';
import { SUPPORTED_LANGUAGES, i18n, setLanguage } from '@/lib/i18n';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { useOrgList } from '@/lib/auth/use-org-list';
import { settingsHomeHref } from '@/features/settings/settings-navigation';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { useOrgPlan } from '@/features/billing/use-org-plan';
import { PlanBadge } from './plan-badge';
import { OrgAvatar } from '@/components/org-avatar';
import {
  useNotificationList,
  useUnreadNotificationCount,
  useMarkNotificationRead,
  useMarkAllNotificationsRead
} from '@/features/notifications/utils/store';
import { usePrimaryNavStore } from '@/lib/primary-nav-store';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { cn } from '@/lib/utils';

import { Icons } from '@/components/icons';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { UserAvatarProfile } from '@/components/user-avatar-profile';

/**
 * Account entry — MotherDuck/Claude-style bottom-left button opening an
 * upward popup (see docs/design/reference/shell-no-header-mockup.html).
 * This is the ONLY account surface now that the app header is gone.
 *
 * Rail button (expanded): avatar + display name + subtle chevron
 * (no plan pill, no action — MotherDuck-style single row). Collapsed:
 * avatar only (unread dot preserved). The popup's profile header shows
 * the plan pill under the email. The popup holds, then one Submenu row
 * each for workspace (current + switcher + All + New), Notifications
 * (quick-view flyout — the popup height never depends on the list),
 * Settings, Billing, Theme (System/Dark/Light), Language,
 * Switch account, Sign out. Deliberately NO command-menu /
 * keyboard-shortcuts rows — search is the rail icon + Ctrl+K + phone
 * sheet. Every flyout shares the same Sub → SubTrigger → SubContent
 * contract (right-side placement, 8px offset, lg shadow, chevron,
 * radio-check selection, Base UI keyboard + Escape); the only
 * deliberate width exception is Notifications (w-80 content preview
 * vs w-56 elsewhere).
 */
export function UserAccountMenu() {
  const { t } = useTranslation();
  const { user } = useAuthUser();
  const { switchAccount } = useAuthContext();
  const signOut = useSignOut();
  const router = useRouter();
  const pathname = usePathname();
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  const setActiveOrgId = useActiveOrgStore((state) => state.setActiveOrgId);
  const { isLoaded: orgsLoaded, organizations } = useOrgList();
  const routes = useWorkspaceRoutes();
  const { plan } = useOrgPlan(activeOrgId);
  const { theme, setTheme } = useTheme();
  const railState = usePrimaryNavStore((s) => s.state);
  const { isTablet } = useBreakpoint();
  const railExpanded = railState === 'expanded' && !isTablet;

  const [currentLng, setCurrentLng] = React.useState(() => i18n.language?.split('-')[0] ?? 'en');

  const [profile, setProfile] = React.useState<MyProfile | null>(() => peekCachedMyProfile());
  React.useEffect(() => {
    getMyProfile()
      .then(setProfile)
      .catch((error) => console.error('Failed to refresh profile for account menu.', error));
  }, []);

  const displayName = profile?.displayName || user?.fullName || 'Account';
  const email = profile?.email || user?.primaryEmail || '';
  const activeOrg = organizations.find((org) => org.id === activeOrgId) ?? null;
  const themeOptions = {
    system: { icon: Icons.deviceDesktop, label: t('menu.system') },
    dark: { icon: Icons.moon, label: t('menu.darkMode') },
    light: { icon: Icons.sun, label: t('menu.lightMode') }
  } as const;
  const activeThemeKey = (
    theme === 'dark' || theme === 'light' ? theme : 'system'
  ) as keyof typeof themeOptions;
  const ActiveThemeIcon = themeOptions[activeThemeKey].icon;

  // Notifications flyout (the old header NotificationCenter, folded in
  // here). The SSE stream itself is mounted once in the shell (see
  // static-console-shell.tsx) so it stays alive outside the rail too.
  const { data } = useNotificationList();
  const notifications = data?.notifications ?? [];
  const unreadCount = useUnreadNotificationCount();
  const markAsRead = useMarkNotificationRead();
  const markAllAsRead = useMarkAllNotificationsRead();

  function changeLanguage(code: string): void {
    // setLanguage (not i18n.changeLanguage): ensures the English bundle is
    // loaded first — en.json ships lazily, see lib/i18n.ts.
    // `explicit` records a deliberate pick so the hosted login page follows
    // it on the next sign-in instead of re-detecting the browser language.
    void setLanguage(code === 'en' ? 'en' : 'zh', { explicit: true });
    setCurrentLng(code);
  }

  function copyEmail(): void {
    if (!email) return;
    try {
      void navigator.clipboard.writeText(email).then(() => toast.success(t('common.copied')));
    } catch {
      // Clipboard unavailable (non-secure context) — the address is still
      // visible for manual copying, so stay silent.
    }
  }

  function switchWorkspace(orgId: string): void {
    if (orgId === activeOrgId) return;
    setActiveOrgId(orgId, { explicit: true });
    // Preserves the current section (team/settings/etc.) when already on a
    // workspace-scoped page, so switching workspace while looking at Team
    // takes you to the NEW workspace's Team page, not back to its home.
    const sectionMatch = pathname.match(/^\/w\/[^/]+\/(.+)$/);
    const section = sectionMatch?.[1] ?? 'agent';
    router.push(`/w/${orgId}/${section}`);
  }

  const avatarWithDot = (
    <span className='relative flex shrink-0 items-center justify-center'>
      <UserAvatarProfile className='size-7 rounded-full' showInfo={false} user={user ?? null} />
      {unreadCount > 0 && (
        <span
          aria-hidden='true'
          className='bg-destructive absolute -top-0.5 -right-0.5 size-2.5 rounded-full border-2 border-sidebar'
        />
      )}
    </span>
  );

  // Base UI `render` clones props onto this element, so it must be a host
  // element (a component would need ref forwarding).
  //
  // Single-row trigger in BOTH states: fixed avatar + name with ellipsis
  // + subtle chevron (expanded only) — collapse only fades the name out
  // via max-width, it never re-centers the row. The avatar's left edge is
  // pinned at 14px from the rail in both states (expanded: 12px gutter +
  // 2px `pl-0.5`; collapsed: 6px gutter + 8px `px-2`), so there is zero
  // horizontal drift. Plan and subscription actions live inside the popup
  // (MotherDuck-style profile header), not on the trigger row.
  const trigger = (
    <button
      type='button'
      aria-label={t('common.accountMenuAria')}
      title={railExpanded ? undefined : t('common.accountMenuAria')}
      className={cn(
        'hover:bg-sidebar-hover pointer-coarse:min-h-11 flex h-9 w-full cursor-pointer items-center rounded-md text-left transition-colors outline-none focus-visible:border-ring focus-visible:ring-[2px] focus-visible:ring-ring/30',
        railExpanded ? 'gap-2 pr-2 pl-0.5' : 'gap-0 px-2'
      )}
    >
      {avatarWithDot}
      <span
        className={cn(
          'text-body min-w-0 flex-1 truncate text-card-foreground transition-[max-width,opacity] duration-200 ease-out',
          railExpanded ? 'max-w-[10rem] opacity-100' : 'max-w-0 opacity-0'
        )}
      >
        {displayName}
      </span>
      {/* Claude-style: the trigger chevron always points down (the popup
          opens upward, but the affordance reads as a menu, not a drawer). */}
      {railExpanded && <Icons.chevronDown className='size-3.5 shrink-0 opacity-50' />}
    </button>
  );

  // Single-row trigger (avatar + name + chevron); plan and subscription
  // actions live inside the popup's profile header (MotherDuck-style),
  // not on the trigger row.
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={trigger} />
      <DropdownMenuContent
        // Fixed 240px (w-60): the old anchor-width + min-w-72 ran ~288px
        // wide for a single-column menu. Flyouts keep their own widths.
        className='w-60 rounded-md'
        side='top'
        align='start'
        sideOffset={4}
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel className='p-0 font-normal'>
            <div className='flex flex-col items-center px-2 pt-2 pb-1.5 text-center'>
              <UserAvatarProfile
                className='size-11 rounded-full'
                showInfo={false}
                user={user ?? null}
              />
              <div className='text-body mt-2 truncate font-semibold'>{displayName}</div>
              <div className='text-muted-foreground flex max-w-full items-center gap-1 text-xs'>
                <span className='truncate'>{email}</span>
                {email && (
                  <button
                    type='button'
                    aria-label={t('common.copy')}
                    onClick={copyEmail}
                    className='hover:bg-accent shrink-0 cursor-pointer rounded p-0.5 transition-colors'
                  >
                    <Icons.copy className='size-3' />
                  </button>
                )}
              </div>
              {/* Plan pill under the identity (MotherDuck-style): the
                  trigger row stays icon + name only. */}
              <PlanBadge plan={plan} className='mt-2' />
            </div>
          </DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator className='bg-border/60' />
        {/* Workspace switcher — one level down so the parent popup
            height never depends on the workspace count (the P0 fix:
            the old inline list made the popup excessively tall).
            Trigger shows the current workspace; the flyout owns the
            list + All + New rows. */}
        <DropdownMenuGroup>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger className='cursor-pointer text-body transition-colors'>
              {activeOrg ? (
                <OrgAvatar orgId={activeOrg.id} name={activeOrg.name} />
              ) : (
                <Icons.buildingCommunity className='size-3.5' />
              )}
              <span className='min-w-0 flex-1 truncate'>
                {activeOrg?.name ?? t('switcher.workspace')}
              </span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className='w-56'>
              <div className='text-muted-foreground px-2 pt-1 text-xs font-medium'>
                {t('switcher.organization')}
              </div>
              {!orgsLoaded ? (
                <div className='text-muted-foreground px-2 py-1.5 text-xs'>{t('common.loading')}</div>
              ) : organizations.length === 0 ? (
                <div className='text-muted-foreground px-2 py-1.5 text-xs'>
                  {t('switcher.noOrgs')}
                </div>
              ) : (
                <div className='max-h-[12rem] overflow-y-auto'>
                  {organizations.map((org) => (
                    <DropdownMenuItem
                      key={org.id}
                      className='cursor-pointer text-body transition-colors'
                      onClick={() => switchWorkspace(org.id)}
                    >
                      <OrgAvatar orgId={org.id} name={org.name} />
                      <span className='min-w-0 flex-1 truncate'>{org.name}</span>
                      {org.id === activeOrgId && <Icons.check className='size-3.5 shrink-0' />}
                    </DropdownMenuItem>
                  ))}
                </div>
              )}
              <DropdownMenuSeparator className='bg-border/60' />
              <DropdownMenuItem
                className='cursor-pointer text-body transition-colors'
                onClick={() => router.push('/organizations')}
              >
                <Icons.buildingCommunity className='size-3.5' />
                {t('switcher.allOrgs')}
              </DropdownMenuItem>
              <DropdownMenuItem
                className='cursor-pointer text-body transition-colors'
                onClick={() => router.push('/organizations/new')}
              >
                <Icons.add className='size-3.5' />
                {t('switcher.newOrg')}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuGroup>
        <DropdownMenuSeparator className='bg-border/60' />
        {/* Notifications live one level down — a quick-view flyout — so
            the popup height never depends on the notification list. */}
        <DropdownMenuGroup>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger className='cursor-pointer text-body transition-colors'>
              <Icons.notification className='size-3.5' />
              {t('menu.notifications', 'Notifications')}
              {unreadCount > 0 && (
                <span className='bg-muted text-muted-foreground ml-auto rounded-full px-1.5 py-0.5 text-xs'>
                  {t('notifications.newCount', { count: unreadCount })}
                </span>
              )}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className='w-80'>
              <div className='text-muted-foreground flex items-center gap-2 px-2 pt-1 text-xs font-medium'>
                <span className='flex-1 truncate'>{t('menu.notifications', 'Notifications')}</span>
                {unreadCount > 0 && (
                  <button
                    type='button'
                    onClick={() => markAllAsRead.mutate()}
                    className='text-primary-strong cursor-pointer rounded px-1 py-0.5 text-xs hover:underline'
                  >
                    {t('notifications.markAllRead')}
                  </button>
                )}
              </div>
              {notifications.length === 0 ? (
                <div className='text-muted-foreground px-2 py-1.5 text-xs'>
                  {t('notifications.noNotificationsYet')}
                </div>
              ) : (
                notifications.slice(0, 5).map((notification) => (
                  <DropdownMenuItem
                    key={notification.id}
                    className='cursor-pointer text-body transition-colors'
                    onClick={() => {
                      if (notification.status === 'unread') markAsRead.mutate(notification.id);
                    }}
                  >
                    <span
                      aria-hidden='true'
                      className={cn(
                        'size-[7px] shrink-0 rounded-full',
                        notification.status === 'unread'
                          ? 'bg-primary-strong'
                          : 'border border-border'
                      )}
                    />
                    <span className='min-w-0 flex-1'>
                      <span className='block truncate'>{notification.title}</span>
                      {notification.body && (
                        <span className='text-muted-foreground block truncate text-xs'>
                          {notification.body}
                        </span>
                      )}
                    </span>
                  </DropdownMenuItem>
                ))
              )}
              <DropdownMenuSeparator className='bg-border/60' />
              <DropdownMenuItem
                className='cursor-pointer text-body transition-colors'
                onClick={() => router.push('/notifications')}
              >
                <Icons.notification className='size-3.5' />
                {t('menu.viewAll', 'View all')}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuGroup>
        <DropdownMenuSeparator className='bg-border/60' />
        <DropdownMenuGroup>
          <DropdownMenuItem
            className='cursor-pointer text-body transition-colors'
            onClick={() => router.push(settingsHomeHref(activeOrgId))}
          >
            <Icons.settings className='size-3.5' /> {t('nav.settings')}
          </DropdownMenuItem>
          {routes?.billing && (
            <DropdownMenuItem
              className='cursor-pointer text-body transition-colors'
              onClick={() => routes.billing && router.push(routes.billing)}
            >
              <Icons.creditCard className='size-3.5' /> {t('menu.billing', 'Billing')}
            </DropdownMenuItem>
          )}
        </DropdownMenuGroup>
        <DropdownMenuSeparator className='bg-border/60' />
        <DropdownMenuGroup>
          {/* Theme lives one level down (System / Dark / Light), same
              Parent → Submenu → Selection model as Workspace and
              Language — the old inline radio group is what kept the
              popup tall and the pattern inconsistent. */}
          <DropdownMenuSub>
            <DropdownMenuSubTrigger className='cursor-pointer text-body transition-colors'>
              <ActiveThemeIcon className='size-3.5' />
              <span className='min-w-0 flex-1 truncate'>
                {t('menu.theme')}
                <span className='text-muted-foreground'> · {themeOptions[activeThemeKey].label}</span>
              </span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className='w-56'>
              <DropdownMenuRadioGroup value={theme ?? 'system'} onValueChange={setTheme}>
                <DropdownMenuRadioItem
                  value='system'
                  className='cursor-pointer text-body transition-colors'
                  closeOnClick
                >
                  <Icons.deviceDesktop className='size-3.5' />
                  {t('menu.system')}
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem
                  value='dark'
                  className='cursor-pointer text-body transition-colors'
                  closeOnClick
                >
                  <Icons.moon className='size-3.5' />
                  {t('menu.darkMode')}
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem
                  value='light'
                  className='cursor-pointer text-body transition-colors'
                  closeOnClick
                >
                  <Icons.sun className='size-3.5' />
                  {t('menu.lightMode')}
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          {/* Language submenu */}
          <DropdownMenuSub>
            <DropdownMenuSubTrigger className='cursor-pointer text-body transition-colors'>
              <Icons.globe className='size-3.5' />
              {t('menu.language')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className='w-56'>
              <DropdownMenuRadioGroup value={currentLng} onValueChange={changeLanguage}>
                {SUPPORTED_LANGUAGES.map((lang) => (
                  <DropdownMenuRadioItem
                    key={lang.code}
                    value={lang.code}
                    className='cursor-pointer text-body transition-colors'
                  >
                    {lang.label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuGroup>
        <DropdownMenuSeparator className='bg-border/60' />
        <DropdownMenuGroup>
          <DropdownMenuItem
            className='cursor-pointer text-body transition-colors'
            onClick={() => void switchAccount()}
          >
            <Icons.login className='size-3.5' /> {t('menu.switchAccount')}
          </DropdownMenuItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator className='bg-border/60' />
        <DropdownMenuItem
          className='cursor-pointer text-body transition-colors'
          onClick={() => void signOut()}
        >
          <Icons.logout className='size-3.5' /> {t('menu.signOut')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
