'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Icons } from '@/components/icons';

/**
 * Placeholder for Organization Settings → Legal Documents (DPAs, MSAs,
 * signed order forms, etc. associated with this organization). Empty by
 * design for now — Chainlake has no real customers or signed agreements
 * yet (all accounts are test accounts), so there is nothing to list; the
 * route exists so the Compliance group's structure is final.
 */
export function OrganizationDocumentsPlaceholder(): React.ReactElement {
  const { t } = useTranslation();
  return (
    <div className='border-border bg-card rounded-lg border p-8 text-center'>
      <Icons.page className='text-muted-foreground/50 mx-auto mb-3 size-10' stroke={1.5} />
      <h2 className='mb-1 text-body font-normal'>{t('orgSettings.noDocumentsYet')}</h2>
      <p className='text-muted-foreground mx-auto max-w-md text-body leading-relaxed'>
        {t('orgSettings.noDocumentsHint')}
      </p>
    </div>
  );
}
