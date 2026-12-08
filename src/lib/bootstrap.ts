'use client';

import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { queryOptions } from '@tanstack/react-query';
import { gatewayFetch } from '@/lib/gateway-client';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { normalizeOrgSummaries, orgListQueryKey } from '@/lib/auth/use-org-list';
import { capabilitiesQueryKey, type Capabilities } from '@/lib/capabilities';
import {
  agentModelsQueryOptions,
  agentStatusQueryOptions,
  agentThreadsQueryOptions
} from '@/features/ai-agent/utils/queries';
import type { AgentModel, AgentStatus, AgentThreadRecord } from '@/features/ai-agent/utils/api';
import type { DataConnection } from '@/components/data-sources/types';

/**
 * Landing bootstrap client (F2 + workspace flattening).
 *
 * `GET /api/bootstrap` fans out server-side over orgs / capabilities /
 * agent status-models-threads / connections and returns every slice in ONE
 * round trip. All slices are org-scoped.
 *
 * Cache seeding happens INSIDE the queryFn (via the component-owned
 * QueryClient), synchronously before any subscriber re-renders with the
 * bootstrap data. That ordering is load-bearing: the existing hooks
 * (useOrgList / agent ensureQueryData / connections) keep working
 * untouched — they read the seeded canonical keys and never fire their
 * own network request. Seeding in a useEffect instead would be one render
 * too late (hooks would fire duplicates first).
 *
 * Failure model: a failed bootstrap (or failed individual slice) is a
 * cache miss, not an error state — the pre-existing individual hooks fetch
 * exactly as they did before bootstrap existed. Hence `retry: 1` (fail
 * fast into the fallback) and no error UI here.
 */

export interface BootstrapSlice {
  ok: boolean;
  data?: unknown;
  error?: string;
}

export interface BootstrapData {
  slices: Record<string, BootstrapSlice>;
  resolvedOrgId: string | null;
}

async function fetchBootstrap(): Promise<BootstrapData> {
  const response = await gatewayFetch('/api/bootstrap');
  if (!response.ok) throw new Error('Unable to load bootstrap data.');
  const body = (await response.json()) as { success: boolean; data: BootstrapData };
  if (!body.success) throw new Error('Unable to load bootstrap data.');
  return body.data;
}

function sliceData(data: BootstrapData, key: string): unknown {
  const slice = data.slices[key];
  return slice?.ok ? slice.data : undefined;
}

/**
 * Write every usable slice into its canonical React Query entry so the
 * feature hooks below hit cache. `orgId`/`workspaceId` select the same keys
 * those hooks compute themselves (via the queryOptions factories wherever
 * possible, so key shapes can't drift).
 */
export function seedBootstrapCaches(
  queryClient: QueryClient,
  data: BootstrapData,
  opts: { orgId: string | null; workspaceId: string | null }
): void {
  const { orgId, workspaceId } = opts;

  const orgsPayload = sliceData(data, 'organizations') as
    | { organizations?: { id: string; name?: string; role: string }[] }
    | undefined;
  if (orgsPayload) {
    queryClient.setQueryData(orgListQueryKey, normalizeOrgSummaries(orgsPayload.organizations));
  }

  // Capabilities are org-independent now (gateway ignores projectId);
  // seed the single global key the shell chrome reads.
  const capabilities = sliceData(data, 'capabilities') as Capabilities | undefined;
  if (capabilities) {
    queryClient.setQueryData(capabilitiesQueryKey(), capabilities);
  }

  if (workspaceId) {
    const status = sliceData(data, 'agentStatus') as AgentStatus | undefined;
    if (status) queryClient.setQueryData(agentStatusQueryOptions(workspaceId).queryKey, status);
    const models = sliceData(data, 'agentModels') as AgentModel[] | undefined;
    if (models) queryClient.setQueryData(agentModelsQueryOptions(workspaceId).queryKey, models);
    const threads = sliceData(data, 'agentThreads') as AgentThreadRecord[] | undefined;
    if (threads) queryClient.setQueryData(agentThreadsQueryOptions(workspaceId).queryKey, threads);
    const connections = sliceData(data, 'connections') as DataConnection[] | undefined;
    if (connections) queryClient.setQueryData(['data-connections', workspaceId], connections);
  }
  void orgId;
}

export function bootstrapQueryOptions() {
  return queryOptions({
    queryKey: ['bootstrap', 'org'] as const,
    queryFn: (): Promise<BootstrapData> => fetchBootstrap(),
    staleTime: 30_000,
    // Fail fast into the individual-query fallback (those have their own
    // retries); a long bootstrap retry chain would just delay the page.
    retry: 1
  });
}

/**
 * Fetch + synchronously seed. Mount once in the shell (covers every
 * page's org/capability reads); the landing redirect waits for it before
 * resolving the workspace.
 */
export function useBootstrap() {
  const queryClient = useQueryClient();
  return useQuery({
    ...bootstrapQueryOptions(),
    queryFn: () => prefetchBootstrap(queryClient)
  });
}

/** Imperative twin of useBootstrap for fire-and-forget warming. */
export async function prefetchBootstrap(queryClient: QueryClient): Promise<BootstrapData> {
  const key = bootstrapQueryOptions().queryKey;
  const cached = queryClient.getQueryData<BootstrapData>(key);
  if (cached) return cached;
  const data = await fetchBootstrap();
  const storeOrgId = useActiveOrgStore.getState().activeOrgId;
  const orgsPayload = data.slices['organizations']?.ok
    ? (data.slices['organizations'].data as { organizations?: { id: string }[] })
    : undefined;
  const firstOrgId = orgsPayload?.organizations?.[0]?.id ?? null;
  seedBootstrapCaches(queryClient, data, {
    orgId: storeOrgId ?? data.resolvedOrgId ?? firstOrgId,
    workspaceId: storeOrgId ?? data.resolvedOrgId ?? firstOrgId
  });
  queryClient.setQueryData(key, data);
  return data;
}
