import { useQuery } from '@tanstack/react-query';
import { getOrgMfaEnforcementStatus } from '@/features/organizations/org-admin-service';

/**
 * Shared by every route guard that needs the MFA enforcement check
 * (WorkspaceProvider and the bare top-level
 * `/models*` aliases in static-console-shell.tsx) -- extracted after the
 * second copy of this exact query started getting written, per usual
 * "two is fine, three means extract it" judgment call.
 *
 * `orgId` can be `null`/`undefined` while the caller doesn't know it yet
 * (e.g. WorkspaceProvider before the workspace record has loaded) -- the
 * query simply doesn't run until it's known (`enabled`).
 *
 * Fails OPEN while loading/erroring, matching every other MFA check in
 * this app (mfa-enforcement.ts's getOrgForceMfaCached on the gateway
 * side has the same fail-open reasoning: a Zitadel hiccup should
 * degrade to "not enforced right now," not "everyone locked out").
 */
export function useOrgMfaGate(orgId: string | null | undefined): { blocked: boolean } {
  const query = useQuery({
    queryKey: ['org-mfa-enforcement', orgId],
    queryFn: () => getOrgMfaEnforcementStatus(orgId as string),
    enabled: Boolean(orgId)
  });

  return { blocked: Boolean(query.data?.required && !query.data.satisfied) };
}
