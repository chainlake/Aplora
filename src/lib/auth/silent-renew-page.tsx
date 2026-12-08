import { useEffect } from 'react';
import { getUserManager } from './user-manager';

/**
 * Mounted at `/auth/silent-renew`, loaded inside a hidden iframe by
 * `oidc-client-ts`'s automatic silent renew — never seen by the user.
 * Renders nothing; `signinSilentCallback()` posts the result back to the
 * parent window, which `AuthProvider`'s `userLoaded`/`silentRenewError`
 * listeners pick up.
 */
export function SilentRenewPage() {
  useEffect(() => {
    getUserManager()
      .signinSilentCallback()
      .catch(() => {
        // Failure surfaces to the parent window via the `silentRenewError`
        // event, which AuthProvider already listens for — nothing to do here.
      });
  }, []);

  return null;
}
