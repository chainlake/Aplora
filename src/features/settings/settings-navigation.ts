import type { Icons } from '@/components/icons';
import { i18n } from '@/lib/i18n';

// Unified Settings navigation: one page, one level of navigation, two
// sections.
//
//   ORGANIZATION (active workspace, hidden when there is none)
//     - /w/:orgId/general           General
//     - /w/:orgId/team              Team
//     - /w/:orgId/billing           Billing
//     - /w/:orgId/logs              Logs
//     - /w/:orgId/security          Security
//     - /w/:orgId/sso               SSO
//     - /w/:orgId/ai-settings       AI Settings
//     - /w/:orgId/audit             Audit Logs
//     - /w/:orgId/audit-log-drains  Audit Log Drains
//     - /w/:orgId/documents         Legal Documents
//
//   MY ACCOUNT
//     - /account/me                 Preferences
//     - /account/security           Security
//     - /account/audit              Audit Logs
//
// The URLs are unchanged from the two former settings pages, so bookmarks
// and deep links keep working. The shell that renders them is
// features/settings/components/settings-layout.tsx.

const ORG_SECTIONS = [
  'general',
  'team',
  'billing',
  'logs',
  'security',
  'sso',
  'ai-settings',
  'audit',
  'audit-log-drains',
  'documents'
] as const;

export type OrgSettingsSection = (typeof ORG_SECTIONS)[number];

export type SettingsIcon = keyof typeof Icons;

export type SettingsNavigationItem = {
  id: string;
  label: string;
  href: string;
  icon: SettingsIcon;
  /** Short one-line description, rendered as the page sub-header. */
  description: string;
};

export type SettingsNavigationGroup = {
  id: 'organization' | 'account';
  label: string;
  items: SettingsNavigationItem[];
};

export function orgSettingsHref(orgId: string, section: OrgSettingsSection): string {
  return `/w/${orgId}/${section}`;
}

/**
 * Landing page for the "Settings" entry points (avatar menu, command bar,
 * mobile More sheet): the organization's General page when a workspace is
 * active, otherwise the personal Preferences page.
 */
export function settingsHomeHref(orgId: string | null): string {
  return orgId ? orgSettingsHref(orgId, 'general') : '/account/me';
}

/**
 * Single source of truth for the Settings sidebar. Uses i18n.t() directly
 * (not the React hook) so this plain-TS function can be called from layout
 * components; callers memoize on the active language.
 */
export function getSettingsNavigation(orgId: string | null): SettingsNavigationGroup[] {
  const t = i18n.t.bind(i18n);
  const groups: SettingsNavigationGroup[] = [];

  if (orgId) {
    const org = (
      section: OrgSettingsSection,
      icon: SettingsIcon,
      label: string,
      description: string
    ): SettingsNavigationItem => ({
      id: `org-${section}`,
      label,
      href: orgSettingsHref(orgId, section),
      icon,
      description
    });

    groups.push({
      id: 'organization',
      label: t('settingsNav.organizationGroup'),
      items: [
        org('general', 'settings', t('orgSettings.generalLabel'), t('orgSettings.generalDesc')),
        org('team', 'teams', t('nav.team'), t('settingsNav.teamDesc')),
        org('billing', 'billing', t('nav.billing'), t('settingsNav.billingDesc')),
        org('logs', 'terminal', t('nav.logs'), t('settingsNav.logsDesc')),
        org(
          'security',
          'shieldCheck',
          t('orgSettings.securityLabel'),
          t('orgSettings.securityDesc')
        ),
        org('sso', 'login', t('orgSettings.ssoLabel'), t('orgSettings.ssoDesc')),
        org(
          'ai-settings',
          'brain',
          t('orgSettings.connectionsLabel'),
          t('orgSettings.connectionsDesc')
        ),
        org('audit', 'post', t('orgSettings.auditLogsLabel'), t('orgSettings.auditLogsDesc')),
        org(
          'audit-log-drains',
          'inbox',
          t('orgSettings.auditLogDrainsLabel'),
          t('orgSettings.auditLogDrainsDesc')
        ),
        org(
          'documents',
          'page',
          t('orgSettings.legalDocumentsLabel'),
          t('orgSettings.legalDocumentsDesc')
        )
      ]
    });
  }

  groups.push({
    id: 'account',
    label: t('settingsNav.myAccountGroup'),
    items: [
      {
        id: 'account-me',
        label: t('nav.preferences'),
        href: '/account/me',
        icon: 'user',
        description: t('nav.preferencesDesc')
      },
      {
        id: 'account-security',
        label: t('nav.security'),
        href: '/account/security',
        icon: 'shieldCheck',
        description: t('nav.securityDesc')
      },
      {
        id: 'account-audit',
        label: t('nav.auditLogs'),
        href: '/account/audit',
        icon: 'post',
        description: t('nav.auditLogsDesc')
      }
    ]
  });

  return groups;
}

const ORG_SETTINGS_PATH = new RegExp(`^/w/[^/]+/(?:${ORG_SECTIONS.join('|')})(?:/|$)`);

/** Every page rendered inside the Settings shell (both sections). */
export function isSettingsPath(pathname: string): boolean {
  return (
    pathname === '/account' || pathname.startsWith('/account/') || ORG_SETTINGS_PATH.test(pathname)
  );
}

export function normalizeSettingsPath(pathname: string): string {
  return pathname.endsWith('/') && pathname.length > 1 ? pathname.slice(0, -1) : pathname;
}
