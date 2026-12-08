'use client';

import { useTranslation } from 'react-i18next';

import { PasswordCard } from '@/features/settings/components/password-card';
import { MfaTotpCard } from '@/features/settings/components/mfa-totp-card';
import { PasskeyCard } from '@/features/settings/components/passkey-card';
import { SessionsCard } from '@/features/settings/components/sessions-card';
import { getAuthProvider } from '@/lib/auth/zitadel-config';

/**
 * /account/security — Supabase-style sections: sign-in methods (email row
 * with an inline change-password form), multi-factor authentication
 * (authenticator app + passkeys), and active sessions. Card components
 * own their own fetch/mutate logic; this page only composes them.
 */
export default function AccountSecurityPage(): React.ReactElement {
  const { t } = useTranslation();
  // Passkeys are hosted by the Zitadel login UI; better-auth has no
  // passkey backend enabled, so the card is hidden there too.
  const showPasskeys = getAuthProvider() === 'zitadel';

  return (
    <div className='space-y-8'>
      <section aria-labelledby='security-signin-heading'>
        <h2 id='security-signin-heading' className='text-base font-semibold'>
          {t('security.signinMethods')}
        </h2>
        <p className='text-muted-foreground mt-0.5 text-body'>{t('security.signinMethodsDesc')}</p>
        <div className='mt-3'>
          <PasswordCard />
        </div>
      </section>
      <section aria-labelledby='security-mfa-heading'>
        <h2 id='security-mfa-heading' className='text-base font-semibold'>
          {t('security.mfaSection')}
        </h2>
        <p className='text-muted-foreground mt-0.5 text-body'>{t('security.mfaSectionDesc')}</p>
        <div className='mt-3 space-y-6'>
          <MfaTotpCard />
          {showPasskeys ? <PasskeyCard /> : null}
        </div>
      </section>
      <SessionsCard />
    </div>
  );
}
