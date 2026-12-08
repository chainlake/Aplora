'use client';

// Refresh schedule control (Phase 4): dashboard-scope interval schedules.
// Shows cadence + last/next run in the dashboard header; the dialog creates,
// edits (interval, enabled) or deletes the schedule. Per-chart schedules and
// semantic recompile bindings are API-ready but have no console UI yet.

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';

import {
  createRefreshSchedule,
  deleteRefreshSchedule,
  listRefreshSchedules,
  updateRefreshSchedule
} from '../api/service';
import type { RefreshSchedule } from '../api/types';
import { userFacingError } from '@/lib/user-error';

const INTERVAL_PRESETS = [900, 1800, 3600, 21600, 43200, 86400, 604800] as const;

function formatInterval(
  seconds: number,
  t: (key: string, opts?: Record<string, unknown>) => string
): string {
  if (seconds < 3600)
    return t('dashboard.refreshEveryMinutes', { count: Math.round(seconds / 60) });
  if (seconds < 86400)
    return t('dashboard.refreshEveryHours', { count: Math.round(seconds / 3600) });
  return t('dashboard.refreshEveryDays', { count: Math.round(seconds / 86400) });
}

function formatTime(iso: string | null, t: (key: string) => string): string {
  if (!iso) return t('dashboard.refreshNever');
  return new Date(iso).toLocaleString();
}

export function RefreshScheduleControl({ dashboardId }: { dashboardId: string }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [open, setOpen] = React.useState(false);
  const [confirmDelete, setConfirmDelete] = React.useState(false);

  const schedulesQuery = useQuery({
    queryKey: ['dashboards', 'refresh-schedules', dashboardId],
    queryFn: () => listRefreshSchedules(dashboardId),
    staleTime: 30_000
  });
  const schedule = (schedulesQuery.data ?? []).find((s) => s.chartId === null) ?? null;

  const [intervalSeconds, setIntervalSeconds] = React.useState<number>(3600);
  const [enabled, setEnabled] = React.useState(true);

  React.useEffect(() => {
    if (!open) return;
    setConfirmDelete(false);
    if (schedule) {
      setIntervalSeconds(schedule.intervalSeconds);
      setEnabled(schedule.enabled);
    } else {
      setIntervalSeconds(3600);
      setEnabled(true);
    }
  }, [open, schedule]);

  const invalidate = () =>
    void queryClient.invalidateQueries({
      queryKey: ['dashboards', 'refresh-schedules', dashboardId]
    });

  const saveMutation = useMutation({
    mutationFn: () =>
      schedule
        ? updateRefreshSchedule(dashboardId, schedule.id, { intervalSeconds, enabled })
        : createRefreshSchedule(dashboardId, { intervalSeconds, enabled }),
    onSuccess: () => {
      toast.success(
        t(schedule ? 'dashboard.refreshScheduleUpdated' : 'dashboard.refreshScheduleCreated')
      );
      invalidate();
      setOpen(false);
    },
    onError: (error) => {
      toast.error(userFacingError(error, t('dashboard.refreshScheduleFailed')));
    }
  });

  const deleteMutation = useMutation({
    mutationFn: () => {
      if (!schedule) throw new Error('No schedule');
      return deleteRefreshSchedule(dashboardId, schedule.id);
    },
    onSuccess: () => {
      toast.success(t('dashboard.refreshScheduleDeleted'));
      invalidate();
      setOpen(false);
    },
    onError: (error) => {
      toast.error(userFacingError(error, t('dashboard.refreshScheduleFailed')));
    }
  });

  return (
    <>
      <div className='flex min-w-0 items-center gap-2'>
        <Icons.refresh className='text-muted-foreground size-3.5 shrink-0' />
        {schedulesQuery.isLoading ? (
          <span className='text-muted-foreground text-xs'>{t('common.loading')}</span>
        ) : schedule ? (
          <span
            className='text-muted-foreground truncate text-xs'
            title={t('dashboard.refreshScheduleTitle')}
          >
            {formatInterval(schedule.intervalSeconds, t)}
            {' · '}
            {t('dashboard.refreshLastRun', { time: formatTime(schedule.lastRunAt, t) })}
            {schedule.enabled
              ? ` · ${t('dashboard.refreshNextRun', { time: formatTime(schedule.nextRunAt, t) })}`
              : ` · ${t('dashboard.refreshPaused')}`}
            {schedule.failureCount > 0 && (
              <span className='text-destructive'>
                {' · '}
                {t('dashboard.refreshFailures', { count: schedule.failureCount })}
              </span>
            )}
          </span>
        ) : (
          <span className='text-muted-foreground text-xs'>
            {t('dashboard.refreshScheduleNone')}
          </span>
        )}
        <Button
          type='button'
          variant='ghost'
          size='sm'
          className='h-6 cursor-pointer px-2 text-xs'
          onClick={() => setOpen(true)}
        >
          {schedule ? t('dashboard.refreshManage') : t('dashboard.refreshScheduleSet')}
        </Button>
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className='max-w-md'>
          <DialogHeader>
            <DialogTitle>{t('dashboard.refreshScheduleTitle')}</DialogTitle>
            <DialogDescription>{t('dashboard.refreshScheduleDesc')}</DialogDescription>
          </DialogHeader>
          <div className='space-y-4'>
            <div className='space-y-2'>
              <Label htmlFor='refresh-interval'>{t('dashboard.refreshInterval')}</Label>
              <Select
                value={String(intervalSeconds)}
                onValueChange={(value) => setIntervalSeconds(Number(value))}
              >
                <SelectTrigger id='refresh-interval' className='font-mono text-xs'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {INTERVAL_PRESETS.map((seconds) => (
                    <SelectItem key={seconds} value={String(seconds)}>
                      {formatInterval(seconds, t)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className='flex items-center justify-between gap-4'>
              <Label htmlFor='refresh-enabled'>{t('dashboard.refreshEnabled')}</Label>
              <Switch id='refresh-enabled' checked={enabled} onCheckedChange={setEnabled} />
            </div>
            {schedule?.lastStatus === 'failed' && (
              <p className='text-destructive text-xs'>
                {t('dashboard.refreshLastFailed', { count: schedule.failureCount })}
              </p>
            )}
            {confirmDelete ? (
              <div className='rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm'>
                <p className='mb-2'>{t('dashboard.refreshDeleteConfirm')}</p>
                <div className='flex gap-2'>
                  <Button
                    type='button'
                    variant='destructive'
                    size='sm'
                    onClick={() => deleteMutation.mutate()}
                    disabled={deleteMutation.isPending}
                  >
                    {deleteMutation.isPending ? (
                      <Icons.spinner className='size-3.5 animate-spin' />
                    ) : null}
                    {t('dashboard.delete')}
                  </Button>
                  <Button
                    type='button'
                    variant='outline'
                    size='sm'
                    onClick={() => setConfirmDelete(false)}
                  >
                    {t('common.cancel')}
                  </Button>
                </div>
              </div>
            ) : (
              schedule && (
                <button
                  type='button'
                  onClick={() => setConfirmDelete(true)}
                  className={cn(
                    'text-destructive hover:text-destructive/80 cursor-pointer text-xs underline underline-offset-2'
                  )}
                >
                  {t('dashboard.refreshScheduleDelete')}
                </button>
              )
            )}
          </div>
          <DialogFooter>
            <Button type='button' variant='outline' onClick={() => setOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type='button'
              onClick={() => saveMutation.mutate()}
              disabled={saveMutation.isPending}
              isLoading={saveMutation.isPending}
            >
              {t('common.saveChanges')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
