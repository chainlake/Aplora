'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Icons } from '@/components/icons';
import { useRouter } from '@/spa/router';
import { useAuthUser } from '@/lib/auth/use-auth-user';
import { completeGoogleLink } from '@/features/settings/self-service';

/**
 * Landing page for the redirect back from Google (via Zitadel's own
 * hosted /idps/callback, which this app never sees directly) after the
 * user completes Google's consent screen -- see
 * connected-accounts-card.tsx's own header comment for where this fits
 * in the overall flow, and chainlake-gateway's src/api/connected-accounts.ts
 * for the API calls this page triggers.
 *
 * Reads Zitadel's own redirect query params directly:
 *   - status: our own param (success/error), set in the successUrl/
 *     failureUrl chainlake-gateway gave Zitadel when starting the intent.
 *   - id, token: the intent id/token Zitadel appends on success.
 *   - userId: present ONLY if this Google identity is ALREADY linked to
 *     an EXISTING Zitadel user. THIS IS THE SAFETY CHECK -- if present
 *     and it does NOT match the currently signed-in user's own id, this
 *     Google account belongs to someone else and must NOT be silently
 *     linked to this session. Refusing here, client-side, before ever
 *     calling the gateway, is deliberate: the gateway's own
 *     handleCompleteGoogleLink always links to ctx.sub regardless of
 *     what this page sends it, so this check exists purely to give the
 *     user an honest, specific error instead of a confusing generic
 *     failure (or, worse, silently succeeding at linking a *different*
 *     already-existing link than the one this page's UI implied it was
 *     connecting).
 *
 * Uses sessionStorage to hand a one-shot result back to
 * ConnectedAccountsCard rather than passing state through the router,
 * since this page's own job ends the moment it redirects back to
 * /account/me -- it doesn't stay mounted to show its own toast.
 */
export default function ConnectedAccountsCallbackPage(): React.ReactElement {
  const { t } = useTranslation();
  const router = useRouter();
  const { user, isLoaded } = useAuthUser();
  const handled = React.useRef(false);

  React.useEffect(() => {
    if (handled.current) return;
    if (!isLoaded) return;
    handled.current = true;

    const params = new URLSearchParams(window.location.search);
    const status = params.get('status');
    const intentId = params.get('id');
    const token = params.get('token');
    const existingUserId = params.get('userId');

    async function run() {
      if (status !== 'success' || !intentId || !token) {
        sessionStorage.setItem('chainlake:connectedAccountResult', 'error');
        router.replace('/account/me');
        return;
      }

      if (existingUserId && existingUserId !== user?.id) {
        sessionStorage.setItem('chainlake:connectedAccountResult', 'already-linked-elsewhere');
        router.replace('/account/me');
        return;
      }

      try {
        await completeGoogleLink(intentId, token);
        sessionStorage.setItem('chainlake:connectedAccountResult', 'linked');
      } catch (error) {
        console.error('Failed to complete Google account link.', error);
        sessionStorage.setItem('chainlake:connectedAccountResult', 'error');
      } finally {
        router.replace('/account/me');
      }
    }

    void run();
  }, [isLoaded, router, user?.id]);

  return (
    <div className='flex min-h-[50vh] flex-col items-center justify-center gap-3'>
      <Icons.spinner className='text-muted-foreground size-6 animate-spin' />
      <p className='text-muted-foreground text-body'>{t('connectedAccounts.connectingGoogle')}</p>
    </div>
  );
}
