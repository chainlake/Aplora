'use client';

import * as React from 'react';

export const TABLET_MIN_WIDTH = 768;
export const DESKTOP_MIN_WIDTH = 1024;

export type Breakpoint = 'phone' | 'tablet' | 'desktop';

function resolveBreakpoint(width: number): Breakpoint {
  if (width < TABLET_MIN_WIDTH) return 'phone';
  if (width < DESKTOP_MIN_WIDTH) return 'tablet';
  return 'desktop';
}

function getSnapshot(): Breakpoint {
  if (typeof window === 'undefined') return 'desktop';
  return resolveBreakpoint(window.innerWidth);
}

/**
 * Unified phone/tablet/desktop breakpoint hook for Batch 0 of the
 * tablet + phone responsive pass.
 *
 * - phone: <768px (same cut as `useIsMobile`)
 * - tablet: 768-1023px (Tier2 overlays, Rail icon-only)
 * - desktop: >=1024px (existing push layout, unchanged)
 *
 * The desktop cut sits at Tailwind's `lg` (1024): a 1024px viewport still
 * fits the full push chrome (200px expanded Rail + 270px Tier2 leaves
 * 554px for content; the default collapsed 48px Rail leaves 706px), so
 * small laptops and landscape tablets keep L1/L2 nav inline instead of
 * dropping into overlay drawers. Below 1024 the push columns would
 * squeeze content under ~550px, so tablet/phone keep the overlay rule.
 */
export function useBreakpoint(): {
  breakpoint: Breakpoint;
  isPhone: boolean;
  isTablet: boolean;
  isDesktop: boolean;
} {
  const [breakpoint, setBreakpoint] = React.useState<Breakpoint>(getSnapshot);

  React.useEffect(() => {
    const onResize = () => setBreakpoint(resolveBreakpoint(window.innerWidth));
    window.addEventListener('resize', onResize);
    onResize();
    return () => window.removeEventListener('resize', onResize);
  }, []);

  return {
    breakpoint,
    isPhone: breakpoint === 'phone',
    isTablet: breakpoint === 'tablet',
    isDesktop: breakpoint === 'desktop'
  };
}

/** True on touch-first devices — resize handles and hover peek are disabled. */
export function useIsCoarsePointer(): boolean {
  const [isCoarse, setIsCoarse] = React.useState(
    () => typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches
  );

  React.useEffect(() => {
    const mql = window.matchMedia('(pointer: coarse)');
    const onChange = (event: MediaQueryListEvent) => setIsCoarse(event.matches);
    mql.addEventListener('change', onChange);
    setIsCoarse(mql.matches);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  return isCoarse;
}
