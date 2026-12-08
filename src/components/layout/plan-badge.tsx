'use client';

import { cn } from '@/lib/utils';

/**
 * Plan pill (FREE / PRO / TEAM ...). Uppercase micro-label: `text-dense`
 * (11px) per the DESIGN.md badge spec — the account trigger row is only
 * ~171px wide, so the pill stays compact while readable. Paid tiers get
 * the amber treatment. Colors are Tailwind palette tokens (see
 * plan-badge-tokens.test.ts — no color-function literals).
 */
export function PlanBadge({ plan, className }: { plan: string; className?: string }) {
  const upper = plan.toUpperCase();
  const isFree = upper === 'FREE';
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-full border px-1.5 py-0.5 text-dense font-medium whitespace-nowrap uppercase leading-none tracking-[0.07em]',
        isFree
          ? 'border-border text-muted-foreground'
          : 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300',
        className
      )}
    >
      {upper}
    </span>
  );
}
