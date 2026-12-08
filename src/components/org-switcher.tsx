'use client';

import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { useOrgList } from '@/lib/auth/use-org-list';
import { Icons } from '@/components/icons';
import { OrgAvatar } from '@/components/org-avatar';
import { usePathname, useRouter } from '@/spa/router';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar
} from '@/components/ui/sidebar';
import { Input } from '@/components/ui/input';
import { useEffect } from 'react';

/**
 * Workspace switcher (workspace flattening: replaces the old org+project
 * switcher). Lists every workspace the caller belongs to, switches with a
 * single click (preserving the current sub-path when inside `/w/:id/...`),
 * and offers "Create workspace" at the bottom (routes to
 * `/organizations/new`, which owns the creation form). No project list --
 * the project layer is gone.
 */
export function OrgSwitcher() {
  const { t } = useTranslation();
  const { state } = useSidebar();
  const router = useRouter();
  const pathname = usePathname();
  const { isLoaded, organizations } = useOrgList();

  const orgId = useActiveOrgStore((activeOrgState) => activeOrgState.activeOrgId);
  const setActiveOrgId = useActiveOrgStore((activeOrgState) => activeOrgState.setActiveOrgId);
  const [menuOpen, setMenuOpen] = useState(false);
  const [workspaceSearch, setWorkspaceSearch] = useState('');
  const [workspaceSearchFocused, setWorkspaceSearchFocused] = useState(false);
  const [highlightedWorkspaceId, setHighlightedWorkspaceId] = useState<string | null>(null);
  const [suppressTriggerFocusRing, setSuppressTriggerFocusRing] = useState(false);
  const workspaceSearchRef = useRef<HTMLInputElement>(null);

  const activeOrganization =
    organizations.find((org) => org.id === orgId) ?? organizations[0] ?? null;

  const hasManyWorkspaces = organizations.length > 8;
  const orderedWorkspaces = hasManyWorkspaces
    ? organizations.toSorted((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
      )
    : organizations;
  const visibleWorkspaces = hasManyWorkspaces
    ? orderedWorkspaces.filter((org) =>
        org.name.toLowerCase().includes(workspaceSearch.trim().toLowerCase())
      )
    : orderedWorkspaces;

  useEffect(() => {
    if (!workspaceSearchFocused) {
      setHighlightedWorkspaceId(null);
      return;
    }
    setHighlightedWorkspaceId((current) =>
      current && visibleWorkspaces.some((org) => org.id === current) ? current : null
    );
  }, [workspaceSearchFocused, workspaceSearch, visibleWorkspaces]);

  useEffect(() => {
    function handleMousedown() {
      setSuppressTriggerFocusRing(false);
    }
    document.addEventListener('mousedown', handleMousedown);
    return () => document.removeEventListener('mousedown', handleMousedown);
  }, []);

  function closeMenu() {
    setMenuOpen(false);
    setSuppressTriggerFocusRing(true);
  }

  function handleWorkspaceSelect(nextOrgId: string) {
    setActiveOrgId(nextOrgId, { explicit: true });
    setWorkspaceSearch('');
    closeMenu();
    // Preserve the current sub-path when switching inside /w/:id/... (e.g.
    // stay on sql-editor); otherwise land on the agent page.
    const currentWorkspaceRoute = pathname.match(/^\/w\/[^/]+(\/.*)?$/);
    router.push(
      currentWorkspaceRoute
        ? `/w/${nextOrgId}${currentWorkspaceRoute[1] ?? '/agent'}`
        : `/w/${nextOrgId}/agent`
    );
  }

  function handleWorkspaceSearchKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    event.stopPropagation();

    if (event.key === 'Escape') {
      event.preventDefault();
      setWorkspaceSearch('');
      workspaceSearchRef.current?.blur();
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      if (highlightedWorkspaceId) handleWorkspaceSelect(highlightedWorkspaceId);
      return;
    }

    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    if (visibleWorkspaces.length === 0) return;
    const currentIndex = visibleWorkspaces.findIndex((org) => org.id === highlightedWorkspaceId);
    const offset = event.key === 'ArrowDown' ? 1 : -1;
    const nextIndex =
      currentIndex === -1
        ? event.key === 'ArrowDown'
          ? 0
          : visibleWorkspaces.length - 1
        : (currentIndex + offset + visibleWorkspaces.length) % visibleWorkspaces.length;
    setHighlightedWorkspaceId(visibleWorkspaces[nextIndex].id);
  }

  if (!isLoaded) {
    return (
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton size='lg' disabled>
            <div className='bg-sidebar-primary text-sidebar-primary-foreground flex aspect-square size-8 shrink-0 items-center justify-center rounded-lg'>
              <Icons.galleryVerticalEnd className='size-4' />
            </div>
            <div
              className={`grid flex-1 text-left text-sm leading-tight transition-all duration-200 ease-in-out ${
                state === 'collapsed'
                  ? 'invisible max-w-0 overflow-hidden opacity-0'
                  : 'visible max-w-full opacity-100'
              }`}
            >
              <span className='truncate font-medium'>{t('common.loading')}</span>
            </div>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    );
  }

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu
          open={menuOpen}
          onOpenChange={(open) => {
            setMenuOpen(open);
            if (!open) {
              setSuppressTriggerFocusRing(true);
            }
          }}
        >
          <DropdownMenuTrigger
            render={
              <SidebarMenuButton
                size='lg'
                className={`cursor-pointer data-popup-open:bg-sidebar-accent data-popup-open:text-sidebar-accent-foreground ${suppressTriggerFocusRing ? 'focus-visible:ring-0 focus-visible:outline-none' : ''}`}
              />
            }
          >
            <div className='bg-sidebar-primary text-sidebar-primary-foreground flex aspect-square size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg'>
              <Icons.buildingCommunity className='size-4' />
            </div>
            <div
              className={`grid flex-1 text-left text-sm leading-tight transition-all duration-200 ease-in-out ${
                state === 'collapsed'
                  ? 'invisible max-w-0 overflow-hidden opacity-0'
                  : 'visible max-w-full opacity-100'
              }`}
            >
              <span className='truncate font-medium'>
                {activeOrganization?.name || t('switcher.noWorkspace')}
              </span>
              <span className='text-muted-foreground truncate text-xs'>
                {t('switcher.workspace')}
              </span>
            </div>
            <Icons.chevronsUpDown
              className={`ml-auto transition-all duration-200 ease-in-out ${
                state === 'collapsed'
                  ? 'invisible max-w-0 opacity-0'
                  : 'visible max-w-full opacity-100'
              }`}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className='w-(--anchor-width) min-w-56 rounded-lg'
            align='start'
            side='bottom'
            sideOffset={4}
          >
            {hasManyWorkspaces && (
              <div className='relative px-1 pb-1'>
                <Icons.search className='text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2' />
                <Input
                  ref={workspaceSearchRef}
                  value={workspaceSearch}
                  onChange={(event) => setWorkspaceSearch(event.target.value)}
                  onKeyDown={handleWorkspaceSearchKeyDown}
                  onFocus={() => {
                    setWorkspaceSearchFocused(true);
                    setHighlightedWorkspaceId(null);
                  }}
                  onBlur={() => setWorkspaceSearchFocused(false)}
                  placeholder={t('switcher.searchWorkspaces')}
                  aria-label={t('switcher.searchWorkspaces')}
                  className='h-8 pl-8 text-xs'
                />
              </div>
            )}
            <div className={hasManyWorkspaces ? 'max-h-[13rem] overflow-y-auto' : undefined}>
              {visibleWorkspaces.length === 0 ? (
                <DropdownMenuItem disabled className='gap-2 p-2'>
                  <span className='text-muted-foreground'>
                    {workspaceSearch
                      ? t('switcher.noMatchingWorkspaces')
                      : t('switcher.noActiveWorkspaces')}
                  </span>
                </DropdownMenuItem>
              ) : (
                visibleWorkspaces.map((org) => {
                  const isActive = org.id === activeOrganization?.id;
                  const isHighlighted =
                    hasManyWorkspaces &&
                    workspaceSearchFocused &&
                    org.id === highlightedWorkspaceId;
                  return (
                    <DropdownMenuItem
                      key={org.id}
                      onClick={() => handleWorkspaceSelect(org.id)}
                      className={`gap-2 p-2 ${isHighlighted ? 'bg-accent text-accent-foreground' : ''}`}
                      aria-selected={isHighlighted}
                    >
                      <div className='flex size-6 items-center justify-center overflow-hidden rounded-md border'>
                        <OrgAvatar orgId={org.id} name={org.name} className='size-full' />
                      </div>
                      <span className='flex-1 truncate'>{org.name}</span>
                      {isActive && <Icons.check className='size-4' />}
                    </DropdownMenuItem>
                  );
                })
              )}
            </div>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className='gap-2 p-2'
              onClick={() => router.push('/organizations/new')}
            >
              <div className='flex size-6 items-center justify-center rounded-md border bg-transparent'>
                <Icons.add className='size-4' />
              </div>
              <div className='text-muted-foreground font-medium'>
                {t('switcher.createWorkspace')}
              </div>
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => router.push('/organizations')}
              className='text-accent-foreground gap-1.5 px-2 py-1.5 text-xs'
            >
              <span>{t('switcher.manageWorkspaces')}</span>
              <Icons.externalLink className='size-3' />
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
