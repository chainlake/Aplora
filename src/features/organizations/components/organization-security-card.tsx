'use client';

import * as React from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { useIsActiveOrgAdmin } from '@/lib/auth/use-active-org-role';
import { useOrgPlan } from '@/features/billing/use-org-plan';
import { getOrgSecurity, updateOrgSecurity } from '@/features/organizations/org-admin-service';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { Skeleton } from '@/components/ui/skeleton';
import { userFacingError } from '@/lib/user-error';

/**
 * Organization Settings → Security. Currently a single control: force
 * every member of this organization to use MFA (backed by Zitadel's
 * Login Policy `forceMfa`, see chainlake-gateway's src/api/org-security.ts).
 *
 * Plan gate: matches Supabase's own behavior for this exact feature
 * ("Organization MFA enforcement is not available on Free Plan") --
 * when `useOrgPlan` (backed by Zitadel org metadata, not a real billing
 * system -- see that hook's own comment) reports `free`, this renders an
 * upgrade banner IN PLACE OF the toggle entirely, not a
 * disabled-but-visible toggle -- deliberately matching Supabase's
 * screenshot rather than a lesser "can see it, can't touch it" treatment.
 *
 * `useIsActiveOrgAdmin()` only controls whether the control is
 * interactive here -- the gateway independently re-checks org:admin/
 * platform_admin on every request (`requireOrgAdmin` in
 * org-security.ts), same "server has the final say" pattern as every
 * other org-admin surface in this app.
 */
export function OrganizationSecurityCard(): React.ReactElement {
  const { t } = useTranslation();
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  const isOrgAdmin = useIsActiveOrgAdmin();
  const { plan, isLoading: planLoading } = useOrgPlan(activeOrgId);
  const queryClient = useQueryClient();

  const securityQueryKey = ['org-security', activeOrgId] as const;
  const securityQuery = useQuery({
    queryKey: securityQueryKey,
    queryFn: () => getOrgSecurity(activeOrgId as string),
    enabled: Boolean(activeOrgId) && plan !== 'free'
  });

  const mutation = useMutation({
    mutationFn: (forceMfa: boolean) => updateOrgSecurity(activeOrgId as string, forceMfa),
    onSuccess: (data) => {
      queryClient.setQueryData(
        securityQueryKey,
        (prev: { forceMfa: boolean; isInherited: boolean } | undefined) => ({
          forceMfa: data.forceMfa,
          isInherited: prev?.isInherited ?? false
        })
      );
      toast.success(data.forceMfa ? t('org.mfaCard.mfaEnabled') : t('org.mfaCard.mfaDisabled'));
    },
    onError: (error: unknown) => {
      toast.error(userFacingError(error, t('org.mfaCard.updateError')));
    }
  });

  if (plan === 'free' && !planLoading) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>{t('org.mfaCard.title')}</CardTitle>
          <CardDescription>{t('org.mfaCard.desc')}</CardDescription>
        </CardHeader>
        <CardContent>
          <div className='border-border bg-muted/40 flex flex-col items-start gap-3 rounded-lg border p-5 sm:flex-row sm:items-center sm:justify-between'>
            <div className='flex items-start gap-3'>
              <Icons.pro className='text-muted-foreground mt-0.5 size-5 shrink-0' />
              <div>
                <p className='text-body font-normal'>{t('org.mfaCard.freePlanTitle')}</p>
                <p className='text-muted-foreground mt-0.5 text-body'>
                  {t('org.mfaCard.freePlanDesc')}
                </p>
              </div>
            </div>
            {/* Points at Billing for now -- Mike has confirmed the first
                real billing pass is Web3-payment-only and out of scope
                here, so this deliberately does not attempt to start any
                real upgrade flow. */}
            <Button
              size='sm'
              disabled={!activeOrgId}
              onClick={() => {
                if (activeOrgId) window.location.assign(`/w/${activeOrgId}/billing`);
              }}
            >
              {t('org.mfaCard.upgrade')}
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  const forceMfa = securityQuery.data?.forceMfa ?? false;
  const isBusy = securityQuery.isLoading || mutation.isPending || planLoading;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('org.mfaCard.title')}</CardTitle>
        <CardDescription>{t('org.mfaCard.desc')}</CardDescription>
      </CardHeader>
      <CardContent>
        {securityQuery.isLoading ? (
          <Skeleton className='h-10 w-full' />
        ) : securityQuery.isError ? (
          <p className='text-destructive text-body'>
            {userFacingError(securityQuery.error, t('org.mfaCard.loadError'))}
          </p>
        ) : (
          <div className='flex items-center justify-between gap-4 rounded-lg border p-4'>
            <div>
              <p className='text-body font-normal'>{t('org.mfaCard.requireMfa')}</p>
              <p className='text-muted-foreground mt-0.5 text-body'>
                {t('org.mfaCard.requireMfaDesc')}
              </p>
            </div>
            <Switch
              checked={forceMfa}
              disabled={!isOrgAdmin || isBusy}
              onCheckedChange={(checked) => mutation.mutate(checked)}
              aria-label={t('org.mfaCard.requireMfa')}
            />
          </div>
        )}
        {!isOrgAdmin ? (
          <p className='text-muted-foreground mt-3 text-body'>{t('org.mfaCard.adminOnly')}</p>
        ) : null}
      </CardContent>
    </Card>
  );
}
