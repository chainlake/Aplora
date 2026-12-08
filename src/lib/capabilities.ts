'use client';

import { queryOptions } from '@tanstack/react-query';
import { gatewayFetch } from '@/lib/gateway-client';

export interface Capabilities {
  organizationAdmin: boolean;
  platformAdmin: boolean;
}

/**
 * Query key factory. The gateway's `/api/auth/capabilities` endpoint is
 * org-scoped now (workspace flattening) — no projectId anywhere in the
 * key or the request.
 */
export const capabilitiesQueryKey = () => ['auth', 'capabilities'] as const;

export function capabilitiesQueryOptions() {
  return queryOptions({
    queryKey: capabilitiesQueryKey(),
    queryFn: async (): Promise<Capabilities> => {
      const response = await gatewayFetch('/api/auth/capabilities');
      if (!response.ok) throw new Error('Unable to load account capabilities.');
      const body = (await response.json()) as { data: Record<string, unknown> };
      const organizationAdmin = (body.data.organizationAdmin as boolean) ?? false;
      return {
        organizationAdmin,
        platformAdmin: (body.data.platformAdmin as boolean) ?? false
      };
    },
    staleTime: 60_000
  });
}
