'use client';

import { useEffect } from 'react';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { gatewayFetch } from '@/lib/gateway-client';
import { useActiveOrgStore } from './use-active-org';

/**
 * Backed by `GET /api/orgs/mine` (chainlake-gateway), which itself is just
 * surfacing the org grants already resolved during Zitadel token
 * verification — see the gateway's src/api/orgs.ts for the source of
 * truth on this shape.
 */
export interface OrgSummary {
  id: string;
  name: string;
  role: string;
  // From GET /api/orgs/mine (gateway overlays our own table's timestamps).
  // Null when the org has no local row yet (or the gateway predates the
  // fields) — cards hide the time label and sort treats it as oldest.
  createdAt: string | null;
  updatedAt: string | null;
}

interface OrgsMineResponse {
  data: {
    organizations?: {
      id: string;
      name?: string;
      role: string;
      createdAt?: string | null;
      updatedAt?: string | null;
    }[];
  };
}

export const orgListQueryKey = ['auth', 'orgs', 'mine'] as const;

/**
 * Standalone fetcher, factored out of orgListQueryOptions()'s queryFn so
 * it can be called directly (bypassing the TanStack Query cache/
 * QueryFunctionContext entirely) by organization-new-page.tsx's
 * post-creation polling loop -- see that file's header comment for why a
 * single cached refetch isn't good enough there.
 */
export async function fetchOrgList(): Promise<OrgSummary[]> {
  const response = await gatewayFetch('/api/orgs/mine');
  if (!response.ok) throw new Error('Unable to load your organizations.');
  const body = (await response.json()) as OrgsMineResponse;
  return normalizeOrgSummaries(body.data.organizations);
}

/**
 * Shared normalizer for the `/api/orgs/mine` payload shape, reused by the
 * bootstrap cache seeder (src/lib/bootstrap.ts) so seeded entries match
 * this hook's cache exactly.
 */
export function normalizeOrgSummaries(
  organizations: OrgsMineResponse['data']['organizations']
): OrgSummary[] {
  return (organizations ?? []).map((org) => ({
    id: org.id,
    // Zitadel org descriptors always have a name; grants theoretically
    // could omit it depending on which Auth API fields came back —
    // falling back to the id keeps the switcher from rendering a blank
    // row rather than assuming the field is always present.
    name: org.name ?? org.id,
    role: org.role,
    createdAt: org.createdAt ?? null,
    updatedAt: org.updatedAt ?? null
  }));
}

export function orgListQueryOptions() {
  return queryOptions({
    queryKey: orgListQueryKey,
    queryFn: fetchOrgList,
    // Org membership changes rarely relative to a session's lifetime —
    // matches capabilities.ts's staleTime for the same class of data.
    staleTime: 60_000
  });
}

export function useOrgList(): { isLoaded: boolean; organizations: OrgSummary[] } {
  const { data, isLoading } = useQuery(orgListQueryOptions());
  const organizations = data ?? [];
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  const setActiveOrgId = useActiveOrgStore((state) => state.setActiveOrgId);

  // Auto-select an active org once the list loads if nothing valid is
  // selected yet — either a brand-new session (activeOrgId still null,
  // nothing in localStorage) or a stale one (the persisted id no longer
  // appears in this user's grants, e.g. they were removed from that org).
  // Picks organizations[0]
  // deterministically (API doesn't return a "primary" flag) — fine for
  // the common single-org case, and better than leaving every org-scoped
  // permission check permanently false for a multi-org user until they
  // happen to open the switcher.
  useEffect(() => {
    if (isLoading || organizations.length === 0) return;
    const stillValid = organizations.some((org) => org.id === activeOrgId);
    if (!stillValid) setActiveOrgId(organizations[0].id);
  }, [isLoading, organizations, activeOrgId, setActiveOrgId]);

  return { isLoaded: !isLoading, organizations };
}
