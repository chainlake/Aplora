'use client';

import { cn } from '@/lib/utils';
import { VendorBadge } from './vendor-badge';
import { HAND_DRAWN, HAND_DRAWN_SECONDARY_HEX, SIMPLE_ICONS } from './vendor-logo-data';

/**
 * Brand mark for a connector `db_type`. Decorative — cards render the type
 * name as text next to it, so the svg is always `aria-hidden`.
 */
export function DbVendorLogo({ dbType, className }: { dbType: string; className?: string }) {
  const key = dbType.trim().toLowerCase();
  const simple = SIMPLE_ICONS[key];
  if (simple) {
    return (
      <svg viewBox='0 0 24 24' aria-hidden='true' className={cn('size-8 shrink-0', className)}>
        <path fill={`#${simple.hex}`} d={simple.path} />
      </svg>
    );
  }
  const hand = HAND_DRAWN[key];
  if (hand) {
    const secondary = HAND_DRAWN_SECONDARY_HEX[key];
    return (
      <svg viewBox='0 0 24 24' aria-hidden='true' className={cn('size-8 shrink-0', className)}>
        {hand.paths.map((d, index) => (
          <path key={index} fill={index === 1 && secondary ? secondary : hand.hex} d={d} />
        ))}
      </svg>
    );
  }
  return <VendorBadge dbType={dbType} className={className} />;
}
