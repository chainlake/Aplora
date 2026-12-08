'use client';

/**
 * Fully client-side hook for filtering navigation items based on RBAC
 *
 * This hook uses organization membership for client-side navigation
 * visibility. Server routes and APIs must still enforce authorization.
 *
 * Performance:
 * - All checks are synchronous (no server calls)
 * - Instant filtering
 * - No loading states
 * - No UI flashing
 *
 * Note: For actual security (API routes, server actions), always use server-side checks.
 * This is only for UI visibility.
 */

import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { capabilitiesQueryOptions } from '@/lib/capabilities';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { useIsActiveOrgAdmin } from '@/lib/auth/use-active-org-role';
import { useAuthUser } from '@/lib/auth/use-auth-user';
import type { NavItem, NavGroup } from '@/types';

/**
 * Hook to filter navigation items based on RBAC (fully client-side)
 *
 * @param items - Array of navigation items to filter
 * @returns Filtered items
 */
export function useFilteredNavItems(items: NavItem[]) {
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  const isOrgAdmin = useIsActiveOrgAdmin();
  const { user } = useAuthUser();
  const capabilitiesQuery = useQuery(capabilitiesQueryOptions());

  const accessContext = useMemo(
    () => ({
      hasOrg: Boolean(activeOrgId),
      // `permissions`/`role` were
      // never actually consumed by any real nav item — only mentioned in
      // nav-config.ts's doc comments — so this isn't reintroducing anything
      // that previously worked. `access.role` below now checks against
      // `isOrgAdmin` directly rather than a raw role string.
      user
    }),
    [activeOrgId, user, isOrgAdmin]
  );

  const filteredItems = useMemo(() => {
    function canAccess(item: NavItem): boolean {
      const access = item.access;
      if (!access) return true;
      if (access.requireOrg && !accessContext.hasOrg) return false;
      if (access.role === 'admin' && !isOrgAdmin) return false;

      // Subscription plan and feature checks require server-side
      // evaluation. Keep these links visible and enforce those checks at
      // the route boundary.
      return true;
    }

    return items.filter(canAccess).map((item) => ({
      ...item,
      items: item.items?.filter(canAccess)
    }));
  }, [accessContext, isOrgAdmin, items]);

  return filteredItems;
}

/**
 * Hook to filter navigation groups based on RBAC (fully client-side)
 *
 * @param groups - Array of navigation groups to filter
 * @returns Filtered groups (empty groups are removed)
 */
export function useFilteredNavGroups(groups: NavGroup[]) {
  const allItems = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const filteredItems = useFilteredNavItems(allItems);

  return useMemo(() => {
    const filteredSet = new Set(filteredItems.map((item) => item.title));
    return groups
      .map((group) => ({
        ...group,
        items: filteredItems.filter((item) =>
          group.items.some((gi) => gi.title === item.title && filteredSet.has(gi.title))
        )
      }))
      .filter((group) => group.items.length > 0);
  }, [groups, filteredItems]);
}
