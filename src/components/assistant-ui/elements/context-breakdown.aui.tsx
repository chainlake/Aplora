/**
 * Vendored adaptation of the official assistant-ui `ContextBreakdown`
 * element (segmented bar + legend + headroom with accessible meter roles).
 * Adapted, not copied verbatim: labels come from the caller (already
 * translated), fixed pixel text sizes became `text-xs`, the amber over-limit
 * tint became `text-destructive`, and `rounded-2xl` became `rounded-lg`
 * per DESIGN.md. Structure and math are unchanged.
 */
import type { ComponentProps, FC } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';

export interface ContextSegment {
  label: string;
  tokens: number;
  tint: string;
}

function pct(value: number, total: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(total) || total <= 0) return 0;
  return (value / total) * 100;
}

function announced(width: number): number {
  return Math.round(width);
}

const fmt = (n: number): string => n.toLocaleString();

export const ContextBreakdown: FC<
  Omit<ComponentProps<'div'>, 'children' | 'segments' | 'limit'> & {
    segments: readonly ContextSegment[];
    limit: number;
  }
> = ({ segments, limit, className, ...props }) => {
  const { t } = useTranslation();
  const used = segments.reduce((sum, segment) => sum + segment.tokens, 0);
  const pressure = limit === 0 ? 0 : used / limit;
  const share = (tokens: number): number => pct(tokens, limit);

  return (
    <div
      data-slot='context-breakdown'
      className={cn('flex w-full flex-col gap-3', className)}
      {...props}
    >
      <div className='bg-muted flex h-2 w-full overflow-hidden rounded-full'>
        {segments.map((segment) => {
          const width = share(segment.tokens);
          if (announced(width) === 0) return null;
          return (
            <span
              key={segment.label}
              role='meter'
              aria-label={segment.label}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={announced(width)}
              aria-valuetext={`${fmt(segment.tokens)} of ${fmt(limit)}`}
              className={cn(
                'h-full transition-[width] duration-500 ease-out motion-reduce:transition-none',
                segment.tint
              )}
              style={{ width: `${width}%` }}
            />
          );
        })}
      </div>

      <div className='flex flex-col gap-1.5'>
        {segments.map((segment) => (
          <div key={segment.label} className='flex items-center gap-2'>
            <span aria-hidden className={cn('size-2 shrink-0 rounded-full', segment.tint)} />
            <span className='text-foreground/70 min-w-0 flex-1 truncate text-xs'>
              {segment.label}
            </span>
            <span className='font-mono text-muted-foreground shrink-0 tabular-nums text-xs'>
              {fmt(segment.tokens)}
            </span>
          </div>
        ))}
        <div className='flex items-center gap-2'>
          <span aria-hidden className='bg-foreground/10 size-2 shrink-0 rounded-full' />
          <span className='text-muted-foreground min-w-0 flex-1 truncate text-xs'>
            {t('agentV2.contextHeadroom')}
          </span>
          <span className='font-mono text-muted-foreground shrink-0 tabular-nums text-xs'>
            {fmt(Math.max(0, limit - used))}
          </span>
        </div>
      </div>
    </div>
  );
};
