import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import type { User } from 'oidc-client-ts';
import { getExplicitLanguageChoice } from '@/lib/i18n';
import { readSharedThemeCookie } from '@/lib/theme-handoff';
import { getUserManager } from './user-manager';
import { getZitadelConfig } from './zitadel-config';
import { ACTIVE_ORG_STORAGE_KEY, useActiveOrgStore } from './use-active-org';
import { getQueryClient } from '@/lib/query-client';

/**
 * Locale + theme handoff to the hosted login page.
 *
 * - No explicit language choice yet → omit `ui_locales`, so the login page
 *   keeps its own browser detection (`Accept-Language`). This is what keeps
 *   a first-time visitor consistent between the first hop and a refresh:
 *   forcing a value computed from `navigator.language` could disagree with
 *   the header and flip the page language on reload.
 * - Explicit choice (account menu / login page switcher) → send it,
 *   normalized to BCP 47 tags the OIDC login pages accept (`zh-CN` / `en`).
 * - Theme: only when the user forced `light`/`dark`. `system` or no cookie
 *   is omitted so the login page follows the OS.
 *
 * NOTE: `oidc-client-ts` treats `extraQueryParams` as a *default parameter*
 * (it replaces, never merges, the UserManager settings value), so the API
 * `resource` that the singleton configures must be re-sent here.
 */
function buildAuthExperienceParams(): {
  ui_locales?: string;
  extraQueryParams?: Record<string, string>;
} {
  const explicitLanguage = getExplicitLanguageChoice();
  const uiLocales = explicitLanguage ? (explicitLanguage === 'zh' ? 'zh-CN' : 'en') : undefined;

  const themeCode = readSharedThemeCookie();
  const theme = themeCode === 'light' || themeCode === 'dark' ? themeCode : undefined;

  const extraQueryParams: Record<string, string> = {};
  const { apiResource, provider } = getZitadelConfig();
  // The `resource` indicator must ride along on every authorize call
  // (oidc-client-ts replaces, never merges, `extraQueryParams`). Logto used
  // the configured apiResource; better-auth uses the fixed Gateway API URN.
  const resource = provider === 'better-auth' ? 'urn:chainlake:gateway:api' : apiResource;
  if (resource) extraQueryParams.resource = resource;
  if (theme) extraQueryParams.theme = theme;

  return {
    ...(uiLocales ? { ui_locales: uiLocales } : {}),
    ...(Object.keys(extraQueryParams).length > 0 ? { extraQueryParams } : {})
  };
}

/**
 * `buildAuthExperienceParams` plus the optional register-first screen flag.
 * Kept separate because `first_screen` shares the single
 * `extraQueryParams` slot with `resource`/`theme`.
 */
function experienceRequestParams(wantsRegister: boolean): {
  ui_locales?: string;
  extraQueryParams?: Record<string, string>;
} {
  const params = buildAuthExperienceParams();
  if (!wantsRegister) return params;

  return {
    ...params,
    extraQueryParams: { ...params.extraQueryParams, first_screen: 'register' }
  };
}

export interface AuthContextValue {
  /** The current OIDC user session, or null if signed out. */
  user: User | null;
  /** False until the initial session check (from storage) has completed. */
  isLoaded: boolean;
  isSignedIn: boolean;
  /** Set when silent renew fails and the user will need to sign in again. */
  renewalError: Error | null;
  /**
   * `prompt` forwards Zitadel's standard OIDC `prompt` param straight to
   * `signinRedirect` (e.g. `prompt: 'create'` sends the user directly to
   * the registration form instead of login — see
   * https://zitadel.com/docs/guides/integrate/onboarding/end-users).
   * `oidc-client-ts@3.5` supports this as a first-class field, not an
   * extraQueryParams hack.
   *
   * The app's current language is always sent as the standard OIDC
   * `ui_locales` param so the login page opens in the same language.
   * The reverse direction (a language picked on the login page) is picked
   * back up from the shared `chainlake-locale` cookie by AuthCallbackPage.
   */
  signIn: (returnPath?: string, options?: { prompt?: string }) => Promise<void>;
  /**
   * Account-chooser flow (Scheme A lightweight multi-account).
   *
   * Redirects to Zitadel with the standard OIDC `prompt=select_account`,
   * which makes the custom login UI (`chainlake-login`, a `zitadel/zitadel`
   * Login V2 fork) render its native `/accounts` session list instead of
   * silently reusing the SSO cookie. The user picks one of the existing
   * Zitadel sessions or clicks "Add another account"; the callback then
   * overwrites the single local `oidc.user` slot with the chosen account.
   *
   * Still single-active-token — see the module doc on AuthProvider — but
   * removes the "sign out first, then sign in again" round trip.
   */
  switchAccount: (returnPath?: string) => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const RETURN_PATH_STORAGE_KEY = 'chainlake.auth-return-path';
/**
 * Set right before redirecting to Zitadel's end_session endpoint, read
 * (and cleared) by StaticConsoleSignIn. See that component's doc comment
 * for why this exists: only the moment right after an explicit Sign Out
 * click needs the "click again to confirm" friction (working around
 * ZITADEL Cloud's session-cookie-not-cleared bug, zitadel/zitadel#9676) —
 * every other unauthenticated visit (first-time, expired session) should
 * redirect straight to Zitadel like it did before that fix, no extra
 * click. sessionStorage survives the round trip to Zitadel's domain and
 * back, same mechanism RETURN_PATH_STORAGE_KEY already relies on.
 */
const JUST_SIGNED_OUT_KEY = 'chainlake.just-signed-out';

/**
 * Auth provider. Mounted once at the app root.
 *
 * Responsibilities kept deliberately narrow — this only owns the OIDC
 * session lifecycle (load from storage, silent renew, sign in/out). It does
 * NOT own "active organization" (see `use-active-org.ts`, a separate store)
 * since that's app-local state per the org-switch decision, not part of the
 * OIDC session.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const userManager = useMemo(() => getUserManager(), []);
  const [user, setUser] = useState<User | null>(null);
  const [isLoaded, setIsLoaded] = useState(false);
  const [renewalError, setRenewalError] = useState<Error | null>(null);
  // Tracks the currently-known `sub` so the cross-tab `storage` listener
  // below can tell "same account, token refreshed" (hot-swap, no reload)
  // apart from "different account switched in another tab" (full reload).
  // Silent renew rewrites the same `oidc.user:*` key every ~hour — without
  // the sub comparison every renewal would look like an account switch.
  const userSubRef = useRef<string | null>(null);
  useEffect(() => {
    userSubRef.current = user?.profile.sub ?? null;
  }, [user]);

  useEffect(() => {
    let cancelled = false;

    userManager
      .getUser()
      .then((storedUser) => {
        if (cancelled) return;
        setUser(storedUser && !storedUser.expired ? storedUser : null);
        setIsLoaded(true);
      })
      .catch(() => {
        if (cancelled) return;
        setUser(null);
        setIsLoaded(true);
      });

    const onUserLoaded = (loadedUser: User) => setUser(loadedUser);
    const onUserUnloaded = () => setUser(null);
    const onSilentRenewError = (error: Error) => setRenewalError(error);
    const onAccessTokenExpired = () => setUser(null);

    userManager.events.addUserLoaded(onUserLoaded);
    userManager.events.addUserUnloaded(onUserUnloaded);
    userManager.events.addSilentRenewError(onSilentRenewError);
    userManager.events.addAccessTokenExpired(onAccessTokenExpired);

    return () => {
      cancelled = true;
      userManager.events.removeUserLoaded(onUserLoaded);
      userManager.events.removeUserUnloaded(onUserUnloaded);
      userManager.events.removeSilentRenewError(onSilentRenewError);
      userManager.events.removeAccessTokenExpired(onAccessTokenExpired);
    };
  }, [userManager]);

  // Cross-tab session coherence (Scheme A is single-active-token in a
  // localStorage slot shared by every tab of the browser profile).
  //
  // Without this, switching account in Tab 2 silently poisons Tab 1: its
  // in-memory `user` (account A) and zustand `activeOrgId` (org A) stay put
  // while `gatewayFetch`'s live `getUser()` now returns account B's token —
  // so Tab 1 fires B-token + A-org requests and the gateway correctly
  // answers 403 (org plan) / 404 (project of an org B never joined).
  //
  // `storage` events fire only in tabs that did NOT make the write, so the
  // tab performing the switch never self-triggers here (it already went
  // through a full redirect + remount via /auth/callback).
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage) return;

      // Active-org picked in another tab (e.g. useOrgList auto-selected the
      // new account's first org) — mirror it into this tab's zustand store
      // without re-persisting (setState, not setActiveOrgId) so tabs don't
      // ping-pong the same value back and forth.
      if (event.key === ACTIVE_ORG_STORAGE_KEY) {
        const next = event.newValue;
        if (next !== useActiveOrgStore.getState().activeOrgId) {
          useActiveOrgStore.setState({ activeOrgId: next });
        }
        return;
      }

      // `oidc-client-ts` persists the whole User under a single
      // `oidc.user:{authority}:{client_id}` key (see user-manager.ts) —
      // any write there from another tab is either a token refresh of the
      // same account or a full account switch.
      if (!event.key?.startsWith('oidc.user:')) return;
      void userManager
        .getUser()
        .then((storedUser) => {
          const next = storedUser && !storedUser.expired ? storedUser : null;
          const prevSub = userSubRef.current;
          const nextSub = next?.profile.sub ?? null;
          // Signed out elsewhere, or same account with a fresh token —
          // hot-swap in place, no reload, no cache bust.
          if (prevSub === nextSub) {
            setUser(next);
            return;
          }
          // Different account (or fresh sign-in): cached org/project data
          // belongs to the old identity and the current route may point at
          // an org/project the new identity never joined. Drop the query
          // cache and do a full reload so boot re-resolves org list,
          // active org, and route guards from the new identity instead of
          // rendering one tab's 403/404 under the other tab's UI state.
          try {
            getQueryClient().clear();
          } catch {
            /* cache clear is best-effort — reload still fixes state */
          }
          window.location.reload();
        })
        .catch(() => {
          /* unreadable storage — leave current tab state untouched */
        });
    };

    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [userManager]);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      isLoaded,
      isSignedIn: user !== null,
      renewalError,
      signIn: async (returnPath, options) => {
        try {
          window.sessionStorage.setItem(
            RETURN_PATH_STORAGE_KEY,
            returnPath ?? window.location.pathname
          );
        } catch {
          /* sessionStorage unavailable — falls back to redirecting to "/" after callback */
        }
        const provider = getZitadelConfig().provider;
        await userManager.signinRedirect({
          // better-auth and Zitadel honor the standard `prompt` values
          // directly on their hosted pages (`create` opens registration).
          ...(options?.prompt ? { prompt: options.prompt } : undefined),
          ...experienceRequestParams(false)
        });
      },
      switchAccount: async (returnPath) => {
        try {
          window.sessionStorage.setItem(
            RETURN_PATH_STORAGE_KEY,
            returnPath ?? window.location.pathname
          );
        } catch {
          /* sessionStorage unavailable — falls back to redirecting to "/" after callback */
        }
        const provider = getZitadelConfig().provider;
        await userManager.signinRedirect({
          // better-auth has no account-chooser page configured; a forced
          // login prompt is the closest equivalent (new session replaces).
          prompt: provider === 'better-auth' ? 'login' : 'select_account',
          ...experienceRequestParams(false)
        });
      },
      signOut: async () => {
        try {
          window.sessionStorage.setItem(JUST_SIGNED_OUT_KEY, '1');
        } catch {
          /* sessionStorage unavailable — worst case, sign-in auto-redirects
             again after this sign-out, same as before this fix */
        }
        await userManager.signoutRedirect();
      }
    }),
    [user, isLoaded, renewalError, userManager]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuthContext(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuthContext must be used within an <AuthProvider>.');
  return ctx;
}

export { RETURN_PATH_STORAGE_KEY, JUST_SIGNED_OUT_KEY };
