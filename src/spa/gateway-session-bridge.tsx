import { useEffect } from 'react';
import { configureGatewayClient, configureGatewayOrgId } from '@/lib/gateway-client';
import { useAuthContext } from '@/lib/auth/auth-context';
import { getUserManager } from '@/lib/auth/user-manager';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';

/**
 * Wires both halves of the request-authorization design into gatewayFetch:
 *  - the access token (Authorization header) — sourced from oidc-client-ts,
 *    which returns the current cached token and handles renewal itself
 *    (see AuthProvider's automaticSilentRenew), so this getter doesn't need
 *    its own expiry logic.
 *  - the active org id (X-Org-Id header) — sourced from the zustand store,
 *    read fresh on every request via the store's getState() rather than a
 *    closed-over value, so switching org doesn't require re-mounting this
 *    bridge.
 */
export function GatewaySessionBridge({
  children
}: {
  children: React.ReactNode;
}): React.ReactElement {
  const { isSignedIn } = useAuthContext();

  useEffect(() => {
    configureGatewayClient(async () => {
      const user = await getUserManager().getUser();
      return user && !user.expired ? user.access_token : null;
    });
    configureGatewayOrgId(() => useActiveOrgStore.getState().activeOrgId);

    return () => {
      configureGatewayClient(undefined);
      configureGatewayOrgId(undefined);
    };
    // Re-run when sign-in state flips so a fresh sign-in doesn't leave a
    // stale "no getter configured" window — the getters themselves always
    // read live state, this effect just owns registering/unregistering them.
  }, [isSignedIn]);

  return <>{children}</>;
}
