'use client';

import { Badge } from '@/components/ui/badge';
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';

import type { ModelSource } from '../api/types';

/**
 * Provenance badge for a model (or, in a later batch, a metric — the `source`
 * union is identical). Agent-created definitions use the accent `secondary`
 * treatment to tie them to the AI Agent visual language; manual definitions use
 * the neutral `outline` treatment so they stay quiet. Kept in the models
 * feature for now but written to be consumed by the future metrics feature too.
 */
export function ModelSourceBadge({
  source,
  className
}: {
  source: ModelSource;
  className?: string;
}) {
  if (source === 'manual') {
    return (
      <Badge variant='outline' className={cn('gap-1', className)}>
        <Icons.user className='size-3' />
        Manual
      </Badge>
    );
  }
  return (
    <Badge variant='secondary' className={cn('gap-1', className)}>
      <Icons.sparkles className='size-3' />
      Agent
    </Badge>
  );
}
