import i18n, { type InitOptions } from 'i18next';
import { initReactI18next } from 'react-i18next';
import LanguageDetector from 'i18next-browser-languagedetector';

import zh from '@/locales/zh.json';

export const SUPPORTED_LANGUAGES = [
  { code: 'en', label: 'English' },
  { code: 'zh', label: '简体中文' }
] as const;

export type LanguageCode = (typeof SUPPORTED_LANGUAGES)[number]['code'];

/**
 * Cross-app locale handoff cookie shared with the login UI.
 *
 * The login page lives on the auth subdomain (e.g.
 * `auth.example.com`, httpOnly `NEXT_LOCALE`, host-only) while this app
 * keeps `chainlake:language` in localStorage — neither is visible to the
 * other origin. This second cookie is deliberately readable from JS
 * (`httpOnly: false`) and scoped to the parent domain (e.g.
 * `Domain=example.com`) so both apps can publish/subscribe the user's
 * latest language choice. It carries only a language tag — no identity.
 */
// NOTE: cookie name is a wire contract shared with the login UI and already
// set in users' browsers — keep the `chainlake-` prefix when renaming the
// product, or every existing visitor silently loses their shared preference.
export const SHARED_LOCALE_COOKIE_NAME = 'chainlake-locale';

/**
 * Normalize an arbitrary locale tag (e.g. from the login UI, which supports
 * more languages than this app) to a console language. Returns null when the
 * value can't be mapped, so callers keep their current language instead of
 * falling back blindly.
 */
export function normalizeLanguageCode(value: string | null | undefined): LanguageCode | null {
  const normalized = value?.trim().toLowerCase();
  if (normalized === 'en' || normalized === 'zh') return normalized;
  if (!normalized) return null;
  if (normalized.startsWith('zh')) return 'zh';
  if (normalized.startsWith('en')) return 'en';
  return null;
}

/** Current UI language, normalized — used for outbound OIDC `ui_locales`. */
export function getCurrentLanguageCode(): LanguageCode {
  try {
    return normalizeLanguageCode(i18n.language) ?? 'en';
  } catch {
    return 'en';
  }
}

/** Latest language published by the sibling app, if any. */
export function readSharedLocaleCookie(): LanguageCode | null {
  try {
    if (typeof document === 'undefined') return null;
    const pair = document.cookie
      .split(';')
      .map((part) => part.trim().split('='))
      .find(([name]) => name === SHARED_LOCALE_COOKIE_NAME);
    const raw = pair?.[1] ? decodeURIComponent(pair[1]) : null;
    return normalizeLanguageCode(raw);
  } catch {
    return null;
  }
}

export function getSharedCookieParentDomain(): string | null {
  try {
    const host = window.location.hostname.toLowerCase();
    // Share the cookie across subdomains of the deployed parent domain
    // (e.g. `app.example.com` + `auth.example.com` share `example.com`).
    // IP hosts, localhost, and single-label names stay host-only
    // (still readable same-origin).
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host === 'localhost' || !host.includes('.')) {
      return null;
    }
    const parts = host.split('.');
    if (parts.length < 2) return null;
    return parts.slice(-2).join('.');
  } catch {
    /* window unavailable — no domain */
  }
  return null;
}

/** Publish a language choice for the sibling app to pick up. Never throws. */
export function writeSharedLocaleCookie(code: LanguageCode): void {
  try {
    const domain = getSharedCookieParentDomain();
    const parts = [
      `${SHARED_LOCALE_COOKIE_NAME}=${encodeURIComponent(code)}`,
      'Path=/',
      'Max-Age=31536000',
      'SameSite=Lax'
    ];
    if (domain) parts.push(`Domain=${domain}`);
    if (window.location.protocol === 'https:') parts.push('Secure');
    document.cookie = parts.join('; ');
  } catch {
    /* cookie unavailable — localStorage still persists the choice */
  }
}

/**
 * Chinese is inlined (the team's primary UI language); English loads on
 * demand so `en.json` (~72KB raw) leaves the critical path. Resolution
 * mirrors LanguageDetector's own order (localStorage, then navigator) so
 * the pinned `lng` below always matches what the detector would pick —
 * no language flash, no mismatch.
 */
function detectInitialLanguage(): LanguageCode {
  // Freshest cross-app signal first: the login page publishes every language
  // change here, so a choice made on the auth subdomain during the previous
  // visit wins over this app's own stored value.
  const shared = typeof document === 'undefined' ? null : readSharedLocaleCookie();
  if (shared) return shared;
  try {
    const stored = window.localStorage.getItem('chainlake:language');
    if (stored === 'en' || stored === 'zh') return stored;
  } catch {
    /* storage unavailable — fall through to navigator */
  }
  try {
    if (window.navigator.language?.toLowerCase().startsWith('zh')) return 'zh';
  } catch {
    /* navigator unavailable — fall through to default */
  }
  return 'en';
}

const initialLng = typeof window === 'undefined' ? 'zh' : detectInitialLanguage();

const resources: Record<string, { translation: Record<string, unknown> }> = {
  zh: { translation: zh }
};

if (initialLng === 'en') {
  // Top-level await: English-first visitors wait one small request before
  // first paint (they're overwhelmingly on fast networks); everyone else
  // pays nothing. Keeping `en` out of the static graph is the whole point.
  const enModule = await import('@/locales/en.json');
  resources.en = { translation: enModule.default };
}

i18n
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    resources: resources as unknown as InitOptions['resources'],
    lng: initialLng,
    fallbackLng: 'en',
    supportedLngs: ['en', 'zh'],
    detection: {
      order: ['localStorage', 'navigator'],
      lookupLocalStorage: 'chainlake:language',
      caches: ['localStorage']
    },
    interpolation: {
      escapeValue: false
    }
  });

let englishLoaded = initialLng === 'en';

async function ensureEnglish(): Promise<void> {
  if (englishLoaded) return;
  const enModule = await import('@/locales/en.json');
  i18n.addResourceBundle('en', 'translation', enModule.default, true, true);
  englishLoaded = true;
}

/**
 * Language switch entry point for UI callers (replaces bare
 * `i18n.changeLanguage`). Guarantees the English bundle is present before
 * switching to it, so switching to English never renders raw keys.
 * Also publishes the choice to the shared cookie for the login UI.
 */
/**
 * Language the user picked themselves (account menu, or the hosted login
 * page's own switcher). Distinct from the *detected* language: detection
 * follows the browser (navigator.language / Accept-Language), while only an
 * explicit pick should be forced onto the next authorization request.
 *
 * Why it matters: sending `ui_locales` on every sign-in overrides the login
 * page's own browser detection. Chrome's `navigator.language` and the
 * `Accept-Language` header can disagree (Windows display language vs.
 * preferred web content language), which made the login page render one
 * language on the first hop and another after a refresh. Omitting the
 * parameter when there is no explicit choice keeps both hops on the same
 * (browser-derived) language.
 */
const EXPLICIT_LANGUAGE_STORAGE_KEY = 'chainlake:language:explicit';

/** The user's own language pick, or null when it was never made. */
export function getExplicitLanguageChoice(): LanguageCode | null {
  try {
    return normalizeLanguageCode(window.localStorage.getItem(EXPLICIT_LANGUAGE_STORAGE_KEY));
  } catch {
    return null;
  }
}

function markLanguageExplicit(code: LanguageCode): void {
  try {
    window.localStorage.setItem(EXPLICIT_LANGUAGE_STORAGE_KEY, code);
  } catch {
    /* storage unavailable — the choice still applies for this page view */
  }
}

/**
 * Language switch entry point for UI callers (replaces bare
 * `i18n.changeLanguage`). Guarantees the English bundle is present before
 * switching to it, so switching to English never renders raw keys.
 * Also publishes the choice to the shared cookie for the login UI.
 *
 * `explicit` marks the change as a deliberate user pick, which makes the
 * next authorization request carry `ui_locales` (see
 * `getExplicitLanguageChoice`). Automated adoption (shared cookie after
 * login) passes it too: the value originated from a human decision.
 */
export async function setLanguage(
  code: LanguageCode,
  options?: { explicit?: boolean }
): Promise<void> {
  if (code === 'en') await ensureEnglish();
  await i18n.changeLanguage(code);
  writeSharedLocaleCookie(code);
  if (options?.explicit) markLanguageExplicit(code);
}

/**
 * Post-login handoff: adopt the language the user last picked on the login
 * page (if different). Called once after the OIDC callback, before the
 * first app paint. Returns true when the language changed.
 */
export async function syncLanguageFromSharedCookie(): Promise<boolean> {
  const shared = readSharedLocaleCookie();
  if (!shared || shared === getCurrentLanguageCode()) return false;
  // The cookie changed because a human picked that language on the login
  // page, so treat the adopted value as explicit from now on.
  await setLanguage(shared, { explicit: true });
  return true;
}

// Heal partial-cookie states (e.g. a localStorage value that predates this
// feature, so no shared cookie exists yet): publish the resolved initial
// language so the login page can pick it up even on direct visits.
try {
  if (typeof document !== 'undefined' && readSharedLocaleCookie() == null) {
    writeSharedLocaleCookie(initialLng);
  }
} catch {
  /* cookie unavailable — sync still works via ui_locales on next sign-in */
}

export { i18n };
