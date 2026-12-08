/**
 * Vendored adaptation of the official assistant-ui `ComposerContext`
 * element (rail ring + hover breakdown). Adapted, not copied verbatim:
 * hardcoded English labels became i18n keys, fixed pixel text sizes became
 * `text-xs/sm` per DESIGN.md, and `red-500` became `text-destructive`.
 * Structure, ring math (85% warn threshold) and hover/focus behaviour are
 * unchanged so future upstream re-syncs stay mechanical.
 */
import type { ComponentProps, FC, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';

export interface ComposerUsage {
  system: number;
  tools: number;
  messages: number;
  total: number;
}

function pct(value: number, total: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(total) || total <= 0) return 0;
  return (value / total) * 100;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export const ComposerContext: FC<
  Omit<ComponentProps<'div'>, 'children'> & { usage: ComposerUsage; footer?: ReactNode }
> = ({ usage, footer, className, ...props }) => {
  const { t } = useTranslation();
  const used = usage.system + usage.tools + usage.messages;
  const fraction = usage.total === 0 ? 0 : used / usage.total;
  const warn = fraction > 0.85;
  const circumference = 2 * Math.PI * 6;
  const segments = [
    { label: t('agentV2.contextSystem'), value: usage.system, className: 'bg-foreground/25' },
    { label: t('agentV2.contextTools'), value: usage.tools, className: 'bg-foreground/45' },
    { label: t('agentV2.contextMessages'), value: usage.messages, className: 'bg-foreground/80' }
  ];

  return (
    <div data-slot='composer-context' className={cn('group/ctx relative', className)} {...props}>
      <div
        className={cn(
          'absolute end-0 bottom-full z-10 mb-2 flex w-60 origin-bottom-right flex-col gap-3 rounded-lg border border-border bg-popover p-4 shadow-md',
          'pointer-events-none scale-[0.97] opacity-0 transition-[opacity,scale] duration-200 motion-reduce:transition-none',
          'group-hover/ctx:pointer-events-auto group-hover/ctx:scale-100 group-hover/ctx:opacity-100',
          'group-focus-within/ctx:pointer-events-auto group-focus-within/ctx:scale-100 group-focus-within/ctx:opacity-100'
        )}
      >
        <div className='flex items-baseline justify-between'>
          <p className='text-sm font-medium'>{t('agentV2.contextUsage')}</p>
          <p
            className={cn(
              'font-mono text-xs tabular-nums',
              warn ? 'text-destructive' : 'text-muted-foreground'
            )}
          >
            {Math.round(fraction * 100)}%
          </p>
        </div>
        <div className='bg-muted flex h-[5px] w-full gap-px overflow-hidden rounded-full'>
          {segments.map((segment) => (
            <span
              key={segment.label}
              className={cn(
                'h-full transition-[width] duration-700 motion-reduce:transition-none',
                segment.className
              )}
              style={{ width: `${pct(segment.value, usage.total)}%` }}
            />
          ))}
        </div>
        <div className='flex flex-col gap-2'>
          {segments.map((segment) => (
            <div
              key={segment.label}
              className='text-muted-foreground flex items-center gap-2 text-xs'
            >
              <span aria-hidden className={cn('size-1.5 rounded-full', segment.className)} />
              <span className='flex-1'>{segment.label}</span>
              <span className='font-mono tabular-nums'>{segment.value}k</span>
            </div>
          ))}
        </div>
        <div className='bg-border/60 h-px' />
        <div className='text-muted-foreground flex items-center justify-between text-xs'>
          <span>{t('agentV2.contextTotal')}</span>
          <span className='font-mono tabular-nums'>
            {used}k / {usage.total}k
          </span>
        </div>
        {footer}
      </div>
      <button
        type='button'
        aria-label={t('agentV2.contextUsage')}
        className={cn(
          'text-muted-foreground hover:text-foreground flex size-7 items-center justify-center rounded-full transition-colors',
          warn && 'text-destructive hover:text-destructive'
        )}
      >
        <svg viewBox='0 0 16 16' className='size-4 -rotate-90' aria-hidden>
          <circle cx='8' cy='8' r='6' fill='none' strokeWidth='2.5' className='stroke-border' />
          <circle
            cx='8'
            cy='8'
            r='6'
            fill='none'
            strokeWidth='2.5'
            strokeLinecap='round'
            className='stroke-current transition-[stroke-dashoffset] duration-700 motion-reduce:transition-none'
            strokeDasharray={circumference}
            strokeDashoffset={circumference * (1 - clamp(fraction, 0, 1))}
          />
        </svg>
      </button>
    </div>
  );
};
