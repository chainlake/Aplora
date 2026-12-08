'use client';
import { getNavGroups } from '@/config/nav-config';
import { KBarAnimator, KBarPortal, KBarPositioner, KBarProvider, KBarSearch } from 'kbar';
import { useRouter } from '@/spa/router';
import { useEffect, useMemo, type TouchEvent, type WheelEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useKBar } from 'kbar';
import RenderResults from './render-result';
import useThemeSwitching from './use-theme-switching';
import { consumePendingKBarOpen, subscribeKBarOpen } from './kbar-open-signal';
import { useFilteredNavGroups } from '@/hooks/use-nav';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import type { WorkspaceRouteResolver } from '@/features/workspaces/hooks/use-workspace-routes';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { settingsHomeHref } from '@/features/settings/settings-navigation';

export default function KBar({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();
  const router = useRouter();
  const navGroups = useMemo(() => getNavGroups(), []);
  const filteredGroups = useFilteredNavGroups(navGroups);
  const workspaceRoutes = useWorkspaceRoutes();
  // Config nav items keep their URL as a resolver (workspace-relative);
  // resolve once at render so the command palette never pushes `undefined`.
  const resolveUrl = (url: string | ((r: WorkspaceRouteResolver | null) => string)) =>
    typeof url === 'function' ? url(workspaceRoutes) : url;

  const actions = useMemo(() => {
    const navigateTo = (url: string) => {
      router.push(url);
    };

    // Settings is one page with an Organization and a My Account section;
    // this opens its home page (see settingsHomeHref). The Cmd+, shortcut
    // uses the same entry point.
    const settingsAction = {
      id: 'settingsAction',
      name: t('nav.settings'),
      shortcut: ['mod', ','],
      keywords: 'settings preferences configuration account',
      section: t('kbar.navigation'),
      subtitle: t('kbar.openAccountSettings'),
      perform: () => navigateTo(settingsHomeHref(useActiveOrgStore.getState().activeOrgId))
    };

    const allItems = filteredGroups.flatMap((group) => group.items);

    const navActions = allItems.flatMap((navItem) => {
      const baseAction =
        navItem.url !== '#'
          ? {
              id: `${navItem.title.toLowerCase()}Action`,
              name: navItem.title,
              shortcut: navItem.shortcut,
              keywords: navItem.title.toLowerCase(),
              section: t('kbar.navigation'),
              subtitle: t('kbar.goTo', { title: navItem.title }),
              perform: () => navigateTo(resolveUrl(navItem.url))
            }
          : null;

      const childActions =
        navItem.items?.map((childItem) => ({
          id: `${childItem.title.toLowerCase()}Action`,
          name: childItem.title,
          shortcut: childItem.shortcut,
          keywords: childItem.title.toLowerCase(),
          section: navItem.title,
          subtitle: t('kbar.goTo', { title: childItem.title }),
          perform: () => navigateTo(resolveUrl(childItem.url))
        })) ?? [];

      return baseAction ? [baseAction, ...childActions] : childActions;
    });

    return [settingsAction, ...navActions];
  }, [router, filteredGroups, t]);

  return (
    <KBarProvider actions={actions} options={{ disableDocumentLock: true }}>
      <KBarComponent>{children}</KBarComponent>
    </KBarProvider>
  );
}

function isResultListTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[data-kbar-results]') !== null;
}

const KBarComponent = ({ children }: { children: React.ReactNode }) => {
  useThemeSwitching();
  const { query } = useKBar();

  // The lazy host mounts this provider on the first open request while the
  // request itself is recorded as pending — open immediately on mount so
  // the first search click / Ctrl+K doesn't just silently mount.
  // After mount, keep listening: every header search click re-fires
  // requestKBarOpen, and without this subscription nothing would open the
  // palette anymore (kbar only owns its own Ctrl+K shortcut internally).
  // Toggle (not set-open) matches kbar semantics: clicking while open
  // closes it, same as pressing the shortcut twice.
  useEffect(() => {
    if (consumePendingKBarOpen()) query.toggle();
    return subscribeKBarOpen(() => query.toggle());
  }, [query]);

  function preventBackgroundScroll(
    event: WheelEvent<HTMLDivElement> | TouchEvent<HTMLDivElement>
  ): void {
    if (!isResultListTarget(event.target)) event.preventDefault();
  }

  return (
    <>
      <KBarPortal>
        <KBarPositioner className='bg-background/60 fixed inset-0 z-99999 p-0!'>
          <div
            className='flex size-full justify-center overflow-hidden overscroll-contain'
            onWheel={preventBackgroundScroll}
            onTouchMove={preventBackgroundScroll}
          >
            <KBarAnimator className='bg-card text-card-foreground relative mt-32! w-full max-w-[600px] transform-none! overflow-hidden rounded-lg border text-sm font-normal shadow-lg'>
              <div className='bg-card border-border sticky top-0 z-10 border-b'>
                <KBarSearch className='bg-card w-full border-none px-4 py-3 text-sm font-normal outline-hidden focus:ring-0 focus:ring-offset-0 focus:outline-hidden' />
              </div>
              <div data-kbar-results className='max-h-[400px] overflow-y-auto overscroll-contain'>
                <RenderResults />
              </div>
            </KBarAnimator>
          </div>
        </KBarPositioner>
      </KBarPortal>
      {children}
    </>
  );
};
