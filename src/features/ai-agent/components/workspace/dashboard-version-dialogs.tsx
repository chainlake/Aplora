'use client';

// Batch 4 version UI: publish dialog + version-history dialog (view + rollback).
import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Icons } from '@/components/icons';
import {
  listDashboardVersions,
  publishDashboard,
  rollbackDashboard,
  type DashboardVersionInfo
} from '@/features/dashboards/api/service';
import { DashboardV2Renderer } from '../../dashboard/dashboard-v2-renderer';
import { DashboardSpecV2Schema } from '../../dashboard/spec-v2';
import { userFacingError } from '@/lib/user-error';

function formatWhen(value: string): string {
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return value;
  return new Date(time).toLocaleString();
}

export function PublishDialog({
  open,
  onOpenChange,
  dashboardId,
  onPublished
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  dashboardId: string;
  onPublished: () => void;
}) {
  const { t } = useTranslation();
  const [note, setNote] = React.useState('');
  const [publishing, setPublishing] = React.useState(false);
  const handlePublish = async () => {
    if (publishing) return;
    setPublishing(true);
    try {
      const result = await publishDashboard(dashboardId, note.trim() || undefined);
      toast.success(t('dashboard.publishSuccess', { version: result.versionNo }));
      setNote('');
      onOpenChange(false);
      onPublished();
    } catch (error) {
      toast.error(userFacingError(error, t('dashboard.publishFailed')));
    } finally {
      setPublishing(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-w-md'>
        <DialogHeader>
          <DialogTitle>{t('dashboard.publishTitle')}</DialogTitle>
          <DialogDescription>{t('dashboard.publishDesc')}</DialogDescription>
        </DialogHeader>
        <div className='flex min-w-0 flex-col gap-1.5'>
          <Label htmlFor='v2-publish-note'>{t('dashboard.publishNoteLabel')}</Label>
          <Input
            id='v2-publish-note'
            value={note}
            maxLength={500}
            placeholder={t('dashboard.publishNotePlaceholder')}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229)
                void handlePublish();
            }}
          />
        </div>
        <DialogFooter>
          <Button type='button' variant='outline' onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button type='button' disabled={publishing} onClick={() => void handlePublish()}>
            {publishing ? <Icons.spinner className='size-3.5 animate-spin' /> : null}
            {t('dashboard.publish')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function VersionRow({
  version,
  workspaceId,
  dashboardId,
  onRolledBack
}: {
  version: DashboardVersionInfo;
  workspaceId: string;
  dashboardId: string;
  onRolledBack: () => void;
}) {
  const { t } = useTranslation();
  const [viewing, setViewing] = React.useState(false);
  const [confirming, setConfirming] = React.useState(false);
  const [rollingBack, setRollingBack] = React.useState(false);
  const parsed = DashboardSpecV2Schema.safeParse(version.spec);
  const handleRollback = async () => {
    if (rollingBack) return;
    setRollingBack(true);
    try {
      const result = await rollbackDashboard(dashboardId, version.versionNo);
      toast.success(t('dashboard.rollbackSuccess', { version: result.versionNo }));
      onRolledBack();
    } catch (error) {
      toast.error(userFacingError(error, t('dashboard.rollbackFailed')));
    } finally {
      setRollingBack(false);
    }
  };
  return (
    <div className='min-w-0 rounded-lg border border-border px-3 py-2'>
      <div className='flex min-w-0 items-center gap-2'>
        <span className='shrink-0 text-xs font-medium'>
          {t('dashboard.versionNo', { version: version.versionNo })}
        </span>
        {version.isCurrent ? (
          <Badge variant='secondary' className='shrink-0 text-xs'>
            {t('dashboard.versionCurrent')}
          </Badge>
        ) : null}
        <span className='text-muted-foreground min-w-0 flex-1 truncate text-dense'>
          {version.note || formatWhen(version.createdAt)}
        </span>
        {parsed.success ? (
          <Button
            type='button'
            size='sm'
            variant='ghost'
            className='h-7 shrink-0 px-2 text-xs'
            onClick={() => setViewing((v) => !v)}
          >
            {viewing ? t('dashboard.hideVersion') : t('dashboard.viewVersion')}
          </Button>
        ) : null}
        {!version.isCurrent && !confirming ? (
          <Button
            type='button'
            size='sm'
            variant='ghost'
            className='text-muted-foreground hover:text-foreground h-7 shrink-0 px-2 text-xs'
            onClick={() => setConfirming(true)}
          >
            {t('dashboard.rollback')}
          </Button>
        ) : null}
      </div>
      {viewing && parsed.success ? (
        <div className='bg-muted/60 mt-2 min-w-0 rounded-lg px-3 py-2'>
          <DashboardV2Renderer spec={parsed.data} workspaceId={workspaceId} showTitle={false} />
        </div>
      ) : null}
      {confirming ? (
        <div className='mt-2 flex min-w-0 flex-wrap items-center gap-2'>
          <span className='text-muted-foreground min-w-0 flex-1 text-dense'>
            {t('dashboard.rollbackConfirm', { version: version.versionNo })}
          </span>
          <Button
            type='button'
            size='sm'
            variant='outline'
            className='h-7 shrink-0 px-2 text-xs'
            onClick={() => setConfirming(false)}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type='button'
            size='sm'
            className='h-7 shrink-0 px-2 text-xs'
            disabled={rollingBack}
            onClick={() => void handleRollback()}
          >
            {rollingBack ? <Icons.spinner className='size-3.5 animate-spin' /> : null}
            {t('dashboard.rollback')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function VersionsDialog({
  open,
  onOpenChange,
  workspaceId,
  dashboardId,
  onChanged
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string;
  dashboardId: string;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const versions = useQuery({
    queryKey: ['dashboards', 'versions', workspaceId, dashboardId],
    queryFn: () => listDashboardVersions(dashboardId),
    enabled: open,
    staleTime: 10 * 1000,
    retry: false
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-w-2xl'>
        <DialogHeader>
          <DialogTitle>{t('dashboard.versionsTitle')}</DialogTitle>
          <DialogDescription>{t('dashboard.versionsDesc')}</DialogDescription>
        </DialogHeader>
        {versions.isLoading ? (
          <p className='text-muted-foreground py-6 text-center text-xs'>
            {t('dashboard.loadingChart')}
          </p>
        ) : versions.isError ? (
          <p className='text-muted-foreground py-6 text-center text-xs'>
            {userFacingError(versions.error, t('dashboard.refreshFailed'))}
          </p>
        ) : (versions.data ?? []).length === 0 ? (
          <p className='text-muted-foreground py-6 text-center text-xs'>
            {t('dashboard.noVersionsYet')}
          </p>
        ) : (
          <div className='flex max-h-[60vh] min-w-0 flex-col gap-2 overflow-auto'>
            {(versions.data ?? []).map((version) => (
              <VersionRow
                key={version.id}
                version={version}
                workspaceId={workspaceId}
                dashboardId={dashboardId}
                onRolledBack={onChanged}
              />
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
