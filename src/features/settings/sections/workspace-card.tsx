'use client';

/**
 * @deprecated Replaced by `OrganizationDetailsCard`. The previous
 * `WorkspaceCard` was an all-orgs list (Switch/Leave + "New workspace")
 * for the Organization Settings page. That listing now lives at
 * `/organizations` (the "All workspaces" entry in the account popup's
 * workspace section — see `src/components/layout/user-account-menu.tsx`),
 * and the Organization Settings page itself now renders the single-org
 * details form via `OrganizationDetailsCard`. This shim is kept only so
 * any stale import paths still resolve; new callers should import the
 * new component directly.
 */
export { OrganizationDetailsCard as WorkspaceCard } from './organization-details-card';
