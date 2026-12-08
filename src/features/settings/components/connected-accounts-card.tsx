'use client';

import * as React from 'react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import {
  getConnectedAccounts,
  isStepUpAuthError,
  removeConnectedAccount,
  startGoogleLink,
  type ConnectedAccount
} from '@/features/settings/self-service';
import { userFacingError } from '@/lib/user-error';

/**
 * Connected accounts, Phase 1 -- Google only (GitHub and enterprise SSO
 * deferred, per Mike's own confirmed scope). See chainlake-gateway's
 * src/api/connected-accounts.ts for the full linking flow this drives:
 * clicking "Connect Google" does a full top-level redirect out to
 * Google's own consent screen and back (via Zitadel's own hosted
 * /idps/callback in between, not something this app handles) -- it is
 * NOT an in-page action, unlike most of this settings page's other
 * buttons. The actual completion happens on
 * /account/connected-accounts/callback after the redirect returns.
 *
 * Was a paused placeholder before this; see git history on this file
 * for that version's own reasoning.
 */
const GOOGLE_IDP_ID = 'google';

export function ConnectedAccountsCard() {
  const { t } = useTranslation();
  const [accounts, setAccounts] = React.useState<ConnectedAccount[] | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [connecting, setConnecting] = React.useState(false);
  const [removingKey, setRemovingKey] = React.useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = React.useState<ConnectedAccount | null>(null);

  const refetch = React.useCallback(() => {
    setLoadError(null);
    getConnectedAccounts()
      .then((data) => setAccounts(data.accounts))
      .catch((error) => {
        const message = userFacingError(error);
        console.error('Failed to load connected accounts.', error);
        setAccounts(null);
        setLoadError(message);
      });
  }, []);

  React.useEffect(() => {
    refetch();
  }, [refetch]);

  // Callback page (account-connected-accounts-callback-page.tsx) stores a
  // one-shot flag in sessionStorage rather than us reading location.search
  // here directly -- this card doesn't own the callback route, and by the
  // time it re-mounts after the redirect-back-and-forth, the query params
  // that mattered have already been consumed there.
  React.useEffect(() => {
    const result = sessionStorage.getItem('chainlake:connectedAccountResult');
    if (!result) return;
    sessionStorage.removeItem('chainlake:connectedAccountResult');
    if (result === 'linked') {
      toast.success(t('connectedAccounts.googleLinked'));
      refetch();
    } else if (result === 'already-linked-elsewhere') {
      toast.error(t('connectedAccounts.alreadyLinked'));
    } else if (result === 'error') {
      toast.error(t('connectedAccounts.linkError'));
    }
  }, [refetch, t]);

  async function handleConnectGoogle() {
    setConnecting(true);
    try {
      const { authUrl } = await startGoogleLink();
      // Full top-level navigation, not window.open() -- unlike the
      // Passkey registration link (a separate tab the user finishes and
      // comes back from independently), this needs to complete a real
      // OAuth consent flow and then land back on THIS app via the
      // successUrl/failureUrl already baked into authUrl by the gateway.
      // A popup would work too in principle, but a full redirect is
      // simpler and matches how every other "Sign in with Google" flow
      // behaves, so it won't surprise anyone.
      window.location.assign(authUrl);
    } catch (error) {
      const message = userFacingError(error);
      toast.error(isStepUpAuthError(message) ? t('connectedAccounts.stepUpRetry') : message);
      setConnecting(false);
    }
  }

  async function handleRemove(account: ConnectedAccount) {
    if (!account.idpId || !account.externalUserId) return;
    const key = `${account.idpId}:${account.externalUserId}`;
    setRemovingKey(key);
    try {
      await removeConnectedAccount(account.idpId, account.externalUserId);
      toast.success(t('connectedAccounts.disconnected'));
      setAccounts((current) => current?.filter((entry) => entry !== account) ?? null);
    } catch (error) {
      const message = userFacingError(error);
      toast.error(isStepUpAuthError(message) ? t('connectedAccounts.stepUpRetry') : message);
    } finally {
      setRemovingKey(null);
      setConfirmRemove(null);
    }
  }

  const stepUp = loadError && isStepUpAuthError(loadError);
  const hasGoogle = (accounts ?? []).some((account) => account.idpId === GOOGLE_IDP_ID);

  return (
    <Card className='border-0 bg-transparent shadow-none'>
      <CardHeader className='flex-row items-start justify-between space-y-0 px-0 pt-0'>
        <div>
          <CardTitle>{t('connectedAccounts.title')}</CardTitle>
          <CardDescription className='mt-1'>{t('connectedAccounts.desc')}</CardDescription>
        </div>
        {!hasGoogle && (
          <Button type='button' size='sm' disabled={connecting} onClick={handleConnectGoogle}>
            {connecting ? <Icons.spinner className='mr-1.5 size-3.5 animate-spin' /> : null}
            {connecting ? t('connectedAccounts.redirecting') : t('connectedAccounts.connectGoogle')}
          </Button>
        )}
      </CardHeader>
      <CardContent className='space-y-3 px-0'>
        {stepUp ? (
          <div className='border-border bg-muted/40 flex items-center justify-between rounded-lg border p-4'>
            <div>
              <p className='text-sm font-medium'>{t('connectedAccounts.stepUpTitle')}</p>
              <p className='text-muted-foreground text-body'>{t('connectedAccounts.stepUpDesc')}</p>
            </div>
          </div>
        ) : loadError ? (
          <div className='border-destructive/30 bg-destructive/5 flex items-center justify-between rounded-lg border p-4'>
            <div>
              <p className='text-destructive text-sm font-medium'>
                {t('connectedAccounts.errorTitle')}
              </p>
              <p className='text-muted-foreground text-body'>{loadError}</p>
            </div>
            <Button type='button' variant='outline' size='sm' onClick={refetch}>
              {t('common.retry')}
            </Button>
          </div>
        ) : accounts === null ? (
          <p className='text-muted-foreground text-body'>{t('common.loading')}</p>
        ) : accounts.length === 0 ? (
          <p className='text-muted-foreground text-body'>{t('connectedAccounts.noAccounts')}</p>
        ) : (
          <div className='divide-border border-border divide-y rounded-lg border'>
            {accounts.map((account) => {
              const key = `${account.idpId}:${account.externalUserId}`;
              return (
                <div key={key} className='flex items-center justify-between gap-4 p-4'>
                  <div className='flex min-w-0 items-center gap-3'>
                    <Icons.brandGoogle className='size-5 shrink-0' />
                    <div className='min-w-0'>
                      <p className='truncate text-body font-normal'>Google</p>
                      <p className='text-muted-foreground truncate text-body'>
                        {account.displayName}
                      </p>
                    </div>
                  </div>
                  <Button
                    type='button'
                    variant='outline'
                    size='sm'
                    disabled={removingKey === key}
                    onClick={() => setConfirmRemove(account)}
                  >
                    {removingKey === key
                      ? t('connectedAccounts.disconnecting')
                      : t('connectedAccounts.disconnect')}
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>

      <ConfirmDeleteDialog
        open={confirmRemove !== null}
        onOpenChange={(open) => !open && setConfirmRemove(null)}
        title={t('connectedAccounts.confirmDisconnectTitle')}
        description={t('connectedAccounts.confirmDisconnectDesc')}
        confirmLabel={t('connectedAccounts.disconnect')}
        loadingLabel={t('connectedAccounts.disconnecting')}
        loading={removingKey !== null}
        onConfirm={() => {
          if (confirmRemove) void handleRemove(confirmRemove);
        }}
      />
    </Card>
  );
}
