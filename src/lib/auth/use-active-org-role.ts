'use client';

import { useActiveOrgStore } from './use-active-org';
import { useOrgList } from './use-org-list';

/**
 * True when the active org grants the caller `org:admin`. This is the only
 * org-scoped role that grants org-administration powers (renaming the org,
 * inviting/removing members, deleting the org) -- `org:member` cannot do
 * any of those. Matches the gateway's `requireOrgAdmin` gate
 * (chainlake-gateway/src/api/org-admin.ts); that gate is the source of
 * truth, this hook is just a client-side hint for which UI to render.
 */
export function useIsActiveOrgAdmin(): boolean {
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  const { organizations } = useOrgList();
  const activeOrg = organizations.find((org) => org.id === activeOrgId);
  return activeOrg?.role === 'org:admin';
}
