import { NavGroup } from '@/types';
import type { WorkspaceRouteResolver } from '@/features/workspaces/hooks/use-workspace-routes';
import { Icons } from '@/components/icons';
import { i18n } from '@/lib/i18n';

/**
 * Navigation configuration with RBAC support
 *
 * This configuration is used for both the sidebar navigation and Cmd+K bar.
 * Items are organized into groups, each rendered with a SidebarGroupLabel.
 *
 * RBAC Access Control:
 * Each navigation item can have an `access` property that controls visibility
 * based on permissions, plans, features, roles, and organization context.
 *
 * Examples:
 *
 * 1. Require organization:
 *    access: { requireOrg: true }
 *
 * 2. Require specific permission:
 *    access: { requireOrg: true, permission: 'org:teams:manage' }
 *
 * 3. Require specific plan:
 *    access: { plan: 'pro' }
 *
 * 4. Require specific feature:
 *    access: { feature: 'premium_access' }
 *
 * 5. Require specific role:
 *    access: { role: 'admin' }
 *
 * 6. Multiple conditions (all must be true):
 *    access: { requireOrg: true, permission: 'org:teams:manage', plan: 'pro' }
 *
 * Note: The `visible` function is deprecated but still supported for backward compatibility.
 * Use the `access` property for new items.
 */
export function getNavGroups(): NavGroup[] {
  const t = i18n.t.bind(i18n);
  return [
    {
      label: t('nav.overview'),
      items: [
        {
          title: t('nav.aiAgent'),
          icon: 'sparkles',
          url: (r: WorkspaceRouteResolver | null) => r?.agent ?? '/agent',
          shortcut: ['a', 'i'],
          isActive: false,
          items: []
        },
        {
          title: t('nav.dataSources'),
          icon: 'stack2',
          url: (r: WorkspaceRouteResolver | null) => r?.dataSources ?? '/data-sources',
          shortcut: ['d', 's'],
          isActive: false,
          items: []
        },
        {
          title: t('nav.dataPrep'),
          icon: 'table',
          url: (r: WorkspaceRouteResolver | null) => r?.dataPrep ?? '/data-prep',
          shortcut: ['d', 'p'],
          isActive: false,
          items: [
            {
              title: t('nav.knowledge'),
              icon: 'report',
              url: (r: WorkspaceRouteResolver | null) => r?.knowledge ?? '/knowledge'
            }
          ]
        },
        {
          title: t('nav.notebooks'),
          icon: 'notebook',
          url: (r: WorkspaceRouteResolver | null) => r?.notebooks ?? '/notebooks',
          isActive: false,
          items: []
        },
        {
          title: t('nav.catalog'),
          icon: 'database',
          url: (r: WorkspaceRouteResolver | null) => r?.catalog ?? '/catalog',
          items: []
        },
        {
          title: t('nav.semanticModels'),
          icon: 'box',
          url: (r: WorkspaceRouteResolver | null) => r?.models ?? '/models',
          isActive: false,
          items: []
        },
        {
          title: t('nav.dashboards'),
          url: (r: WorkspaceRouteResolver | null) => r?.dashboards ?? '/dashboards',
          icon: 'dashboard',
          isActive: false,
          items: [
            {
              title: t('nav.allDashboards'),
              icon: 'dashboard',
              url: (r: WorkspaceRouteResolver | null) => r?.dashboards ?? '/dashboards',
              shortcut: ['d', 'd']
            }
          ]
        }
      ]
    }
  ];
}

/**
 * Short, icon-only primary workspace destinations rendered in the sidebar's
 * top row and in the header breadcrumb area on core project pages.
 */
export type PrimaryNavItem = {
  id:
    | 'home'
    | 'agent'
    | 'dataSources'
    | 'catalog'
    | 'dashboards'
    | 'knowledge'
    | 'data-prep'
    | 'notebooks'
    | 'models';
  title: string;
  icon: keyof typeof Icons;
  url: string | ((resolver: WorkspaceRouteResolver | null) => string);
  /** Renders a horizontal divider immediately above this item, inset from
   *  the panel edges. Used to mark "Project Settings" as a separate
   *  destination from the page-switcher items above it, Supabase-style. */
  dividerBefore?: boolean;
};

export function getPrimaryNavItems(): PrimaryNavItem[] {
  const t = i18n.t.bind(i18n);
  return [
    {
      id: 'agent',
      title: t('nav.aiAgent'),
      icon: 'sparkles',
      url: (r) => r?.agent ?? '/agent',
    },
    {
      id: 'dataSources',
      title: t('nav.dataSources'),
      // `stack2` is the connector glyph used for lakehouse/NoSQL sources
      // inside the Data Sources dialog — same feature family, no new icon.
      icon: 'stack2',
      url: (r) => r?.dataSources ?? '/data-sources',
    },
    {
      id: 'data-prep',
      title: t('nav.dataPrep'),
      icon: 'table',
      url: (r) => r?.dataPrep ?? '/data-prep',
    },
    {
      id: 'notebooks',
      title: t('nav.notebooks'),
      icon: 'notebook',
      url: (r) => r?.notebooks ?? '/notebooks',
    },
    {
      id: 'knowledge',
      title: t('nav.knowledge'),
      icon: 'report',
      url: (r) => r?.knowledge ?? '/knowledge',
    },
    {
      id: 'catalog',
      title: t('nav.catalog'),
      icon: 'database',
      url: (r) => r?.catalog ?? '/catalog',
    },
    {
      id: 'models',
      title: t('nav.semanticModels'),
      icon: 'box',
      url: (r) => r?.models ?? '/models',
    },
    {
      id: 'dashboards',
      title: t('nav.dashboards'),
      icon: 'dashboard',
      url: (r) => r?.dashboards ?? '/dashboards',
    }
  ];
}

export type ResolvedPrimaryNavItem = {
  id: PrimaryNavItem['id'];
  title: string;
  icon: PrimaryNavItem['icon'];
  url: string;
  dividerBefore?: boolean;
};

export function resolvePrimaryNavItems(
  routes: WorkspaceRouteResolver | null,
  items?: PrimaryNavItem[]
): ResolvedPrimaryNavItem[] {
  const resolvedItems = items ?? getPrimaryNavItems();
  return resolvedItems.map((item) => ({
    id: item.id,
    title: item.title,
    icon: item.icon,
    url: typeof item.url === 'function' ? item.url(routes) : item.url,
    dividerBefore: item.dividerBefore
  }));
}

/**
 * Return the active primary-nav id for a given pathname, or null if none of
 * the primary workspace pages match. Also resolves Org Home's own routes
 * (`orgHomeNavItems`) to their ids — same function, since the Primary Rail
 * calls this regardless of which item list it's currently rendering.
 */
export function getPrimaryNavActiveId(pathname: string): PrimaryNavItem['id'] | null {
  if (pathname.endsWith('/agent')) return 'agent';
  if (pathname.match(/\/data-sources(?:\/|$)/)) return 'dataSources';
  // Notebooks are a standalone workspace now (MotherDuck-style list +
  // cell detail); Data Prep keeps the pipeline-management view over the
  // same documents.
  if (pathname.match(/\/notebooks(?:\/|$)/)) return 'notebooks';
  if (pathname.match(/\/catalog(?:\/|$)/)) return 'catalog';
  if (pathname.match(/\/dashboards(?:\/|$)/)) return 'dashboards';
  if (pathname.match(/\/knowledge(?:\/|$)/)) return 'knowledge';
  if (pathname.match(/\/data-prep(?:\/|$)/)) return 'data-prep';
  if (pathname.match(/\/models(?:\/|$)/)) return 'models';
  // `/w/:id/overview` redirects to agent (route-level); while the redirect
  // is in flight there is no active rail item. Settings pages (team,
  // billing, logs, and the rest) render in their own shell and have no rail
  // item.
  return null;
}
