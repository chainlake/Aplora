'use client';

import * as React from 'react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Label } from '@/components/ui/label';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput
} from '@/components/ui/input-group';
import { Icons } from '@/components/icons';
import {
  getMyProfile,
  peekCachedMyProfile,
  updateMyPassword,
  type MyProfile
} from '@/features/settings/self-service';
import { userFacingError } from '@/lib/user-error';

/**
 * Sign-in method row for the Security page (Supabase-style): an email row
 * with a "Change password" toggle that expands the Zitadel self-service
 * password form in place. Extracted out of profile-card.tsx (where it was
 * a local, unexported function) into its own file so it can be rendered on
 * the Security page instead of Preferences -- see the file header for why
 * the one-file-per-card convention exists.
 */
export function PasswordCard() {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  const [profile, setProfile] = React.useState<MyProfile | null>(() => peekCachedMyProfile());
  const [profileLoaded, setProfileLoaded] = React.useState(() => peekCachedMyProfile() !== null);
  const [oldPassword, setOldPassword] = React.useState('');
  const [newPassword, setNewPassword] = React.useState('');
  const [confirmPassword, setConfirmPassword] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);
  const [showOld, setShowOld] = React.useState(false);
  const [showNew, setShowNew] = React.useState(false);
  const [showConfirm, setShowConfirm] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    getMyProfile()
      .then((data) => {
        if (!cancelled) setProfile(data);
      })
      .catch((error) => {
        console.error('Failed to load profile for sign-in row.', error);
      })
      .finally(() => {
        if (!cancelled) setProfileLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const email = profile?.email || '—';
  const isVerified = profile?.isEmailVerified;

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!oldPassword || !newPassword) {
      toast.error(t('password.errorEmpty'));
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error(t('password.errorMismatch'));
      return;
    }
    setSubmitting(true);
    try {
      await updateMyPassword({ oldPassword, newPassword });
      toast.success(t('password.success'));
      setOldPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setOpen(false);
    } catch (error) {
      const raw = userFacingError(error);
      console.error('Password update failed.', error);
      const isWrongCurrentPassword = /invalid/i.test(raw);
      const friendly = isWrongCurrentPassword
        ? t('password.wrongPassword')
        : raw.replace(/\s*\(COMMAND-[A-Za-z0-9]+\)\s*$/, '').trim() || t('password.genericError');
      if (isWrongCurrentPassword) {
        toast.warning(t('password.saveFailed'), { description: friendly });
      } else {
        toast.error(t('password.saveFailed'), { description: friendly });
      }
    } finally {
      setSubmitting(false);
    }
  }

  const eyeToggle = (show: boolean, onToggle: () => void) => (
    <InputGroupAddon align='inline-end'>
      <InputGroupButton
        size='icon-xs'
        onClick={onToggle}
        aria-label={show ? t('security.hidePassword') : t('security.showPassword')}
        aria-pressed={show}
      >
        {show ? <Icons.eyeOff className='size-3.5' /> : <Icons.eye className='size-3.5' />}
      </InputGroupButton>
    </InputGroupAddon>
  );

  return (
    <div className='overflow-hidden rounded-lg border bg-card'>
      <div className='flex items-center gap-2 px-4 py-3 sm:gap-3'>
        <span
          className='bg-muted/50 flex size-8 shrink-0 items-center justify-center rounded-md'
          aria-hidden='true'
        >
          <Icons.inbox className='size-4 text-muted-foreground' />
        </span>
        <div className='min-w-0 flex-1'>
          <p className='text-body font-normal'>{t('security.emailLabel')}</p>
          {profileLoaded ? (
            <p className='flex min-w-0 items-center gap-2'>
              <span className='text-muted-foreground truncate text-body'>{email}</span>
              {isVerified === true && (
                <Badge
                  variant='outline'
                  className='shrink-0 border-green-500 text-green-700 dark:text-green-400'
                >
                  {t('profile.emailVerified')}
                </Badge>
              )}
              {isVerified === false && (
                <Badge
                  variant='outline'
                  className='shrink-0 border-amber-500 text-amber-600 dark:text-amber-400'
                >
                  {t('profile.emailUnverified')}
                </Badge>
              )}
            </p>
          ) : (
            <p className='bg-muted mt-1 h-4 w-40 animate-pulse rounded motion-reduce:animate-none' />
          )}
        </div>
        <Button
          type='button'
          size='sm'
          variant='outline'
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
        >
          {t('security.changePassword')}
        </Button>
      </div>
      {open ? (
        <form onSubmit={handleSubmit} className='border-t border-border/60 px-4 py-4'>
          <div className='space-y-3'>
            <div className='space-y-1.5'>
              <Label htmlFor='old-password' className='text-body font-normal'>
                {t('password.currentPassword')}
              </Label>
              <InputGroup>
                <InputGroupInput
                  id='old-password'
                  type={showOld ? 'text' : 'password'}
                  value={oldPassword}
                  onChange={(event) => setOldPassword(event.target.value)}
                  disabled={submitting}
                  autoComplete='current-password'
                />
                {eyeToggle(showOld, () => setShowOld((value) => !value))}
              </InputGroup>
            </div>
            <div className='space-y-1.5'>
              <Label htmlFor='new-password' className='text-body font-normal'>
                {t('password.newPassword')}
              </Label>
              <InputGroup>
                <InputGroupInput
                  id='new-password'
                  type={showNew ? 'text' : 'password'}
                  value={newPassword}
                  onChange={(event) => setNewPassword(event.target.value)}
                  disabled={submitting}
                  autoComplete='new-password'
                />
                {eyeToggle(showNew, () => setShowNew((value) => !value))}
              </InputGroup>
            </div>
            <div className='space-y-1.5'>
              <Label htmlFor='confirm-password' className='text-body font-normal'>
                {t('password.confirmPassword')}
              </Label>
              <InputGroup>
                <InputGroupInput
                  id='confirm-password'
                  type={showConfirm ? 'text' : 'password'}
                  value={confirmPassword}
                  onChange={(event) => setConfirmPassword(event.target.value)}
                  disabled={submitting}
                  autoComplete='new-password'
                />
                {eyeToggle(showConfirm, () => setShowConfirm((value) => !value))}
              </InputGroup>
            </div>
            <Button
              type='submit'
              className='w-full'
              disabled={
                submitting || !oldPassword || !newPassword || newPassword !== confirmPassword
              }
            >
              {submitting ? t('password.updating') : t('password.update')}
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
