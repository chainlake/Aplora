import { infiniteQueryOptions, queryOptions, type QueryClient } from '@tanstack/react-query';

import {
  getAgentModels,
  getAgentSessionUsage,
  getAgentStatus,
  getAgentThread,
  getAgentToolCalls,
  listAgentThreadPage,
  listAgentThreads
} from './api';

export const agentKeys = {
  all: ['ai-agent'] as const,
  status: (workspaceId?: string) =>
    [...agentKeys.all, 'status', workspaceId ?? '__global__'] as const,
  models: (workspaceId?: string) =>
    [...agentKeys.all, 'models', workspaceId ?? '__global__'] as const,
  threads: (workspaceId: string, connectionId?: string | null) =>
    [...agentKeys.all, 'threads', workspaceId, connectionId ?? null] as const,
  thread: (workspaceId: string, threadId: string) =>
    [...agentKeys.all, 'thread', workspaceId, threadId] as const,
  toolCalls: (workspaceId: string, sessionId: string) =>
    [...agentKeys.all, 'tool-calls', workspaceId, sessionId] as const,
  usage: (workspaceId: string, sessionId: string) =>
    [...agentKeys.all, 'usage', workspaceId, sessionId] as const
};

export const agentStatusQueryOptions = (workspaceId?: string) =>
  queryOptions({
    queryKey: agentKeys.status(workspaceId),
    queryFn: () => getAgentStatus(),
    staleTime: 60 * 1000
  });

export const agentModelsQueryOptions = (workspaceId?: string) =>
  queryOptions({
    queryKey: agentKeys.models(workspaceId),
    queryFn: () => getAgentModels(),
    staleTime: 5 * 60 * 1000
  });

/**
 * Invalidate every cached agent model list (global + all workspace scopes).
 * `invalidateQueries` matches by key PREFIX — invalidating
 * `agentKeys.models()` (== `[..., '__global__']`) does NOT match the
 * workspace-scoped `agentKeys.models(workspaceId)` keys the Agent page actually
 * subscribes to, so settings mutations must go through here, not that.
 */
export function invalidateAgentModels(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: [...agentKeys.all, 'models'] });
}

export const agentThreadsQueryOptions = (workspaceId: string, connectionId?: string | null) =>
  queryOptions({
    queryKey: agentKeys.threads(workspaceId, connectionId),
    queryFn: () => listAgentThreads(connectionId),
    staleTime: 30 * 1000
  });

/** First paint renders one page; "Load more" appends cursor pages on demand. */
export const THREAD_SIDEBAR_PAGE_SIZE = 30;

export const agentThreadPageKey = (workspaceId: string, query: string) =>
  [...agentKeys.threads(workspaceId, null), 'page', query] as const;

/**
 * Rendered sidebar pages (keyset cursor). Keyed under the base threads key
 * so the existing `invalidateQueries({ queryKey: agentKeys.threads(...) })`
 * calls after rename/pin/delete/new-thread also refresh these pages.
 * `query` is the debounced server-side title filter.
 */
export const agentThreadPageQueryOptions = (workspaceId: string, query: string) =>
  infiniteQueryOptions({
    queryKey: agentThreadPageKey(workspaceId, query),
    queryFn: ({ pageParam }: { pageParam: string | null }) =>
      listAgentThreadPage({
        limit: THREAD_SIDEBAR_PAGE_SIZE,
        cursor: pageParam ?? undefined,
        q: query || undefined
      }),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    initialPageParam: null as string | null,
    staleTime: 30 * 1000
  });

export const agentThreadQueryOptions = (workspaceId: string, threadId: string) =>
  queryOptions({
    queryKey: agentKeys.thread(workspaceId, threadId),
    queryFn: () => getAgentThread(threadId),
    staleTime: 30 * 1000
  });

export const agentToolCallsQueryOptions = (workspaceId: string, sessionId: string) =>
  queryOptions({
    queryKey: agentKeys.toolCalls(workspaceId, sessionId),
    queryFn: () => getAgentToolCalls(sessionId),
    staleTime: 10 * 1000
  });

export const agentSessionUsageQueryOptions = (workspaceId: string, sessionId: string) =>
  queryOptions({
    queryKey: agentKeys.usage(workspaceId, sessionId),
    queryFn: () => getAgentSessionUsage(sessionId),
    staleTime: 10 * 1000
  });

export function prefetchAgentShell(queryClient: QueryClient, workspaceId: string) {
  void queryClient.prefetchQuery(agentStatusQueryOptions(workspaceId));
  void queryClient.prefetchQuery(agentModelsQueryOptions(workspaceId));
  void queryClient.prefetchQuery(agentThreadsQueryOptions(workspaceId));
}
