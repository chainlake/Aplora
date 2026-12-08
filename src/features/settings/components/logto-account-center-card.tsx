'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from '@/components/ui/card';
import { getZitadelConfig } from '@/lib/auth/zitadel-config';

/**
 * Logto Account Center entry point (Tier 3 Phase A).
 *
 * The gateway's Logto adapter intentionally does not reimplement every
 * Zitadel self-service endpoint yet. Logto already ships a hosted Account
 * Center with profile, password, MFA, passkeys and session management, so
 * the console links to it instead of showing forms that would 501.
 */
export function LogtoAccountCenterCard(): React.ReactElement {
  const { t } = useTranslation();
  const config = getZitadelConfig();
  const base = config.authority.replace(/\/oidc\/?$/, '');
  const links = [
    { key: 'profile', href: `${base}/account/profile` },
    { key: 'security', href: `${base}/account/security` },
    { key: 'sessions', href: `${base}/account/sessions` }
  ] as const;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('profile.accountCenter.title')}</CardTitle>
        <CardDescription>{t('profile.accountCenter.desc')}</CardDescription>
      </CardHeader>
      <CardContent className='flex flex-wrap gap-2'>
        {links.map((link) => (
          <a
            key={link.key}
            href={link.href}
            target='_blank'
            rel='noreferrer'
            className='border-border bg-background hover:bg-accent inline-flex h-9 items-center rounded-md border px-3 text-sm font-medium transition-colors'
          >
            {t(`profile.accountCenter.${link.key}`)}
          </a>
        ))}
      </CardContent>
    </Card>
  );
}
