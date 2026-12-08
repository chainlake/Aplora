'use client';

import * as React from 'react';
import { Outlet } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { usePathname } from '@/spa/router';
import Link from '@/spa/link';
import { Icons } from '@/components/icons';
import { Heading } from '@/components/ui/heading';
import { cn } from '@/lib/utils';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import {
  getSettingsNavigation,
  normalizeSettingsPath,
  type SettingsNavigationGroup,
  type SettingsNavigationItem
} from '@/features/settings/settings-navigation';

// Pages whose content is a wide table or chart; everything else is a form
// column.
const WIDE_PAGE = /\/(audit|logs|team|billing)$/;

/**
 * Single Settings shell for both the workspace (Organization) and the
 * personal (My Account) pages. A 240px left sidebar holds a back button and
 * two flat sections, with no second level of navigation. The active page is
 * supplied by the parent route's `<Outlet />`. The Primary Rail and Tier2
 * sidebars are hidden for the whole Settings area by `static-console-shell`
 * (see `isSettingsPath`).
 */
export function SettingsLayout(): React.ReactElement {
  const { t, i18n } = useTranslation();
  const lng = i18n.language;
  const pathname = normalizeSettingsPath(usePathname());
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);

  const groups = React.useMemo<SettingsNavigationGroup[]>(
    () => getSettingsNavigation(activeOrgId),
    [activeOrgId, lng]
  );
  const allItems = groups.flatMap((group) => group.items);
  const activeItem: SettingsNavigationItem | null =
    allItems.find((item) => item.href === pathname) ?? null;
  const isWide = WIDE_PAGE.test(pathname);

  // Same target as the header logo: the workspace home, or the organization
  // list when no workspace is active.
  const homeHref = activeOrgId ? `/w/${activeOrgId}/overview` : '/organizations';

  const backButton = (
    <Link
      href={homeHref}
      className='text-muted-foreground hover:text-foreground flex h-12 w-full cursor-pointer items-center gap-2 px-5 text-body transition-colors'
    >
      <Icons.arrowLeft className='size-3.5' stroke={1.5} />
      {t('settingsNav.back')}
    </Link>
  );

  return (
    <div className='flex min-h-0 flex-1 flex-col overflow-hidden'>
      {/* Phone (<768px): the sidebar becomes a top horizontal chip nav. */}
      <div className='border-b md:hidden'>
        {backButton}
        <nav className='flex gap-1 overflow-x-auto px-3 py-2' aria-label={t('settingsNav.aria')}>
          {allItems.map((item) => {
            const isActive = item.href === pathname;
            return (
              <Link
                key={item.id}
                href={item.href}
                aria-current={isActive ? 'page' : undefined}
                data-active={isActive ? 'true' : undefined}
                className={cn(
                  'app-sidebar-item flex h-9 shrink-0 items-center rounded-md px-3 text-body whitespace-nowrap outline-none',
                  isActive && 'font-medium'
                )}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>
      </div>
      <div className='flex min-h-0 flex-1'>
        <aside className='hidden w-60 shrink-0 flex-col border-r border-border md:flex'>
          <div className='border-b'>{backButton}</div>
          <nav className='flex-1 overflow-y-auto px-2 py-3' aria-label={t('settingsNav.aria')}>
            {groups.map((group, groupIdx) => (
              <div key={group.id} className={cn(groupIdx > 0 && 'mt-4')}>
                <div className='text-muted-foreground px-3 pb-1.5 text-xs font-medium tracking-wider uppercase'>
                  {group.label}
                </div>
                <ul className='space-y-0.5'>
                  {group.items.map((item) => {
                    const Icon = Icons[item.icon];
                    const isActive = item.href === pathname;
                    return (
                      <li key={item.id}>
                        <Link
                          href={item.href}
                          aria-current={isActive ? 'page' : undefined}
                          data-active={isActive ? 'true' : undefined}
                          className={cn(
                            // app-sidebar-item (src/spa/styles.css) owns the hover and
                            // active colors so this row matches the other sidebars.
                            'app-sidebar-item flex h-8 items-center gap-2 rounded-md px-3 text-body transition-colors outline-none',
                            isActive && 'font-medium'
                          )}
                        >
                          <Icon className='size-3.5 shrink-0' stroke={1.5} />
                          <span className='truncate'>{item.label}</span>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </nav>
        </aside>
        <div className='flex min-w-0 flex-1 flex-col overflow-y-auto'>
          <div
            className={cn(
              'mx-auto w-full px-6 py-10 md:px-10 md:py-12',
              isWide ? 'max-w-[75rem]' : 'max-w-3xl'
            )}
          >
            <div className='mb-8'>
              <Heading
                title={activeItem?.label ?? t('nav.settings')}
                description={activeItem?.description ?? ''}
              />
            </div>
            <Outlet />
          </div>
        </div>
      </div>
    </div>
  );
}
