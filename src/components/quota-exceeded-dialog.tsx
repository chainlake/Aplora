'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { useRouter } from '@/spa/router';
import { subscribeQuotaExceeded, type QuotaExceededDetail } from '@/lib/quota-exceeded';

/**
 * Global upgrade prompt for usage-billing hard enforcement. Mounted once
 * at the app shell; opened by the `chainlake:quota-exceeded` window event
 * that `gatewayFetch` fires on HTTP 402 responses. Per-surface callers
 * keep their own error handling -- this dialog is purely additive.
 */
export function QuotaExceededDialog(): React.ReactElement | null {
  const { t } = useTranslation();
  const router = useRouter();
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  const [detail, setDetail] = React.useState<QuotaExceededDetail | null>(null);

  React.useEffect(() => subscribeQuotaExceeded((next) => setDetail(next)), []);

  const open = detail !== null;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setDetail(null);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('billing.quotaExceededTitle')}</DialogTitle>
          <DialogDescription>
            {detail?.message || t('billing.quotaExceededFallback')}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type='button' variant='outline' onClick={() => setDetail(null)}>
            {t('common.close')}
          </Button>
          {activeOrgId ? (
            <Button
              type='button'
              onClick={() => {
                setDetail(null);
                router.push(`/w/${activeOrgId}/billing`);
              }}
            >
              {t('billing.viewBilling')}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
