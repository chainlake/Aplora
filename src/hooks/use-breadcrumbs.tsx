'use client';

import { usePathname } from '@/spa/router';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

export type BreadcrumbItem = {
  title: string;
  link: string;
};

/**
 * Resolve the active console page to a single friendly breadcrumb item.
 *
 * The header is shared across all routes and renders one page-level breadcrumb
 * plus an optional page-specific dropdown. Workspace-scoped routes
 * (`/w/:workspaceId/*`) drop the `w/<id>` prefix so the crumb reads as the page
 * name only (e.g. "Data Explorer"). Sub-resource segments (dashboard ids)
 * are collapsed into their parent page title; the page-specific dropdown
 * handles that deeper context.
 */
function resolvePageCrumb(t: (key: string) => string, pathname: string): BreadcrumbItem | null {
  const workspaceMatch = pathname.match(/^\/w\/([^/]+)(?:\/(.*))?$/);
  if (workspaceMatch) {
    const workspaceId = workspaceMatch[1];
    const rest = workspaceMatch[2] ?? '';
    const base = `/w/${workspaceId}`;
    switch (rest) {
      case '':
      case 'overview':
        return { title: t('breadcrumb.overview'), link: `${base}/overview` };
      case 'agent':
        return { title: t('breadcrumb.aiAgent'), link: `${base}/agent` };
      case 'sql-editor':
        return { title: t('breadcrumb.sqlEditor'), link: `${base}/sql-editor` };
      case 'dashboards':
        return { title: t('breadcrumb.dashboards'), link: `${base}/dashboards` };
      case 'knowledge':
        return { title: t('breadcrumb.knowledge'), link: `${base}/knowledge` };
      default:
        if (rest.startsWith('dashboards/')) {
          return { title: t('breadcrumb.dashboards'), link: `${base}/dashboards` };
        }
        if (rest.startsWith('knowledge/')) {
          return { title: t('breadcrumb.knowledge'), link: `${base}/knowledge` };
        }
        return null;
    }
  }

  // Workspace flattening: all workspace pages live under /w/:workspaceId/*.
  // Old /projects/*, /p/* and /organizations/:orgId/* paths were removed
  // outright (zero users), so there's nothing legacy left to match.
  //
  // 'settings' is no longer a real route (redirected to 'general', see
  // static-console-shell.tsx) -- kept in this switch anyway so a
  // breadcrumb still resolves correctly during the brief render before
  // that redirect completes.
  const workspaceScopedMatch = pathname.match(/^\/w\/([^/]+)\/([^/]*)/);
  if (workspaceScopedMatch) {
    const workspaceId = workspaceScopedMatch[1];
    const section = workspaceScopedMatch[2];
    const base = `/w/${workspaceId}`;
    switch (section) {
      case 'settings':
      case 'general':
        return { title: t('breadcrumb.general'), link: `${base}/general` };
      case 'security':
        return { title: t('breadcrumb.security'), link: `${base}/security` };
      case 'sso':
        return { title: t('breadcrumb.sso'), link: `${base}/sso` };
      case 'team':
        return { title: t('breadcrumb.membersAccess'), link: `${base}/team` };
      case 'integrations':
      case 'apps':
        return { title: t('breadcrumb.oauthApps'), link: `${base}/apps` };
      case 'audit':
        return { title: t('breadcrumb.auditLogs'), link: `${base}/audit` };
      case 'audit-log-drains':
        return { title: t('breadcrumb.auditLogDrains'), link: `${base}/audit-log-drains` };
      case 'documents':
        return { title: t('breadcrumb.legalDocuments'), link: `${base}/documents` };
      case 'usage':
        return { title: t('breadcrumb.usage'), link: `${base}/usage` };
      case 'billing':
        return { title: t('breadcrumb.billingPlans'), link: `${base}/billing` };
      default:
        return { title: t('breadcrumb.organization'), link: base };
    }
  }
  if (pathname.startsWith('/profile')) return { title: t('breadcrumb.profile'), link: '/profile' };
  if (pathname.startsWith('/notifications')) {
    return { title: t('breadcrumb.notifications'), link: '/notifications' };
  }
  if (pathname.startsWith('/settings'))
    return { title: t('breadcrumb.settings'), link: '/settings' };

  return null;
}

export function useBreadcrumbs(): BreadcrumbItem[] {
  const pathname = usePathname();
  const { t } = useTranslation();

  return useMemo(() => {
    const crumb = resolvePageCrumb(t, pathname);
    return crumb ? [crumb] : [];
  }, [pathname, t]);
}
