'use client';

import * as React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { useRouter } from '@/spa/router';

/**
 * Blocks access to an org's pages when that org requires MFA and the
 * current user doesn't have any set up yet -- the actual enforcement
 * mechanism, since Zitadel's own Login Policy doesn't apply here (see
 * chainlake-gateway's handleGetOrgMfaEnforcementStatus for the full
 * root-cause explanation). Rendered by OrganizationProvider IN PLACE OF
 * the org's routes (not as an overlay on top of them) -- the underlying
 * page never mounts, so there's no risk of a component that fetches
 * org data on mount doing so before this wall has a chance to block it.
 *
 * Only blocks THIS org's pages -- `/account/security` (where the user
 * actually goes to set up MFA) lives outside `/organizations/:orgId/*`
 * entirely, so it's never blocked by this, and neither is any other org
 * the user belongs to that doesn't require MFA.
 */
export function OrganizationMfaWall({ orgId }: { orgId: string }): React.ReactElement {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const router = useRouter();

  return (
    <div className='flex min-h-screen flex-col items-center justify-center gap-4 px-6 text-center'>
      <div className='bg-muted flex size-14 items-center justify-center rounded-full'>
        <Icons.shieldCheck className='text-foreground size-7' stroke={1.5} />
      </div>
      <div className='space-y-1.5'>
        <h1 className='text-lg font-semibold'>{t('org.mfaWall.title')}</h1>
        <p className='text-muted-foreground max-w-sm text-body'>{t('org.mfaWall.desc')}</p>
      </div>
      <div className='mt-2 flex items-center gap-2'>
        <Button onClick={() => router.push('/account/security')}>{t('org.mfaWall.setup')}</Button>
        <Button
          variant='outline'
          onClick={() =>
            queryClient.invalidateQueries({ queryKey: ['org-mfa-enforcement', orgId] })
          }
        >
          {t('org.mfaWall.done')}
        </Button>
      </div>
    </div>
  );
}
