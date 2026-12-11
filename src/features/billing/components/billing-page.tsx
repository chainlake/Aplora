'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { Icons } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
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
import { Progress } from '@/components/ui/progress';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { useIsActiveOrgAdmin } from '@/lib/auth/use-active-org-role';
import { formatBytes } from '@/lib/utils';
import { cn } from '@/lib/utils';
import {
  billingQueryOptions,
  useRequestPlanChange,
  type BillingData,
  type BillingPlan,
  type MeterStatus
} from '@/features/billing/api/org-billing';
import { useQuery } from '@tanstack/react-query';

function percentOf(used: number, quota: number): number {
  return quota <= 0 ? 0 : Math.min(100, Math.round((used / quota) * 100));
}

function formatCompact(value: number, language: string): string {
  return new Intl.NumberFormat(language === 'zh' ? 'zh-CN' : 'en-US', {
    notation: 'compact',
    maximumFractionDigits: 1
  }).format(value);
}

function formatPeriod(startIso: string, language: string): string {
  const date = new Date(startIso);
  if (Number.isNaN(date.getTime())) return startIso;
  return date.toLocaleDateString(language === 'zh' ? 'zh-CN' : 'en-US', {
    month: 'short',
    day: 'numeric'
  });
}

function MeterCard({
  icon,
  title,
  value,
  sub,
  quotaLabel,
  percent,
  status
}: {
  icon: React.ReactNode;
  title: string;
  value: string;
  sub?: string;
  quotaLabel: string;
  percent: number;
  status: MeterStatus;
}) {
  const { t } = useTranslation();
  return (
    <div className='rounded-lg border bg-card p-4'>
      <div className='flex items-center gap-2'>
        <span className='text-muted-foreground'>{icon}</span>
        <p className='text-body font-medium'>{title}</p>
        {status === 'warning' ? (
          <Badge
            variant='outline'
            className='ml-auto shrink-0 border-amber-500/40 text-amber-700 dark:text-amber-400'
          >
            {t('billing.quotaWarning')}
          </Badge>
        ) : null}
        {status === 'exceeded' ? (
          <Badge
            variant='outline'
            className='ml-auto shrink-0 border-destructive/40 text-destructive'
          >
            {t('billing.quotaExceeded')}
          </Badge>
        ) : null}
      </div>
      <p className='mt-2 truncate text-base font-semibold tabular-nums'>{value}</p>
      <p className='text-muted-foreground mt-0.5 truncate text-xs'>{quotaLabel}</p>
      {sub ? <p className='text-muted-foreground mt-0.5 truncate text-xs'>{sub}</p> : null}
      <Progress value={percent} className='mt-3' aria-label={title} />
    </div>
  );
}

function PlanCard({
  name,
  description,
  features,
  isCurrent,
  ctaLabel,
  ctaDisabled,
  onCta
}: {
  name: string;
  description: string;
  features: string[];
  isCurrent: boolean;
  ctaLabel: string;
  ctaDisabled: boolean;
  onCta: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      className={cn(
        'flex flex-col rounded-lg border bg-card p-4',
        isCurrent && 'border-primary-strong/50'
      )}
    >
      <div className='flex items-center justify-between gap-2'>
        <p className='text-body font-semibold'>{name}</p>
        {isCurrent ? (
          <Badge variant='outline' className='shrink-0'>
            {t('billing.currentPlanBadge')}
          </Badge>
        ) : null}
      </div>
      <p className='text-muted-foreground mt-0.5 text-xs leading-relaxed'>{description}</p>
      <ul className='mt-3 flex-1 space-y-1.5'>
        {features.map((feature) => (
          <li key={feature} className='flex items-start gap-1.5 text-body'>
            <Icons.check className='text-primary-strong mt-0.5 size-3.5 shrink-0' aria-hidden />
            <span className='min-w-0'>{feature}</span>
          </li>
        ))}
      </ul>
      <Button
        type='button'
        variant={isCurrent ? 'outline' : 'default'}
        size='sm'
        className='mt-4 w-full'
        disabled={ctaDisabled}
        onClick={onCta}
      >
        {ctaLabel}
      </Button>
    </div>
  );
}

export function BillingPage(): React.ReactElement {
  const { t, i18n } = useTranslation();
  const language = i18n.language?.split('-')[0] ?? 'en';
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  const isOrgAdmin = useIsActiveOrgAdmin();
  const { data, isLoading, error } = useQuery(billingQueryOptions(activeOrgId));
  const requestPlan = useRequestPlanChange(activeOrgId);
  const [pendingPlan, setPendingPlan] = React.useState<BillingPlan | null>(null);

  const confirmRequest = async () => {
    if (!pendingPlan) return;
    try {
      await requestPlan.mutateAsync(pendingPlan);
      toast.success(t('billing.requestSent'));
      setPendingPlan(null);
    } catch (requestError) {
      toast.error(
        requestError instanceof Error ? requestError.message : t('billing.requestFailed')
      );
    }
  };

  if (!activeOrgId || isLoading) {
    return (
      <div className='space-y-4' aria-busy='true'>
        <div className='bg-muted h-36 animate-pulse rounded-lg motion-reduce:animate-none' />
        <div className='grid gap-4 sm:grid-cols-2'>
          {[0, 1, 2, 3].map((index) => (
            <div
              key={index}
              className='bg-muted h-32 animate-pulse rounded-lg motion-reduce:animate-none'
            />
          ))}
        </div>
      </div>
    );
  }

  if (error || !data) {
    return (
      <p className='text-muted-foreground rounded-lg border border-dashed py-8 text-center text-body'>
        {t('billing.loadError')}
      </p>
    );
  }

  return (
    <BillingContent
      data={data}
      language={language}
      isOrgAdmin={isOrgAdmin}
      pendingPlan={pendingPlan}
      setPendingPlan={setPendingPlan}
      confirmRequest={confirmRequest}
      requesting={requestPlan.isPending}
    />
  );
}

function BillingContent({
  data,
  language,
  isOrgAdmin,
  pendingPlan,
  setPendingPlan,
  confirmRequest,
  requesting
}: {
  data: BillingData;
  language: string;
  isOrgAdmin: boolean;
  pendingPlan: BillingPlan | null;
  setPendingPlan: (plan: BillingPlan | null) => void;
  confirmRequest: () => void;
  requesting: boolean;
}) {
  const { t } = useTranslation();
  const planNames: Record<BillingPlan, string> = {
    free: t('billing.planFree'),
    pro: t('billing.planPro'),
    team: t('billing.planTeam')
  };
  const planRanks: Record<BillingPlan, number> = { free: 0, pro: 1, team: 2 };
  const formatQuota = (used: number, quota: number): string =>
    quota < 0
      ? t('billing.unlimited')
      : t('billing.ofQuota', {
          used: formatCompact(used, language),
          quota: formatCompact(quota, language)
        });

  const planFeatures: Record<BillingPlan, string[]> = {
    free: [
      t('billing.tokensPerMonth', { count: formatCompact(data.quotas.monthlyTokens, language) }),
      t('billing.queriesPerMonth', { count: formatCompact(data.quotas.monthlyQueries, language) }),
      t('billing.storagePerMonth', { size: formatBytes(data.quotas.storageBytes) }),
      t('billing.seatsIncluded', { count: data.quotas.seats })
    ],
    pro: [
      t('billing.tokensPerMonth', {
        count: formatCompact(PLAN_QUOTAS_FALLBACK.pro.monthlyTokens, language)
      }),
      t('billing.queriesPerMonth', {
        count: formatCompact(PLAN_QUOTAS_FALLBACK.pro.monthlyQueries, language)
      }),
      t('billing.storagePerMonth', { size: formatBytes(PLAN_QUOTAS_FALLBACK.pro.storageBytes) }),
      t('billing.seatsIncluded', { count: PLAN_QUOTAS_FALLBACK.pro.seats })
    ],
    team: [
      t('billing.tokensPerMonth', {
        count: formatCompact(PLAN_QUOTAS_FALLBACK.team.monthlyTokens, language)
      }),
      t('billing.queriesPerMonth', {
        count: formatCompact(PLAN_QUOTAS_FALLBACK.team.monthlyQueries, language)
      }),
      t('billing.storagePerMonth', { size: formatBytes(PLAN_QUOTAS_FALLBACK.team.storageBytes) }),
      t('billing.seatsUnlimited')
    ]
  };

  return (
    <div className='space-y-6'>
      <Card>
        <CardHeader>
          <div className='flex items-center justify-between gap-2'>
            <CardTitle className='text-base'>{t('billing.currentPlan')}</CardTitle>
            <Badge variant='outline'>{planNames[data.plan]}</Badge>
          </div>
          <p className='text-muted-foreground text-body'>
            {t('billing.billingPeriod')}: {formatPeriod(data.period.start_iso, language)} –{' '}
            {formatPeriod(data.period.end_iso, language)} · {t('billing.periodResetNote')}
          </p>
        </CardHeader>
        {data.upgradeRequest ? (
          <CardContent>
            <div className='border-amber-500/40 bg-amber-500/10 flex items-center gap-3 rounded-lg border px-4 py-3'>
              <Icons.warning
                className='size-4 shrink-0 text-amber-700 dark:text-amber-400'
                aria-hidden
              />
              <div className='min-w-0'>
                <p className='text-body font-medium'>{t('billing.pendingTitle')}</p>
                <p className='text-muted-foreground text-xs'>{t('billing.pendingDesc')}</p>
              </div>
            </div>
          </CardContent>
        ) : null}
      </Card>

      <div className='grid gap-4 sm:grid-cols-2'>
        <MeterCard
          icon={<Icons.brain className='size-4' aria-hidden />}
          title={t('billing.meterTokens')}
          value={formatCompact(data.usage.tokens_total, language)}
          sub={t('billing.tokensBreakdown', {
            calls: formatCompact(data.usage.invocations, language),
            sessions: formatCompact(data.usage.agent_sessions ?? 0, language),
            input: formatCompact(data.usage.tokens_input, language),
            output: formatCompact(data.usage.tokens_output, language)
          })}
          quotaLabel={formatQuota(data.usage.tokens_total, data.quotas.monthlyTokens)}
          percent={percentOf(data.usage.tokens_total, data.quotas.monthlyTokens)}
          status={data.status.tokens}
        />
        <MeterCard
          icon={<Icons.search className='size-4' aria-hidden />}
          title={t('billing.meterQueries')}
          value={formatCompact(data.usage.queries_run, language)}
          sub={t('billing.rowsScanned', {
            count: formatCompact(data.usage.rows_scanned, language)
          })}
          quotaLabel={formatQuota(data.usage.queries_run, data.quotas.monthlyQueries)}
          percent={percentOf(data.usage.queries_run, data.quotas.monthlyQueries)}
          status={data.status.queries}
        />
        <MeterCard
          icon={<Icons.database className='size-4' aria-hidden />}
          title={t('billing.meterStorage')}
          value={formatBytes(data.usage.storage_bytes)}
          quotaLabel={
            data.quotas.storageBytes < 0
              ? t('billing.unlimited')
              : t('billing.ofQuota', {
                  used: formatBytes(data.usage.storage_bytes),
                  quota: formatBytes(data.quotas.storageBytes)
                })
          }
          percent={percentOf(data.usage.storage_bytes, data.quotas.storageBytes)}
          status={data.status.storage}
        />
        <MeterCard
          icon={<Icons.user className='size-4' aria-hidden />}
          title={t('billing.meterSeats')}
          value={String(data.usage.seats)}
          quotaLabel={
            data.quotas.seats < 0
              ? t('billing.unlimited')
              : t('billing.ofQuota', {
                  used: String(data.usage.seats),
                  quota: String(data.quotas.seats)
                })
          }
          percent={percentOf(data.usage.seats, data.quotas.seats)}
          status={data.status.seats}
        />
      </div>

      <div className='grid gap-4 md:grid-cols-3'>
        {(Object.keys(planNames) as BillingPlan[]).map((plan) => {
          const isCurrent = plan === data.plan;
          const hasPending = data.upgradeRequest !== null;
          return (
            <PlanCard
              key={plan}
              name={planNames[plan]}
              description={
                plan === 'free'
                  ? t('billing.planFreeDesc')
                  : plan === 'pro'
                    ? t('billing.planProDesc')
                    : t('billing.planTeamDesc')
              }
              features={planFeatures[plan]}
              isCurrent={isCurrent}
              ctaLabel={
                isCurrent
                  ? t('billing.currentPlanBadge')
                  : planRanks[plan] > planRanks[data.plan]
                    ? t('billing.upgradeTo', { plan: planNames[plan] })
                    : t('billing.switchTo', { plan: planNames[plan] })
              }
              ctaDisabled={isCurrent || hasPending || !isOrgAdmin || requesting}
              onCta={() => setPendingPlan(plan)}
            />
          );
        })}
      </div>
      {!isOrgAdmin ? (
        <p className='text-muted-foreground text-xs'>{t('billing.adminOnlyNote')}</p>
      ) : null}

      <Dialog open={pendingPlan !== null} onOpenChange={(open) => !open && setPendingPlan(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {pendingPlan ? t('billing.requestTitle', { plan: planNames[pendingPlan] }) : ''}
            </DialogTitle>
            <DialogDescription>
              {pendingPlan ? t('billing.requestDesc', { plan: planNames[pendingPlan] }) : ''}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type='button' variant='outline' onClick={() => setPendingPlan(null)}>
              {t('common.cancel')}
            </Button>
            <Button type='button' onClick={confirmRequest} disabled={requesting}>
              {t('billing.confirmRequest')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// Quota reference for plan comparison cards (server is the source of
// truth for the current plan; these static tiers only describe the other
// plans the same way PLAN_QUOTAS does in the gateway).
const PLAN_QUOTAS_FALLBACK = {
  pro: {
    monthlyTokens: 100_000_000,
    monthlyQueries: 50_000,
    storageBytes: 50 * 1024 * 1024 * 1024,
    seats: 25
  },
  team: {
    monthlyTokens: 1_000_000_000,
    monthlyQueries: 500_000,
    storageBytes: 500 * 1024 * 1024 * 1024,
    seats: -1
  }
} as const;
