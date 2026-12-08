'use client';

import * as React from 'react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import {
  cancelAccountDeletion,
  getAccountDeletionStatus,
  requestAccountDeletion,
  type AccountDeletionStatus
} from '@/features/settings/self-service';
import { userFacingError } from '@/lib/user-error';

/**
 * Danger zone / account deletion. Batch 3 (Phase 2 Part A), backed by
 * chainlake-gateway's src/api/account-deletion.ts.
 *
 * Requesting deletion does NOT sign the person out or lock anything down
 * on this side -- the account stays fully usable for the full 30 days
 * (matches Supabase's own grace-period behavior, and the gateway makes no
 * Zitadel call at request time at all, see that file's header comment).
 * This component's only jobs are: let someone start the 30-day countdown
 * with a deliberate typed confirmation, show the pending state clearly
 * everywhere they'd look for it, and let them cancel just as easily.
 */
export function AccountDeletionCard() {
  const { t } = useTranslation();
  const [status, setStatus] = React.useState<AccountDeletionStatus | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const [cancelling, setCancelling] = React.useState(false);

  const refetch = React.useCallback(() => {
    setLoadError(null);
    getAccountDeletionStatus()
      .then(setStatus)
      .catch((error) => {
        console.error('Failed to load account deletion status.', error);
        setLoadError(userFacingError(error));
      });
  }, []);

  React.useEffect(() => {
    refetch();
  }, [refetch]);

  async function handleCancel() {
    setCancelling(true);
    try {
      await cancelAccountDeletion();
      toast.success(t('danger.cancelledSuccess'));
      refetch();
    } catch (error) {
      toast.error(userFacingError(error, t('danger.cancelError')));
    } finally {
      setCancelling(false);
    }
  }

  function formatDate(iso: string | undefined): string {
    if (!iso) return '—';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return date.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
  }

  return (
    <Card className='border-0 bg-transparent shadow-none'>
      <CardHeader className='px-0 pt-0'>
        <CardTitle className='text-destructive'>{t('danger.title')}</CardTitle>
        <CardDescription className='mt-1'>{t('danger.desc')}</CardDescription>
      </CardHeader>
      <CardContent className='px-0'>
        {loadError ? (
          <div className='border-destructive/30 bg-destructive/5 flex items-center justify-between rounded-lg border p-4'>
            <div>
              <p className='text-destructive text-sm font-medium'>{t('danger.loadError')}</p>
              <p className='text-muted-foreground text-body'>{loadError}</p>
            </div>
            <Button type='button' variant='outline' size='sm' onClick={refetch}>
              {t('common.retry')}
            </Button>
          </div>
        ) : status === null ? (
          <p className='text-muted-foreground text-body'>{t('common.loading')}</p>
        ) : status.pending ? (
          <div className='border-destructive/30 bg-destructive/5 flex items-center justify-between gap-4 rounded-lg border p-4'>
            <div className='flex items-start gap-3'>
              <Icons.alertCircle className='text-destructive mt-0.5 size-5 shrink-0' />
              <div>
                <p className='text-body font-normal'>
                  {t('danger.pendingTitle', { date: formatDate(status.scheduledFor) })}
                </p>
                <p className='text-muted-foreground mt-0.5 text-body leading-relaxed'>
                  {t('danger.pendingDesc')}
                </p>
              </div>
            </div>
            <Button
              type='button'
              variant='outline'
              size='sm'
              onClick={handleCancel}
              disabled={cancelling}
            >
              {cancelling ? t('danger.cancelling') : t('danger.cancelDeletion')}
            </Button>
          </div>
        ) : (
          <div className='border-border bg-card flex items-center justify-between rounded-lg border p-4'>
            <div>
              <p className='text-body font-normal'>{t('danger.deleteTitle')}</p>
              <p className='text-muted-foreground text-xs leading-relaxed'>
                {t('danger.deleteDesc')}
              </p>
            </div>
            <Button
              type='button'
              variant='destructive'
              size='sm'
              onClick={() => setConfirmOpen(true)}
            >
              {t('danger.deleteButton')}
            </Button>
          </div>
        )}
      </CardContent>

      <DeleteAccountDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        onScheduled={() => {
          setConfirmOpen(false);
          refetch();
        }}
      />
    </Card>
  );
}

function DeleteAccountDialog({
  open,
  onOpenChange,
  onScheduled
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onScheduled: () => void;
}) {
  const { t } = useTranslation();
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function handleConfirm() {
    setSubmitting(true);
    setError(null);
    try {
      const result = await requestAccountDeletion();
      const scheduledFor = new Date(result.scheduledFor).toLocaleDateString();
      toast.success(t('danger.scheduledSuccess', { date: scheduledFor }));
      onScheduled();
    } catch (submitError) {
      setError(userFacingError(submitError, t('danger.scheduleError')));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <ConfirmDeleteDialog
      open={open}
      onOpenChange={submitting ? undefined : onOpenChange}
      onClosed={() => setError(null)}
      title={<span className='text-destructive'>{t('danger.dialogTitle')}</span>}
      description={t('danger.dialogDesc')}
      confirmLabel={t('danger.scheduleButton')}
      loadingLabel={t('danger.scheduling')}
      loading={submitting}
      error={error}
      requireText='DELETE'
      requireLabel={
        <>
          {t('danger.confirmLabel').split('DELETE')[0]}
          <span className='font-mono font-semibold'>DELETE</span>
          {t('danger.confirmLabel').split('DELETE')[1]}
        </>
      }
      onConfirm={() => void handleConfirm()}
    />
  );
}
