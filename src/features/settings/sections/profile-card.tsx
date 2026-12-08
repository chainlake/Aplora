'use client';

import * as React from 'react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ConnectedAccountsCard } from '@/features/settings/components/connected-accounts-card';
import { AccountDeletionCard } from '@/features/settings/components/account-deletion-card';
import { useAuthUser } from '@/lib/auth/use-auth-user';
import { getAuthProvider } from '@/lib/auth/zitadel-config';
import {
  getMyProfile,
  peekCachedMyProfile,
  setMyEmail,
  updateMyProfile,
  verifyMyEmail,
  type MyProfile
} from '@/features/settings/self-service';
import { userFacingError } from '@/lib/user-error';

/**
 * Profile settings ("Preferences" — /account/me). Owns identity fields
 * only: name/avatar, connected accounts, email, and account deletion.
 */
export function ProfileCard() {
  const { t } = useTranslation();
  const [profile, setProfile] = React.useState<MyProfile | null>(() => peekCachedMyProfile());
  const [profileLoaded, setProfileLoaded] = React.useState(() => peekCachedMyProfile() !== null);

  const refetch = React.useCallback(() => {
    getMyProfile()
      .then((data) => {
        setProfile(data);
        setProfileLoaded(true);
      })
      .catch((error) => {
        const message = userFacingError(error, t('common.unknownError'));
        console.error('Failed to load profile from Zitadel.', error);
        if (!peekCachedMyProfile()) {
          toast.error(t('profile.profileLoadFailed'), { description: message });
        }
        setProfileLoaded(true);
      });
  }, [t]);

  React.useEffect(() => {
    refetch();
  }, [refetch]);

  // better-auth manages identity natively in the gateway: profile editing
  // and account deletion work via the gateway API, but email-change codes
  // and connected OAuth accounts need an email/social backend that isn't
  // enabled, so those cards stay hidden (same simplification Logto had).
  if (getAuthProvider() === 'better-auth') {
    return (
      <div className='space-y-6'>
        <ProfileInfoCard profile={profile} profileLoaded={profileLoaded} onSaved={refetch} />
        <AccountDeletionCard />
      </div>
    );
  }

  return (
    <div className='space-y-6'>
      <ProfileInfoCard profile={profile} profileLoaded={profileLoaded} onSaved={refetch} />
      <ConnectedAccountsCard />
      <EmailCard profile={profile} profileLoaded={profileLoaded} onChanged={refetch} />
      <AccountDeletionCard />
    </div>
  );
}

function ProfileInfoCard({
  profile,
  profileLoaded,
  onSaved
}: {
  profile: MyProfile | null;
  profileLoaded: boolean;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const [firstName, setFirstName] = React.useState('');
  const [lastName, setLastName] = React.useState('');
  const [displayName, setDisplayName] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const hydratedRef = React.useRef(false);
  const currentEmail = profile?.email || '—';
  const isVerified = profile?.isEmailVerified;

  React.useEffect(() => {
    if (hydratedRef.current) return;
    if (!profileLoaded) return;
    setFirstName(profile?.firstName ?? '');
    setLastName(profile?.lastName ?? '');
    setDisplayName(profile?.displayName ?? '');
    hydratedRef.current = true;
  }, [profile, profileLoaded]);

  async function handleSave(event: React.FormEvent) {
    event.preventDefault();
    if (!firstName.trim() || !lastName.trim() || !displayName.trim()) {
      toast.error(t('profile.fieldsRequired'));
      return;
    }
    setSaving(true);
    try {
      await updateMyProfile({
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        displayName: displayName.trim()
      });
      toast.success(t('profile.saved'));
      onSaved();
    } catch (error) {
      toast.error(userFacingError(error, t('profile.updateFailed')));
    } finally {
      setSaving(false);
    }
  }

  if (!profileLoaded) {
    return (
      <Card className='border-0 bg-transparent shadow-none'>
        <CardHeader className='px-0 pt-0'>
          <CardTitle>{t('profile.infoTitle')}</CardTitle>
        </CardHeader>
        <div
          className='animate-pulse rounded-lg border bg-card motion-reduce:animate-none'
          aria-hidden='true'
        >
          <div className='border-b border-border/60 px-4 py-3'>
            <div className='bg-muted h-9 rounded-md' />
          </div>
          <div className='border-b border-border/60 px-4 py-3'>
            <div className='bg-muted h-9 rounded-md' />
          </div>
          <div className='px-4 py-3'>
            <div className='bg-muted h-9 rounded-md' />
          </div>
        </div>
      </Card>
    );
  }

  return (
    <Card className='border-0 bg-transparent shadow-none'>
      <CardHeader className='px-0 pt-0'>
        <CardTitle>{t('profile.infoTitle')}</CardTitle>
      </CardHeader>
      <form onSubmit={handleSave}>
        {/* Supabase-style bordered card: one row per field, dividers
            between rows, Save pinned bottom-right inside the card.
            Desktop: label left, fixed-width input right. Phone: each
            row stacks (label above, full-width input below). */}
        <div className='divide-y divide-border overflow-hidden rounded-lg border bg-card'>
          <div className='flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-6'>
            <div className='sm:min-w-0 sm:flex-1'>
              <Label htmlFor='profile-first-name' className='text-body font-normal'>
                {t('profile.firstName')}
              </Label>
            </div>
            <div className='sm:flex sm:w-[300px] sm:shrink-0 sm:justify-end'>
              <Input
                id='profile-first-name'
                value={firstName}
                onChange={(event) => setFirstName(event.target.value)}
                disabled={saving}
                className='w-full'
              />
            </div>
          </div>
          <div className='flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-6'>
            <div className='sm:min-w-0 sm:flex-1'>
              <Label htmlFor='profile-last-name' className='text-body font-normal'>
                {t('profile.lastName')}
              </Label>
            </div>
            <div className='sm:flex sm:w-[300px] sm:shrink-0 sm:justify-end'>
              <Input
                id='profile-last-name'
                value={lastName}
                onChange={(event) => setLastName(event.target.value)}
                disabled={saving}
                className='w-full'
              />
            </div>
          </div>
          <div className='flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-6'>
            <div className='sm:min-w-0 sm:flex-1'>
              <Label htmlFor='profile-display-name' className='text-body font-normal'>
                {t('profile.displayName')}
              </Label>
              <p className='text-muted-foreground mt-0.5 text-body leading-tight'>
                {t('profile.displayNameHint')}
              </p>
            </div>
            <div className='sm:flex sm:w-[300px] sm:shrink-0 sm:justify-end'>
              <Input
                id='profile-display-name'
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                disabled={saving}
                className='w-full'
              />
            </div>
          </div>
          <div className='flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-6'>
            <div className='sm:min-w-0 sm:flex-1'>
              <p className='text-body font-normal'>{t('profile.primaryEmail')}</p>
              <p className='text-muted-foreground mt-0.5 text-body leading-tight'>
                {t('profile.primaryEmailHint')}
              </p>
            </div>
            <div className='sm:flex sm:w-[300px] sm:shrink-0 sm:justify-end'>
              <div className='flex min-w-0 items-center justify-end gap-2'>
                <span className='truncate text-body'>{currentEmail}</span>
                {profileLoaded && isVerified === true && (
                  <Badge
                    variant='outline'
                    className='border-green-500 text-green-700 dark:text-green-400'
                  >
                    {t('profile.emailVerified')}
                  </Badge>
                )}
                {profileLoaded && isVerified === false && (
                  <Badge
                    variant='outline'
                    className='border-amber-500 text-amber-600 dark:text-amber-400'
                  >
                    {t('profile.emailUnverified')}
                  </Badge>
                )}
              </div>
            </div>
          </div>
          <div className='flex justify-end px-4 py-3'>
            <Button type='submit' disabled={saving} size='sm'>
              {saving ? t('profile.saving') : t('profile.saveChanges')}
            </Button>
          </div>
        </div>
      </form>
    </Card>
  );
}

function EmailCard({
  profile,
  profileLoaded,
  onChanged
}: {
  profile: MyProfile | null;
  profileLoaded: boolean;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const { user } = useAuthUser();
  const [step, setStep] = React.useState<'idle' | 'code-sent'>('idle');
  const [newEmail, setNewEmail] = React.useState('');
  const [code, setCode] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);

  const currentEmail = profile?.email || user?.primaryEmail || '—';
  const isVerified = profile?.isEmailVerified;

  async function handleVerifyCurrentEmail() {
    if (!currentEmail || currentEmail === '—') return;
    setSubmitting(true);
    try {
      await setMyEmail(currentEmail);
      setNewEmail(currentEmail);
      setStep('code-sent');
      toast.success(t('profile.codeSentTo', { email: currentEmail }));
    } catch (error) {
      toast.error(userFacingError(error, t('profile.sendCodeFailed')));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSendCode(event: React.FormEvent) {
    event.preventDefault();
    const email = newEmail.trim();
    if (!email) return;
    setSubmitting(true);
    try {
      await setMyEmail(email);
      setStep('code-sent');
      toast.success(t('profile.codeSentTo', { email }));
    } catch (error) {
      toast.error(userFacingError(error, t('profile.startChangeFailed')));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleVerify(event: React.FormEvent) {
    event.preventDefault();
    if (!code.trim()) return;
    setSubmitting(true);
    try {
      await verifyMyEmail(code.trim());
      toast.success(t('profile.emailVerifiedUpdated'));
      setStep('idle');
      setNewEmail('');
      setCode('');
      onChanged();
    } catch (error) {
      toast.error(userFacingError(error, t('profile.verifyFailed')));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleResend() {
    if (!newEmail.trim()) return;
    setSubmitting(true);
    try {
      await setMyEmail(newEmail.trim());
      toast.success(t('profile.codeResent'));
    } catch (error) {
      toast.error(userFacingError(error, t('profile.resendFailed')));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Card className='border-0 bg-transparent shadow-none'>
      <CardHeader className='px-0 pt-0'>
        <CardTitle>{t('profile.emailTitle')}</CardTitle>
        <CardDescription className='mt-1'>
          <span className='inline-flex flex-wrap items-center gap-2'>
            <span>
              {t('profile.emailCurrent')}{' '}
              <span className='text-foreground font-medium'>
                {profileLoaded ? currentEmail : '…'}
              </span>
            </span>
            {profileLoaded && isVerified === true && (
              <Badge
                variant='outline'
                className='border-green-500 text-green-700 dark:text-green-400'
              >
                {t('profile.emailVerified')}
              </Badge>
            )}
            {profileLoaded && isVerified === false && (
              <Badge
                variant='outline'
                className='border-amber-500 text-amber-600 dark:text-amber-400'
              >
                {t('profile.emailUnverified')}
              </Badge>
            )}
          </span>
          {profileLoaded && isVerified === false && (
            <span className='mt-1 block text-body'>{t('profile.emailVerifyHint')}</span>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='px-0'>
        {step === 'idle' && isVerified === false && (
          <div className='mb-4'>
            <Button
              type='button'
              size='sm'
              variant='outline'
              disabled={submitting}
              onClick={handleVerifyCurrentEmail}
            >
              {submitting ? t('common.sending') : t('profile.emailSendVerification')}
            </Button>
          </div>
        )}
        {step === 'idle' ? (
          <form onSubmit={handleSendCode} className='flex items-end gap-2'>
            <div className='flex-1 space-y-1.5'>
              <Label htmlFor='new-email'>{t('profile.emailNewAddress')}</Label>
              <Input
                id='new-email'
                type='email'
                value={newEmail}
                onChange={(event) => setNewEmail(event.target.value)}
                placeholder={t('profile.emailNewPlaceholder')}
                disabled={submitting}
              />
            </div>
            <Button type='submit' size='sm' disabled={submitting || !newEmail.trim()}>
              {submitting ? t('common.sending') : t('profile.emailSendCode')}
            </Button>
          </form>
        ) : (
          <form onSubmit={handleVerify} className='space-y-3'>
            <p className='text-muted-foreground text-body'>
              {t('profile.emailCodeSentTo')} <span className='text-foreground'>{newEmail}</span>.
            </p>
            <div className='flex items-end gap-2'>
              <div className='flex-1 space-y-1.5'>
                <Label htmlFor='email-code'>{t('profile.emailCodeLabel')}</Label>
                <Input
                  id='email-code'
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  disabled={submitting}
                />
              </div>
              <Button type='submit' size='sm' disabled={submitting || !code.trim()}>
                {submitting ? t('common.verifying') : t('profile.emailVerify')}
              </Button>
            </div>
            <div className='flex gap-3'>
              <button
                type='button'
                className='text-muted-foreground hover:text-foreground text-xs underline-offset-2 hover:underline'
                onClick={handleResend}
                disabled={submitting}
              >
                {t('profile.emailResend')}
              </button>
              <button
                type='button'
                className='text-muted-foreground hover:text-foreground text-xs underline-offset-2 hover:underline'
                onClick={() => {
                  setStep('idle');
                  setNewEmail('');
                  setCode('');
                }}
                disabled={submitting}
              >
                {t('common.cancel')}
              </button>
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
