'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { technicalDetail, userFacingError } from '@/lib/user-error';

export interface ErrorStateProps {
  error: unknown;
  /** Localized headline; defaults to a generic "Something went wrong". */
  title?: React.ReactNode;
  /** Localized explanation; defaults to the sanitized error message. */
  description?: React.ReactNode;
  /** Shows a Retry button when provided (usually `query.refetch`). */
  onRetry?: () => void;
  retryLabel?: string;
  /** Borderless inline variant for sidebars, cards and form rows. */
  compact?: boolean;
  className?: string;
}

/**
 * The single user-facing error surface (DESIGN §5): localized headline,
 * actionable explanation, optional Retry, and the raw transport message
 * folded into "Technical details" so it can never lead the UI.
 */
export function ErrorState({
  error,
  title,
  description,
  onRetry,
  retryLabel,
  compact = false,
  className
}: ErrorStateProps) {
  const { t } = useTranslation();
  const detail = technicalDetail(error);
  const message = description ?? userFacingError(error);
  const showDetails = Boolean(detail) && detail !== message;

  return (
    <div
      role='alert'
      className={cn(
        'text-destructive text-sm',
        !compact && 'border-destructive/30 bg-destructive/5 rounded-lg border p-4',
        className
      )}
    >
      <div className='flex items-start gap-2'>
        <Icons.alertCircle className='mt-0.5 size-4 shrink-0' aria-hidden='true' />
        <div className='min-w-0 flex-1 space-y-1'>
          <p className='font-medium'>{title ?? t('common.errorTitle')}</p>
          <p className='text-muted-foreground text-xs break-words'>{message}</p>
          {onRetry ? (
            <Button variant='outline' size='sm' className='mt-1' onClick={onRetry}>
              <Icons.refresh className='size-3.5' aria-hidden='true' />
              {retryLabel ?? t('common.retry')}
            </Button>
          ) : null}
          {showDetails ? (
            <details className='text-muted-foreground text-xs'>
              <summary className='cursor-pointer select-none'>
                {t('common.technicalDetails')}
              </summary>
              <pre className='bg-muted/60 mt-1 max-h-40 overflow-auto rounded-sm p-2 font-mono text-dense break-words whitespace-pre-wrap'>
                {detail}
              </pre>
            </details>
          ) : null}
        </div>
      </div>
    </div>
  );
}
