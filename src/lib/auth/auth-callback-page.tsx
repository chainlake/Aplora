import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { prefetchPostLoginChunks } from '@/lib/route-prefetch';
import { syncLanguageFromSharedCookie } from '@/lib/i18n';
import { getUserManager } from './user-manager';
import { RETURN_PATH_STORAGE_KEY } from './auth-context';
import { userFacingError } from '@/lib/user-error';

/**
 * Mounted at `/auth/callback` (registered on both the dev and prod Zitadel
 * Applications as the redirect URI). Exchanges the authorization code for
 * tokens, then returns the user to wherever they were before `signIn()`
 * was called (stored in sessionStorage, falling back to `/`).
 *
 * Kept as a standalone route component (not folded into the shell router)
 * so it has no dependency on app-shell state that may not be mounted yet
 * during the redirect round-trip.
 */
export function AuthCallbackPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    // G2: the code->token exchange below takes ~1 round trip during which
    // this page shows a spinner — download the post-login chunks in
    // parallel (fired immediately, not on idle: nothing else competes).
    prefetchPostLoginChunks();

    getUserManager()
      .signinCallback()
      .then(async () => {
        if (cancelled) return;
        // Adopt a language picked on the login page (published via the
        // shared cookie) before first paint, so the app opens in the same
        // language the user just used to sign in. No-op when unchanged.
        try {
          await syncLanguageFromSharedCookie();
        } catch {
          /* keep the app's current language */
        }
        if (cancelled) return;
        let returnPath = '/';
        try {
          returnPath = window.sessionStorage.getItem(RETURN_PATH_STORAGE_KEY) ?? '/';
          window.sessionStorage.removeItem(RETURN_PATH_STORAGE_KEY);
        } catch {
          /* sessionStorage unavailable — fall back to "/" */
        }
        navigate(returnPath, { replace: true });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(userFacingError(err));
      });

    return () => {
      cancelled = true;
    };
  }, [navigate]);

  if (error) {
    return (
      <div className='flex h-screen w-screen flex-col items-center justify-center gap-3 text-sm text-muted-foreground'>
        <p>
          {t('common.signInFailed')}: {error}
        </p>
        <button
          type='button'
          className='rounded-md border border-border px-3 py-1.5 text-foreground hover:bg-accent'
          onClick={() => navigate('/', { replace: true })}
        >
          {t('common.backToSemaQuery')}
        </button>
      </div>
    );
  }

  return (
    <div className='flex h-screen w-screen items-center justify-center text-sm text-muted-foreground'>
      Signing in…
    </div>
  );
}
