'use client';

import { useTranslation } from 'react-i18next';

import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';
import type { KnowledgeStatus } from '../api/types';
import { learningStateFor } from './learning-state';

export function LearningBadge({
  status,
  className
}: {
  status: KnowledgeStatus;
  className?: string;
}) {
  const { t } = useTranslation();
  const state = learningStateFor(status);
  if (state === 'learning') {
    return (
      <span
        className={cn(
          'text-primary-strong inline-flex shrink-0 items-center gap-1 text-dense',
          className
        )}
      >
        <Icons.spinner className='size-3 animate-spin' />
        {t('knowledge.learningBadge')}
      </span>
    );
  }
  if (state === 'failed') {
    return (
      <span
        className={cn(
          'text-destructive inline-flex shrink-0 items-center gap-1 text-dense',
          className
        )}
      >
        <Icons.alertCircle className='size-3' />
        {t('knowledge.learnedFailedBadge')}
      </span>
    );
  }
  if (state === 'ephemeral') {
    return (
      <span
        className={cn(
          'text-muted-foreground inline-flex shrink-0 items-center gap-1 text-dense',
          className
        )}
      >
        {t('knowledge.sessionBadge')}
      </span>
    );
  }
  return (
    <span
      className={cn(
        // Success green follows the established codebase idiom
        // (query-history, lineage, explorer metadata checks); no success
        // token exists in chainlake.css, so consistency wins here.
        'inline-flex shrink-0 items-center gap-1 text-dense text-emerald-600 dark:text-emerald-300',
        className
      )}
    >
      <Icons.check className='size-3' />
      {t('knowledge.learnedBadge')}
    </span>
  );
}
