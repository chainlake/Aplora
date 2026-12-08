'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Icons } from '@/components/icons';

/**
 * Placeholder for Organization Settings → SSO. Enterprise SSO
 * (SAML/OIDC) is explicitly Phase 4 per phase3-zitadel-cutover-and-
 * followups.md's task 4 note (Connected Accounts / external IdP work
 * needs a product decision on which providers first) — this route and
 * nav entry exist now so the Configuration group's structure and URL
 * scheme are final, without implying the feature itself is built.
 */
export function OrganizationSsoPlaceholder(): React.ReactElement {
  const { t } = useTranslation();
  return (
    <div className='border-border bg-card rounded-lg border p-8 text-center'>
      <Icons.login className='text-muted-foreground/50 mx-auto mb-3 size-10' stroke={1.5} />
      <h2 className='mb-1 text-body font-normal'>{t('orgSettings.ssoComingSoon')}</h2>
      <p className='text-muted-foreground mx-auto max-w-md text-body leading-relaxed'>
        {t('orgSettings.ssoComingSoonDesc')}
      </p>
    </div>
  );
}
