import { getSharedCookieParentDomain } from './i18n';

/**
 * Cross-app theme handoff cookie shared with the Zitadel login UI.
 *
 * Both apps use `next-themes` with the same `light|dark|system` vocabulary
 * but isolated storage (console: localStorage `theme`; login:
 * localStorage `cp-theme` on the auth domain). This JS-readable,
 * parent-domain-scoped cookie (`Domain=example.com`) lets each side
 * publish/subscribe the latest theme choice. Payload is only a theme name.
 */
// NOTE: cookie name is a wire contract with the login UI (already set in
// users' browsers) — keep the legacy prefix when renaming the product.
export const SHARED_THEME_COOKIE_NAME = 'chainlake-theme';

export type ThemeCode = 'light' | 'dark' | 'system';

/** Normalize an arbitrary value to a theme code; null when unmappable. */
export function normalizeThemeCode(value: string | null | undefined): ThemeCode | null {
  const normalized = value?.trim().toLowerCase();
  if (normalized === 'light' || normalized === 'dark' || normalized === 'system') {
    return normalized;
  }
  return null;
}

/** Latest theme published by the sibling app, if any. */
export function readSharedThemeCookie(): ThemeCode | null {
  try {
    if (typeof document === 'undefined') return null;
    const pair = document.cookie
      .split(';')
      .map((part) => part.trim().split('='))
      .find(([name]) => name === SHARED_THEME_COOKIE_NAME);
    const raw = pair?.[1] ? decodeURIComponent(pair[1]) : null;
    return normalizeThemeCode(raw);
  } catch {
    return null;
  }
}

/** Publish a theme choice for the sibling app to pick up. Never throws. */
export function writeSharedThemeCookie(code: ThemeCode): void {
  try {
    const domain = getSharedCookieParentDomain();
    const parts = [
      `${SHARED_THEME_COOKIE_NAME}=${encodeURIComponent(code)}`,
      'Path=/',
      'Max-Age=31536000',
      'SameSite=Lax'
    ];
    if (domain) parts.push(`Domain=${domain}`);
    if (window.location.protocol === 'https:') parts.push('Secure');
    document.cookie = parts.join('; ');
  } catch {
    /* cookie unavailable — per-app storage still persists the choice */
  }
}
