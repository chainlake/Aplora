'use client';

import { useEffect, useRef } from 'react';
import { useTheme } from 'next-themes';
import {
  normalizeThemeCode,
  readSharedThemeCookie,
  writeSharedThemeCookie,
  type ThemeCode
} from '@/lib/theme-handoff';

/**
 * How often an already-open tab re-checks the shared cookie. The cookie is
 * the cross-origin bus (storage events and BroadcastChannel are same-origin
 * only), so a short poll is what makes an open tab follow a theme change
 * made on the other app without a reload.
 */
const POLL_INTERVAL_MS = 1000;

/**
 * Bidirectional theme handoff with the Zitadel login UI.
 *
 * Mounted once inside `ThemeProvider`. Owns both directions:
 *
 * - Adopt: whenever the shared cookie disagrees with the current theme, the
 *   cookie wins — unless it still holds our own last publish (a single cookie
 *   can't tell our echo from the other side's write, so the last published
 *   value is tracked in a ref). Runs on mount, on a short poll, and when the
 *   tab becomes visible.
 * - Publish: whenever the theme changes here, write it to the shared cookie.
 *   Covers all `setTheme` call sites (account menu, theme toggle, kbar)
 *   without touching them.
 *
 * Converges without oscillation: adopting records the adopted value as the
 * last publish, so both sides agree after one round.
 */
export function CrossAppThemeSync(): null {
  const { theme, setTheme } = useTheme();
  const themeRef = useRef<string | undefined>(theme);
  themeRef.current = theme;
  const lastPublishedRef = useRef<ThemeCode | null>(null);

  // Mount + change: adopt a foreign value, otherwise publish ours.
  useEffect(() => {
    if (!theme) return;
    const code = normalizeThemeCode(theme);
    const shared = readSharedThemeCookie();
    if (shared && shared !== code && shared !== lastPublishedRef.current) {
      setTheme(shared);
      lastPublishedRef.current = shared;
      return;
    }
    if (code) {
      writeSharedThemeCookie(code);
      lastPublishedRef.current = code;
    }
  }, [theme, setTheme]);

  // Liveness: poll + tab-visible reconcile with ref-fresh reads (no stale
  // closures — the theme ref is updated every render).
  useEffect(() => {
    const reconcile = (): void => {
      const latest = readSharedThemeCookie();
      if (!latest) return;
      if (latest === normalizeThemeCode(themeRef.current)) return;
      if (latest === lastPublishedRef.current) return;
      setTheme(latest);
      lastPublishedRef.current = latest;
      writeSharedThemeCookie(latest);
    };

    const timer = window.setInterval(reconcile, POLL_INTERVAL_MS);
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') reconcile();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [setTheme]);

  return null;
}
