'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Icons } from '@/components/icons';

/**
 * Placeholder for Organization Settings → Audit Log Drains (exporting
 * audit events to an external destination, e.g. a SIEM or log
 * aggregator). Distinct from the existing Audit Logs page (/audit —
 * OrganizationAuditLogCard), which shows events in-app; a "drain" is a
 * standing export, not a viewer, and needs its own destination/format
 * decisions before it can be built — out of scope for this nav
 * restructure per its own non-goals section.
 */
export function OrganizationAuditLogDrainsPlaceholder(): React.ReactElement {
  const { t } = useTranslation();
  return (
    <div className='border-border bg-card rounded-lg border p-8 text-center'>
      <Icons.inbox className='text-muted-foreground/50 mx-auto mb-3 size-10' stroke={1.5} />
      <h2 className='mb-1 text-body font-normal'>{t('orgSettings.auditDrainsComingSoon')}</h2>
      <p className='text-muted-foreground mx-auto max-w-md text-body leading-relaxed'>
        {t('orgSettings.auditDrainsHint')}
      </p>
    </div>
  );
}
