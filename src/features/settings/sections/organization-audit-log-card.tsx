'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { useIsActiveOrgAdmin } from '@/lib/auth/use-active-org-role';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { getOrgAuditLog, type OrgAuditLogEntry } from '@/features/organizations/org-admin-service';
import { userFacingError } from '@/lib/user-error';

export function OrganizationAuditLogCard() {
  const { t } = useTranslation();
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  const isOrgAdminHint = useIsActiveOrgAdmin();

  const [entries, setEntries] = React.useState<OrgAuditLogEntry[] | null>(null);
  const [scope, setScope] = React.useState<'org' | 'self' | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = React.useState(false);

  const refetch = React.useCallback(() => {
    if (!activeOrgId) return;
    setLoadError(null);
    setIsRefreshing(true);
    getOrgAuditLog(activeOrgId, { limit: 200 })
      .then((data) => {
        setEntries(data.entries);
        setScope(data.scope);
      })
      .catch((error) => {
        console.error('Failed to load organization audit log.', error);
        setEntries(null);
        setScope(null);
        setLoadError(userFacingError(error));
      })
      .finally(() => setIsRefreshing(false));
  }, [activeOrgId]);

  React.useEffect(() => {
    refetch();
  }, [refetch]);

  function formatDate(iso: string | undefined): string {
    if (!iso) return 'Unknown time';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return date.toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit'
    });
  }

  function formatShortDate(iso: string | undefined): string {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString(undefined, {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
  }

  const dateRangeLabel =
    entries && entries.length > 0
      ? `${formatShortDate(entries[entries.length - 1]?.creationDate)} – ${formatShortDate(entries[0]?.creationDate)}`
      : null;

  const scopeNote = scope === 'org' ? null : isOrgAdminHint ? null : t('auditLog.scopeNote');

  return (
    <div className='space-y-4'>
      {/* Filter bar — Supabase-style */}
      <div className='flex flex-wrap items-center gap-3'>
        {dateRangeLabel && (
          <div className='text-muted-foreground flex items-center gap-1.5 text-body'>
            <Icons.clock className='size-3.5 shrink-0' />
            <span>{dateRangeLabel}</span>
          </div>
        )}
        {entries !== null && (
          <span className='text-muted-foreground text-body'>
            {t('auditLog.viewingLogs', { count: entries.length })}
          </span>
        )}
        {scopeNote && <span className='text-muted-foreground text-body italic'>{scopeNote}</span>}
        <div className='flex-1' />
        <Button type='button' variant='outline' size='sm' onClick={refetch} disabled={isRefreshing}>
          {isRefreshing ? (
            <Icons.spinner className='mr-1.5 size-3.5 animate-spin' />
          ) : (
            <Icons.refresh className='mr-1.5 size-3.5' />
          )}
          {isRefreshing ? t('common.refreshing') : t('common.refresh')}
        </Button>
      </div>

      {loadError ? (
        <div className='border-destructive/30 bg-destructive/5 flex items-center justify-between rounded-lg border p-4'>
          <div>
            <p className='text-destructive text-sm font-medium'>{t('auditLog.errorOrg')}</p>
            <p className='text-muted-foreground text-body'>{loadError}</p>
          </div>
          <Button type='button' variant='outline' size='sm' onClick={refetch}>
            {t('common.retry')}
          </Button>
        </div>
      ) : entries === null ? (
        <p className='text-muted-foreground text-body'>{t('common.loading')}</p>
      ) : entries.length === 0 ? (
        <p className='text-muted-foreground text-body'>{t('auditLog.noEvents')}</p>
      ) : (
        <div className='border-border max-h-[40rem] overflow-y-auto rounded-lg border bg-card'>
          <table className='w-full text-body'>
            <thead className='text-muted-foreground sticky top-0 bg-card text-left text-sm font-medium uppercase'>
              <tr className='border-border border-b'>
                <th className='px-4 py-2.5'>{t('auditLog.colAction')}</th>
                <th className='px-4 py-2.5'>{t('auditLog.colTarget')}</th>
                <th className='px-4 py-2.5'>{t('auditLog.colActor')}</th>
                <th className='px-4 py-2.5 whitespace-nowrap'>{t('auditLog.colDate')}</th>
              </tr>
            </thead>
            <tbody className='divide-border divide-y'>
              {entries.map((entry, index) => (
                <tr
                  key={`${entry.sequence ?? index}-${entry.creationDate ?? index}`}
                  className='hover:bg-muted/40 transition-colors'
                >
                  <td className='px-4 py-3'>{entry.action}</td>
                  <td className='px-4 py-3'>
                    {entry.target ? (
                      <Badge variant='secondary' className='font-normal'>
                        {entry.target}
                      </Badge>
                    ) : (
                      <span className='text-muted-foreground'>—</span>
                    )}
                  </td>
                  <td className='text-muted-foreground px-4 py-3'>
                    {entry.editorDisplayName || entry.editorUserId || t('auditLog.system')}
                  </td>
                  <td className='text-muted-foreground px-4 py-3 whitespace-nowrap'>
                    {formatDate(entry.creationDate)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
