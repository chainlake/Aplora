'use client';

import { createContext, useContext, useEffect } from 'react';
import { Navigate, Outlet, useParams } from 'react-router-dom';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { useOrgList } from '@/lib/auth/use-org-list';
import { useOrgMfaGate } from '@/features/organizations/hooks/use-org-mfa-gate';
import { OrganizationMfaWall } from '@/features/organizations/components/organization-mfa-wall';

interface WorkspaceContextValue {
  workspaceId: string | null;
  isLoading: boolean;
}

const WorkspaceContext = createContext<WorkspaceContextValue>({
  workspaceId: null,
  isLoading: false
});

export function useWorkspace() {
  return useContext(WorkspaceContext);
}

/**
 * Workspace-scoped route wrapper for `/w/:orgId/*` (workspace flattening:
 * replaces both `ProjectProvider` for `/p/:projectId` and
 * `OrganizationProvider` for `/organizations/:orgId`).
 *
 * The `:orgId` in the URL (a workspace id) is the source of truth for
 * which workspace these pages are about -- validated against the caller's
 * REAL org grants, never trusted alone. Syncs `useActiveOrgStore` to match
 * so existing store readers keep working.
 *
 * MFA wall rule (regression-tested, see the Batch 2 note): the MFA check
 * runs against the URL's org id, NOT the global `useActiveOrgStore` value.
 * That store can be stale or unset when someone deep-links straight into
 * `/w/:orgId/...` without visiting anything else first in this session --
 * the exact gap that used to let a member bypass the org-level MFA wall by
 * navigating directly to a project page.
 *
 * Renders nothing while the org list is still resolving: without this, the
 * window between "grants not loaded yet" and "MFA check ran" would let the
 * actual page through, because the guards below silently no-op on an
 * unknown membership.
 */
export function WorkspaceProvider() {
  const { orgId } = useParams<{ orgId: string }>();
  const { isLoaded, organizations } = useOrgList();
  const setActiveOrgId = useActiveOrgStore((state) => state.setActiveOrgId);

  const isMember = isLoaded && !!orgId && organizations.some((org) => org.id === orgId);

  useEffect(() => {
    if (isMember && orgId) setActiveOrgId(orgId);
  }, [isMember, orgId, setActiveOrgId]);

  // MFA enforcement against the URL workspace -- deliberately not the
  // global store (see header comment).
  const { blocked } = useOrgMfaGate(isMember ? orgId : undefined);

  if (!orgId) return <Navigate replace to='/' />;
  // Brief blank frame while grants load beats a flash of "you don't have
  // access" on first paint.
  if (!isLoaded) return null;
  if (!isMember) return <Navigate replace to='/organizations' />;

  if (blocked) return <OrganizationMfaWall orgId={orgId} />;

  return (
    <WorkspaceContext.Provider value={{ workspaceId: orgId, isLoading: false }}>
      <Outlet />
    </WorkspaceContext.Provider>
  );
}
