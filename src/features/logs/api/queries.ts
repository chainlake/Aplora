'use client';

import { infiniteQueryOptions } from '@tanstack/react-query';
import { gatewayFetch } from '@/lib/gateway-client';

export interface InvocationLogEntry {
  id: string;
  created_at: string;
  provider: string;
  model_id: string;
  model_name: string | null;
  status: string;
  status_code: number | null;
  error_message: string | null;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  cost_usd: number | null;
  user_id: string | null;
  session_id: string;
}

interface InvocationsResponse {
  success: boolean;
  data?: { invocations?: InvocationLogEntry[]; nextCursor?: string | null };
  error?: { message?: string };
}

export interface LogsFilter {
  since: string | null;
  until: string | null;
  model: string | null;
  status: 'ok' | 'error' | null;
}

export const LOGS_PAGE_SIZE = 50;

async function fetchInvocationPage(
  filter: LogsFilter,
  cursor: string | null
): Promise<{ entries: InvocationLogEntry[]; nextCursor: string | null }> {
  const params = new URLSearchParams();
  if (filter.since) params.set('since', filter.since);
  if (filter.until) params.set('until', filter.until);
  if (filter.model) params.set('model', filter.model);
  if (filter.status) params.set('status', filter.status);
  params.set('limit', String(LOGS_PAGE_SIZE));
  if (cursor) params.set('cursor', cursor);
  const response = await gatewayFetch(`/api/agent/invocations?${params.toString()}`);
  if (!response.ok) throw new Error('Unable to load inference logs.');
  const body = (await response.json()) as InvocationsResponse;
  if (!body.success) throw new Error(body.error?.message || 'Unable to load inference logs.');
  return {
    entries: body.data?.invocations ?? [],
    nextCursor: body.data?.nextCursor ?? null
  };
}

export function invocationsQueryOptions(orgId: string | null, filter: LogsFilter) {
  return infiniteQueryOptions({
    queryKey: ['logs', 'invocations', orgId, filter] as const,
    queryFn: ({ pageParam }: { pageParam: string | null }) =>
      fetchInvocationPage(filter, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    staleTime: 30_000
  });
}

/** Compact token count: 2200 -> "2.2k", 826 -> "826". */
export function formatTokens(value: number | null): string {
  if (value === null || value === undefined) return '—';
  if (value >= 1000) {
    const trimmed = (value / 1000).toFixed(1).replace(/\.0$/, '');
    return `${trimmed}k`;
  }
  return String(value);
}

/** Duration: 2090ms -> "2.09 s", 300ms -> "0.30 s". */
export function formatDuration(ms: number | null): string {
  if (ms === null || ms === undefined) return '—';
  return `${(ms / 1000).toFixed(2)} s`;
}

/** "Oct 17, 12:09:19" in the UI locale. */
export function formatLogTime(iso: string, locale: string): string {
  const value = new Date(iso);
  if (Number.isNaN(value.getTime())) return iso;
  return value.toLocaleString(locale, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
}

/** "$0.00024" or em dash when cost is unknown (always, until pricing lands). */
export function formatCost(usd: number | null): string {
  if (usd === null || usd === undefined) return '—';
  return `$${usd.toFixed(5)}`;
}
