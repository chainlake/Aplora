'use client';

import * as React from 'react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { useSignOut } from '@/lib/auth/use-sign-out';
import {
  getMySessions,
  isStepUpAuthError,
  revokeAllMySessions,
  revokeMySession,
  type MySession
} from '@/features/settings/self-service';
import { userFacingError } from '@/lib/user-error';

/**
 * Active sessions. Batch 2c (Phase 2 Part A) -- see chainlake-gateway's
 * src/api/self-service.ts for why this is backed by Zitadel's refresh
 * tokens rather than ListMyUserSessions (the latter has no matching
 * per-item revoke endpoint available to a regular end user).
 *
 * Zitadel does NOT return user-agent, IP, or device info for these --
 * only `clientId` and timestamps. Rows are labeled with what's actually
 * available rather than inventing a "Chrome on macOS" line Zitadel never
 * gave us.
 */
export function SessionsCard() {
  const { t } = useTranslation();
  const [sessions, setSessions] = React.useState<MySession[] | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [revokingId, setRevokingId] = React.useState<string | null>(null);
  const [confirmRevokeAllOpen, setConfirmRevokeAllOpen] = React.useState(false);
  const [revokingAll, setRevokingAll] = React.useState(false);
  const signOut = useSignOut();

  const refetch = React.useCallback(() => {
    setLoadError(null);
    getMySessions()
      .then((data) => setSessions(data.sessions))
      .catch((error) => {
        const message = userFacingError(error);
        console.error('Failed to load sessions.', error);
        setSessions(null);
        setLoadError(message);
      });
  }, []);

  React.useEffect(() => {
    refetch();
  }, [refetch]);

  async function handleRevoke(id: string) {
    setRevokingId(id);
    try {
      await revokeMySession(id);
      toast.success(t('sessions.sessionRevoked'));
      setSessions((current) => current?.filter((session) => session.id !== id) ?? null);
    } catch (error) {
      const message = userFacingError(error);
      toast.error(isStepUpAuthError(message) ? t('sessions.stepUpTitle') : message);
    } finally {
      setRevokingId(null);
    }
  }

  async function handleRevokeAll() {
    setRevokingAll(true);
    try {
      await revokeAllMySessions();
      toast.success(t('sessions.revokeAllSuccess'));
      setConfirmRevokeAllOpen(false);
      // This browser's own refresh token was just revoked along with
      // everyone else's -- see revokeAllMySessions()'s doc comment. Sign
      // out locally right away instead of leaving a dead local session
      // that would only fail later at the next silent-renew.
      await signOut();
    } catch (error) {
      const message = userFacingError(error);
      toast.error(isStepUpAuthError(message) ? t('sessions.stepUpTitle') : message);
      setRevokingAll(false);
    }
  }

  function formatTimestamp(value: string | undefined): string {
    if (!value) return 'Unknown';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return 'Unknown';
    return date.toLocaleString();
  }

  function describeFactors(factors: string[]): string {
    // Zitadel's session `factors` object also includes a `user` entry
    // identifying who the session belongs to -- not an authentication
    // method, so it's excluded here rather than shown as if it were one.
    const labels = factors
      .filter((factor) => factor !== 'user')
      .map((factor) => {
        const key = `sessions.factors.${factor}` as const;
        const translated = t(key as Parameters<typeof t>[0]);
        return translated !== key ? translated : factor;
      });
    return labels.length > 0 ? labels.join(' + ') : t('sessions.factors.unknown');
  }

  const stepUp = loadError && isStepUpAuthError(loadError);

  return (
    <Card className='border-0 bg-transparent shadow-none'>
      <CardHeader className='flex flex-row items-start justify-between gap-4 space-y-0 px-0 pt-0'>
        <div className='min-w-0 flex-1'>
          <CardTitle>{t('sessions.title')}</CardTitle>
          <CardDescription className='mt-1'>{t('sessions.desc')}</CardDescription>
        </div>
        {sessions && sessions.length > 0 ? (
          <Button
            type='button'
            variant='outline'
            size='sm'
            className='shrink-0'
            onClick={() => setConfirmRevokeAllOpen(true)}
          >
            {t('sessions.signOutEverywhere')}
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className='px-0'>
        {stepUp ? (
          <div className='border-border bg-muted/40 flex items-center justify-between rounded-lg border p-4'>
            <div>
              <p className='text-sm font-medium'>{t('sessions.stepUpTitle')}</p>
              <p className='text-muted-foreground text-body'>{t('sessions.stepUpDesc')}</p>
            </div>
            <Button type='button' variant='outline' size='sm' onClick={() => void signOut()}>
              {t('common.signOut')}
            </Button>
          </div>
        ) : loadError ? (
          <div className='border-destructive/30 bg-destructive/5 flex items-center justify-between rounded-lg border p-4'>
            <div>
              <p className='text-destructive text-sm font-medium'>{t('sessions.errorTitle')}</p>
              <p className='text-muted-foreground text-body'>{loadError}</p>
            </div>
            <Button type='button' variant='outline' size='sm' onClick={refetch}>
              {t('common.retry')}
            </Button>
          </div>
        ) : sessions === null ? (
          <p className='text-muted-foreground text-body'>{t('common.loading')}</p>
        ) : sessions.length === 0 ? (
          <p className='text-muted-foreground text-body'>{t('sessions.noSessions')}</p>
        ) : (
          <div className='divide-border border-border divide-y rounded-lg border'>
            {sessions.map((session) => (
              <div key={session.id} className='flex items-center justify-between gap-4 p-4'>
                <div className='min-w-0'>
                  <p className='truncate text-body font-normal'>
                    {session.userAgentDescription || 'Session'}
                  </p>
                  <p className='text-muted-foreground truncate text-body'>
                    {describeFactors(session.verifiedFactors)}
                    {session.ip ? ` · ${session.ip}` : ''}
                  </p>
                  <p className='text-muted-foreground text-xs'>
                    {t('sessions.signedIn')} {formatTimestamp(session.creationDate)} ·{' '}
                    {t('sessions.expires')} {formatTimestamp(session.expirationDate)}
                  </p>
                </div>
                <Button
                  type='button'
                  variant='outline'
                  size='sm'
                  disabled={revokingId === session.id || !session.id}
                  onClick={() => session.id && handleRevoke(session.id)}
                >
                  {revokingId === session.id ? t('sessions.signingOut') : t('common.signOut')}
                </Button>
              </div>
            ))}
          </div>
        )}
      </CardContent>

      <ConfirmDeleteDialog
        open={confirmRevokeAllOpen}
        onOpenChange={setConfirmRevokeAllOpen}
        title={t('sessions.confirmRevokeAllTitle')}
        description={t('sessions.confirmRevokeAllDesc')}
        confirmLabel={t('sessions.signOutEverywhere')}
        loadingLabel={t('sessions.signingOut')}
        loading={revokingAll}
        onConfirm={() => void handleRevokeAll()}
      />
    </Card>
  );
}
