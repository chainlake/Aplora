'use client';

import * as React from 'react';
import QRCode from 'qrcode';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useSignOut } from '@/lib/auth/use-sign-out';
import {
  getMyAuthFactors,
  isStepUpAuthError,
  removeTotp,
  startTotpEnrollment,
  verifyTotpEnrollment
} from '@/features/settings/self-service';
import { userFacingError } from '@/lib/user-error';

/**
 * TOTP authenticator-app MFA. First real piece of Batch 2 (Phase 2 Part A) --
 * see chainlake-gateway's src/api/self-service.ts for the proxied Zitadel
 * endpoints (ListMyAuthFactors / AddMyAuthFactorOTP / VerifyMyAuthFactorOTP /
 * RemoveMyAuthFactorOTP).
 *
 * The QR code is generated entirely client-side from the otpauth:// URL
 * Zitadel returns (`qrcode` npm package, canvas/data-URL, no network call)
 * -- deliberately not sent to any third-party QR-image API, which would
 * leak the TOTP secret to an outside service.
 *
 * KNOWN, EXPECTED Zitadel behavior (confirmed against two real reports --
 * a rebuilt admin account AND a brand-new account, both hit this on their
 * very first enrollment): ListMyAuthFactors (and likely other auth-factor
 * management calls) reject the CURRENT session's access token with
 * PermissionDenied "mfa required (AUTHZ-Kl3p0)" -- Zitadel's own
 * `checkAuthentication` in token_verifier.go -- immediately after enrolling
 * a new factor, because the session backing that token was established
 * before the enrollment and doesn't carry the auth methods these calls
 * apparently require. This is NOT specific to the account-recovery
 * incident; it reproduces for any account on first-ever TOTP setup within
 * an existing session. The fix at the Zitadel level is signing out and
 * back in (a fresh login re-establishes the session's recorded auth
 * methods) -- there's nothing this app can do to avoid the underlying
 * requirement, so the UI below is designed around it instead of masking
 * it as a generic error:
 *   1. A successful enroll/remove updates local state optimistically
 *      rather than immediately re-querying ListMyAuthFactors, which would
 *      predictably fail right after and make a successful action look
 *      like it silently reverted.
 *   2. If a background refetch DOES hit this specific error, it's shown
 *      as a calm "sign out to refresh your session" prompt with a Sign
 *      out button, not a scary red error with a Retry button that would
 *      just fail identically.
 */
export function MfaTotpCard() {
  const { t } = useTranslation();
  const [hasTotp, setHasTotp] = React.useState<boolean | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [enrollOpen, setEnrollOpen] = React.useState(false);
  const [confirmRemoveOpen, setConfirmRemoveOpen] = React.useState(false);
  const [removing, setRemoving] = React.useState(false);
  const signOut = useSignOut();

  const refetch = React.useCallback(() => {
    setLoadError(null);
    getMyAuthFactors()
      .then((factors) => setHasTotp(factors.hasTotp))
      .catch((error) => {
        // Do NOT default to `false` ("not set up") on a failed fetch --
        // that silently lies if TOTP is actually enabled and this request
        // just failed to confirm it. Show an explicit error state instead
        // of guessing either way -- see the step-up-specific rendering
        // below for the common case of this failure.
        const message = userFacingError(error);
        console.error('Failed to load MFA status.', error);
        setHasTotp(null);
        setLoadError(message);
      });
  }, []);

  React.useEffect(() => {
    refetch();
  }, [refetch]);

  async function handleRemove() {
    setRemoving(true);
    try {
      await removeTotp();
      toast.success(t('totp.removed'));
      setConfirmRemoveOpen(false);
      // Optimistic, not a refetch -- see the file header comment. A
      // background refetch predictably fails with AUTHZ-Kl3p0 right after
      // this succeeds, which would make a successful removal look like it
      // silently failed if it drove the displayed state.
      setHasTotp(false);
      setLoadError(null);
    } catch (error) {
      const message = userFacingError(error);
      toast.error(isStepUpAuthError(message) ? t('totp.stepUpRetry') : message);
    } finally {
      setRemoving(false);
    }
  }

  const stepUp = loadError && isStepUpAuthError(loadError);

  return (
    <Card className='border-0 bg-transparent shadow-none'>
      {/* No CardDescription here: the parent Security section already
          explains MFA ("Require an extra verification step…"); repeating
          the authenticator blurb underneath read as a duplicated line. */}
      <CardHeader className='px-0 pt-0'>
        <CardTitle>{t('totp.title')}</CardTitle>
      </CardHeader>
      <CardContent className='px-0'>
        {stepUp ? (
          <div className='border-border bg-muted/40 flex items-center justify-between rounded-lg border p-4'>
            <div>
              <p className='text-sm font-medium'>{t('totp.stepUpTitle')}</p>
              <p className='text-muted-foreground text-body'>{t('totp.stepUpDesc')}</p>
            </div>
            <Button type='button' variant='outline' size='sm' onClick={() => void signOut()}>
              {t('common.signOut')}
            </Button>
          </div>
        ) : loadError ? (
          <div className='border-destructive/30 bg-destructive/5 flex items-center justify-between rounded-lg border p-4'>
            <div>
              <p className='text-destructive text-sm font-medium'>{t('totp.errorTitle')}</p>
              <p className='text-muted-foreground text-body'>{loadError}</p>
            </div>
            <Button type='button' variant='outline' size='sm' onClick={refetch}>
              {t('common.retry')}
            </Button>
          </div>
        ) : hasTotp === null ? (
          <p className='text-muted-foreground text-body'>{t('common.loading')}</p>
        ) : hasTotp ? (
          <div className='border-border bg-card flex items-center justify-between rounded-lg border p-4'>
            <div className='flex items-center gap-3'>
              <Icons.circleCheck className='text-primary-strong size-5' />
              <div>
                <p className='text-body font-normal'>{t('totp.enabled')}</p>
                <p className='text-muted-foreground text-body'>{t('totp.enabledDesc')}</p>
              </div>
            </div>
            <Button
              type='button'
              variant='outline'
              size='sm'
              onClick={() => setConfirmRemoveOpen(true)}
            >
              {t('common.remove')}
            </Button>
          </div>
        ) : (
          <div className='flex flex-col items-center rounded-lg border border-dashed bg-card px-4 py-8 text-center'>
            <Icons.shieldCheck className='text-muted-foreground size-8' stroke={1.5} aria-hidden />
            <p className='mt-3 text-body font-normal'>{t('security.mfaSetupTitle')}</p>
            <p className='text-muted-foreground mt-1 max-w-sm text-body'>
              {t('security.mfaSetupDesc')}
            </p>
            <Button type='button' size='sm' className='mt-4' onClick={() => setEnrollOpen(true)}>
              <Icons.add className='size-3.5' />
              {t('totp.setUp')}
            </Button>
          </div>
        )}
      </CardContent>

      <TotpEnrollDialog
        open={enrollOpen}
        onOpenChange={setEnrollOpen}
        onEnrolled={() => {
          setEnrollOpen(false);
          // Optimistic, not a refetch -- see the file header comment.
          setHasTotp(true);
          setLoadError(null);
        }}
      />

      <ConfirmDeleteDialog
        open={confirmRemoveOpen}
        onOpenChange={setConfirmRemoveOpen}
        title={t('totp.confirmRemoveTitle')}
        description={t('totp.confirmRemoveDesc')}
        confirmLabel={t('common.remove')}
        loadingLabel={t('common.removing')}
        loading={removing}
        onConfirm={() => void handleRemove()}
      />
    </Card>
  );
}

function TotpEnrollDialog({
  open,
  onOpenChange,
  onEnrolled
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onEnrolled: () => void;
}) {
  const { t } = useTranslation();
  const [secret, setSecret] = React.useState<string | undefined>(undefined);
  const [qrDataUrl, setQrDataUrl] = React.useState<string | undefined>(undefined);
  const [loading, setLoading] = React.useState(false);
  const [code, setCode] = React.useState('');
  const [verifying, setVerifying] = React.useState(false);
  const [copied, setCopied] = React.useState(false);

  React.useEffect(() => {
    if (!open) {
      setSecret(undefined);
      setQrDataUrl(undefined);
      setCode('');
      setCopied(false);
      return;
    }
    setLoading(true);
    startTotpEnrollment()
      .then(async (enrollment) => {
        setSecret(enrollment.secret);
        if (enrollment.url) {
          try {
            const dataUrl = await QRCode.toDataURL(enrollment.url, { margin: 1, width: 220 });
            setQrDataUrl(dataUrl);
          } catch (error) {
            console.error('Failed to render TOTP QR code.', error);
          }
        }
      })
      .catch((error) => {
        toast.error(userFacingError(error, t('totp.startFailed')));
        onOpenChange(false);
      })
      .finally(() => setLoading(false));
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  async function handleVerify(event: React.FormEvent) {
    event.preventDefault();
    if (!code.trim()) return;
    setVerifying(true);
    try {
      await verifyTotpEnrollment(code.trim());
      toast.success(t('totp.added'));
      onEnrolled();
    } catch (error) {
      toast.error(userFacingError(error, t('totp.verifyIncorrect')));
    } finally {
      setVerifying(false);
    }
  }

  async function handleCopySecret() {
    if (!secret) return;
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error(t('totp.copyFailed'));
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('totp.enrollTitle')}</DialogTitle>
          <DialogDescription>{t('totp.enrollDesc')}</DialogDescription>
        </DialogHeader>

        {loading ? (
          <p className='text-muted-foreground py-6 text-center text-body'>
            {t('totp.preparingSetup')}
          </p>
        ) : (
          <div className='space-y-4'>
            {qrDataUrl ? (
              <div className='flex justify-center'>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={qrDataUrl}
                  alt={t('totp.qrAlt')}
                  className='border-border rounded-lg border'
                  width={220}
                  height={220}
                />
              </div>
            ) : null}
            {secret ? (
              <div className='space-y-1.5'>
                <Label>{t('totp.manualCode')}</Label>
                <div className='flex items-center gap-2'>
                  <code className='bg-muted flex-1 truncate rounded-md px-2.5 py-1.5 text-xs'>
                    {secret}
                  </code>
                  <Button type='button' variant='outline' size='sm' onClick={handleCopySecret}>
                    {copied ? t('common.copied') : t('common.copy')}
                  </Button>
                </div>
              </div>
            ) : null}
            <form onSubmit={handleVerify} className='space-y-3'>
              <div className='space-y-1.5'>
                <Label htmlFor='totp-code'>{t('totp.codeLabel')}</Label>
                <Input
                  id='totp-code'
                  inputMode='numeric'
                  autoComplete='one-time-code'
                  maxLength={6}
                  value={code}
                  onChange={(event) => setCode(event.target.value.replace(/\D/g, ''))}
                  disabled={verifying}
                  placeholder='123456'
                />
              </div>
              <DialogFooter>
                <Button type='submit' disabled={verifying || code.trim().length !== 6}>
                  {verifying ? t('common.verifying') : t('totp.verifyEnable')}
                </Button>
              </DialogFooter>
            </form>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
