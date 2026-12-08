'use client';

import { useTranslation } from 'react-i18next';
import { useMessageTiming } from '@assistant-ui/react';

import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { FC } from 'react';

function formatTimingMs(ms: number | undefined): string {
  if (ms === undefined) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(2)}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds % 60);
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

/**
 * Streaming stats badge (official assistant-ui registry pattern): total time
 * as a quiet badge in the action bar, full breakdown on hover (first token /
 * total / speed / chunks). Reads the client-measured timing the runtime
 * attaches on settle (`ThreadMessageLike.metadata.timing`) — renders nothing
 * until the stream completes, so history turns without timing stay clean.
 */
export const MessageTimingBadge: FC<{ className?: string; side?: 'top' | 'bottom' }> = ({
  className,
  side = 'bottom'
}) => {
  const { t } = useTranslation();
  const timing = useMessageTiming();
  if (timing?.totalStreamTime === undefined) return null;

  return (
    // delay={0}: this is a data card, not a hint tooltip — it must open the
    // instant the pointer lands, without the usual tooltip grace delay.
    <Tooltip delay={0}>
      <TooltipTrigger
        render={
          <button
            type='button'
            data-slot='message-timing-trigger'
            aria-label={t('agent.timingDetails', { defaultValue: 'Message timing' })}
            className={cn(
              // h-6 matches the icon buttons in the same action bar row.
              'text-muted-foreground hover:bg-accent hover:text-accent-foreground flex h-6 cursor-pointer items-center rounded-md px-2 font-mono text-xs tabular-nums transition-colors',
              className
            )}
          />
        }
      >
        {formatTimingMs(timing.totalStreamTime)}
      </TooltipTrigger>
      {/* White card like the model-picker hover detail — not the default
          dark tooltip bubble. tailwind-merge lets these win over the base. */}
      <TooltipContent
        side={side}
        sideOffset={8}
        data-slot='message-timing-popover'
        className='bg-popover text-popover-foreground border px-3 py-2'
      >
        <div className='grid min-w-35 gap-1.5 text-xs'>
          {timing.firstTokenTime !== undefined && (
            <div className='flex items-center justify-between gap-4'>
              <span className='text-muted-foreground'>{t('agent.timingFirstToken')}</span>
              <span className='font-mono tabular-nums'>
                {formatTimingMs(timing.firstTokenTime)}
              </span>
            </div>
          )}
          <div className='flex items-center justify-between gap-4'>
            <span className='text-muted-foreground'>{t('agent.timingTotal')}</span>
            <span className='font-mono tabular-nums'>{formatTimingMs(timing.totalStreamTime)}</span>
          </div>
          {timing.tokensPerSecond !== undefined && (
            <div className='flex items-center justify-between gap-4'>
              <span className='text-muted-foreground'>{t('agent.timingSpeed')}</span>
              <span className='font-mono tabular-nums'>
                {timing.tokensPerSecond.toFixed(1)} {t('agent.timingPerSecond')}
              </span>
            </div>
          )}
        </div>
      </TooltipContent>
    </Tooltip>
  );
};
