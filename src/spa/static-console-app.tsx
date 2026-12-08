import { QueryClientProvider } from '@tanstack/react-query';
import { lazy, Suspense, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { ThemeProvider } from 'next-themes';

import { ActiveThemeProvider } from '@/components/themes/active-theme';
import { CrossAppThemeSync } from '@/components/themes/cross-app-theme-sync';
import { Toaster } from '@/components/ui/sonner';
import { configureGatewayBaseUrl } from '@/lib/gateway-client';
import { getQueryClient } from '@/lib/query-client';
import { AuthProvider, useAuthContext, JUST_SIGNED_OUT_KEY } from '@/lib/auth/auth-context';
import { AuthCallbackPage } from '@/lib/auth/auth-callback-page';
import { SilentRenewPage } from '@/lib/auth/silent-renew-page';
import { getZitadelConfig } from '@/lib/auth/zitadel-config';
import { BetterAuthSignInForm } from './better-auth-sign-in';
import { GatewaySessionBridge } from './gateway-session-bridge';
import { prefetchPostLoginChunks } from '@/lib/route-prefetch';

const StaticConsoleShell = lazy(() => import('./static-console-shell'));

const SharedAgentSessionPage = lazy(() =>
  import('@/features/ai-agent/components/shared-agent-session-page').then((module) => ({
    default: module.SharedAgentSessionPage
  }))
);

function StaticConsoleProviders({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <ThemeProvider
      attribute='class'
      defaultTheme='system'
      enableSystem
      disableTransitionOnChange
      enableColorScheme
    >
      <ActiveThemeProvider>
        <CrossAppThemeSync />
        <QueryClientProvider client={getQueryClient()}>
          {children}
          <Toaster />
        </QueryClientProvider>
      </ActiveThemeProvider>
    </ThemeProvider>
  );
}

function StaticConsoleMessage({ i18nKey }: { i18nKey: string }): React.ReactElement {
  const { t } = useTranslation();
  return <>{t(i18nKey)}</>;
}

/**
 * Auth is Zitadel-only. AuthProvider (backed by `src/lib/auth/`, OIDC via
 * `oidc-client-ts`) is the single auth provider in the tree.
 */
export function StaticConsoleApp(): React.ReactElement {
  configureGatewayBaseUrl(import.meta.env.VITE_GATEWAY_BASE_URL);

  // getZitadelConfig() throws synchronously if VITE_ZITADEL_AUTHORITY /
  // VITE_ZITADEL_CLIENT_ID aren't set. Checked here (rather than deferring
  // to whenever AuthProvider first constructs a UserManager) so the
  // failure mode is an explicit message instead of a blank screen.
  try {
    getZitadelConfig();
  } catch {
    return (
      <div className='flex min-h-dvh items-center justify-center p-6'>
        <StaticConsoleMessage i18nKey='staticConsole.notConfigured' />
      </div>
    );
  }

  return (
    <StaticConsoleProviders>
      <BrowserRouter>
        <AuthProvider>
          <GatewaySessionBridge>
            <StaticConsoleRouter />
          </GatewaySessionBridge>
        </AuthProvider>
      </BrowserRouter>
    </StaticConsoleProviders>
  );
}

function ConsoleAuthenticationLoading(): React.ReactElement {
  return (
    <main className='bg-background flex min-h-dvh items-center justify-center p-6' aria-busy='true'>
      <ConsoleLoadingIndicator />
    </main>
  );
}

function ConsoleLoadingIndicator({ className }: { className?: string }): React.ReactElement {
  const { t } = useTranslation();
  // Inline SVG on purpose: importing @/components/icons here would drag the
  // whole tabler icon library into the entry chunk (it did — ~26KB gz),
  // and the auth gate renders before anything else. Same Loader2 shape as
  // Icons.spinner, callers keep passing their own sizing/color classes.
  return (
    <svg
      className={className ?? 'text-primary-strong size-5 animate-spin'}
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-label={t('common.loading')}
    >
      <path d='M12 3a9 9 0 1 0 9 9' />
    </svg>
  );
}

function StaticConsoleRouter(): React.ReactElement {
  return (
    <Routes>
      <Route path='/auth/sign-in' element={<StaticConsoleSignIn />} />
      {/* Registered as the redirect_uri / post_logout_redirect_uri on both
          the dev and prod Zitadel Applications — see zitadel-config.ts. */}
      <Route path='/auth/callback' element={<AuthCallbackPage />} />
      <Route path='/auth/silent-renew' element={<SilentRenewPage />} />
      {/* OAuth consent for the better-auth issuer. First-party console
          logins skip consent (skipConsent on the seeded client), so this
          is a safety net for third-party clients, not the main flow. */}
      <Route path='/auth/consent' element={<StaticConsoleConsent />} />
      {/* Standalone read-only shared conversation page. Rendered outside
          the authenticated shell; the page itself guides a signed-out
          visitor to sign in, then shows the conversation once they are
          authenticated and in the sharer's org. */}
      <Route
        path='/shared/agent-sessions/:token'
        element={
          <Suspense fallback={<ConsoleAuthenticationLoading />}>
            <SharedAgentSessionPage />
          </Suspense>
        }
      />
      <Route path='*' element={<StaticConsoleAuthGate />} />
    </Routes>
  );
}

function StaticConsoleAuthGate(): React.ReactElement {
  const { isLoaded, isSignedIn } = useAuthContext();
  // Preserve the query string (e.g. `?intent=register` from the marketing
  // site's Sign up CTA) so StaticConsoleSignIn can still see it after this
  // redirect — Navigate's `to` is a bare path, and dropping location.search
  // here would silently turn "Sign up" into a normal sign-in redirect.
  const location = useLocation();

  if (!isLoaded) return <ConsoleAuthenticationLoading />;
  if (!isSignedIn) return <Navigate replace to={`/auth/sign-in${location.search}`} />;

  return (
    <Suspense fallback={<ConsoleAuthenticationLoading />}>
      <StaticConsoleShell />
    </Suspense>
  );
}

/**
 * Login UI lives on the Zitadel side and this app only ever redirects to
 * it. So this route isn't a form; it's a brief "kick off signinRedirect()
 * and show a spinner while the browser navigates away" landing spot.
 */
/**
 * Deliberately requires a click rather than auto-redirecting to Zitadel on
 * mount. Auto-redirecting used to be the behavior here, but combined with
 * a known ZITADEL Cloud issue (session cookie not cleared by end_session
 * — zitadel/zitadel#9676) it made a genuine sign-out look like it silently
 * failed: land on /auth/sign-in, auto-fire a new authorize request, and
 * ZITADEL's still-valid browser cookie silently re-authenticates with no
 * password prompt, no user action at all. That upstream cookie bug isn't
 * something fixable from this app's code, but auto-triggering the retry
 * ourselves was compounding it into a fully invisible loop. Requiring a
 * click at least makes re-authentication a deliberate action instead of
 * something that just happens on its own.
 */
/**
 * Auto-redirects to Zitadel for every unauthenticated visit EXCEPT the one
 * right after an explicit Sign Out click — that specific case shows a
 * manual "Sign in" button instead. This is deliberately narrower than the
 * previous version of this fix, which required a click on every
 * unauthenticated visit (first-time, expired session, everything) to work
 * around a ZITADEL Cloud bug that only actually matters right after
 * sign-out (session cookie not cleared by end_session —
 * zitadel/zitadel#9676 — causes an immediate silent re-login with no
 * password prompt). That blanket fix added unnecessary friction to the
 * common case (a first-time visitor shouldn't need an extra click just to
 * reach Zitadel's login form) to guard against a bug that doesn't apply
 * there at all. Narrowed to only the actual affected case, using the
 * JUST_SIGNED_OUT_KEY flag set by signOut() right before it redirects to
 * Zitadel's logout endpoint.
 */
function StaticConsoleSignIn(): React.ReactElement {
  const { isLoaded, isSignedIn, signIn } = useAuthContext();
  const [justSignedOut, setJustSignedOut] = useState<boolean | null>(null);

  // better-auth is console-hosted (email/password form below); the other
  // providers redirect to their hosted login pages. Computed before any
  // hooks so the hook order stays unconditional (rules-of-hooks).
  let isBetterAuth = false;
  try {
    isBetterAuth = getZitadelConfig().provider === 'better-auth';
  } catch {
    /* unconfigured — fall through to the OIDC behavior below */
  }
  // Marketing site's "Sign up" CTA links to `app.example.com/?intent=register`
  // rather than hardcoding a Zitadel URL (a `requestId`-bound register link
  // would only be valid for a single auth flow instance, not reusable across
  // visitors/sessions). We detect the intent here and turn it into Zitadel's
  // standard `prompt=create` OIDC param, which sends the user straight to
  // the registration form instead of login. For better-auth the same intent
  // selects the form's sign-up tab instead.
  const wantsRegister = new URLSearchParams(window.location.search).get('intent') === 'register';
  const signInOptions = wantsRegister ? { prompt: 'create' } : undefined;

  // G2: while the user reads this page / types credentials on Zitadel's
  // side, the browser is idle — warm the post-login chunks (shell + agent)
  // now instead of discovering them after the callback. Idle-scheduled so
  // this never competes with the sign-in redirect itself. Runs for both
  // providers; harmless when the form below is shown instead.
  useEffect(() => {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(() => prefetchPostLoginChunks(), { timeout: 3000 });
    } else {
      window.setTimeout(prefetchPostLoginChunks, 1500);
    }
  }, []);

  useEffect(() => {
    let flagged = false;
    try {
      flagged = window.sessionStorage.getItem(JUST_SIGNED_OUT_KEY) === '1';
      window.sessionStorage.removeItem(JUST_SIGNED_OUT_KEY);
    } catch {
      /* sessionStorage unavailable — treat as a normal visit, auto-redirect */
    }
    setJustSignedOut(flagged);
  }, []);

  useEffect(() => {
    if (!isBetterAuth && isLoaded && !isSignedIn && justSignedOut === false) void signIn('/', signInOptions);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded, isSignedIn, justSignedOut, signIn]);

  if (isBetterAuth) {
    return <BetterAuthSignInForm signIn={signIn} initialMode={wantsRegister ? 'sign-up' : 'sign-in'} />;
  }

  if (isSignedIn) return <Navigate replace to='/' />;

  // Still resolving isLoaded / the sessionStorage flag check, or about to
  // auto-redirect (justSignedOut === false case, effect above fires) —
  // show the spinner, not the button, so there's no flash of the manual
  // screen before the redirect kicks in.
  if (!isLoaded || justSignedOut === null || justSignedOut === false) {
    return (
      <main className='flex min-h-dvh items-center justify-center bg-background p-6 text-foreground'>
        <ConsoleLoadingIndicator />
      </main>
    );
  }

  return (
    <main className='flex min-h-dvh items-center justify-center bg-white p-6 text-zinc-950'>
      <div className='w-full max-w-sm text-center'>
        <p className='text-muted-foreground mb-4 text-sm'>
          <StaticConsoleMessage i18nKey='staticConsole.signedOut' />
        </p>
        <button
          type='button'
          onClick={() => void signIn('/', signInOptions)}
          className='rounded-md bg-foreground px-4 py-2 text-sm font-medium text-background hover:bg-foreground/90'
        >
          <StaticConsoleMessage i18nKey='common.signIn' />
        </button>
      </div>
    </main>
  );
}

/**
 * OAuth consent page for the better-auth issuer (same-origin SPA route).
 *
 * Reached only when a client requires consent (the first-party console
 * client sets skipConsent, so the main flow never lands here). Reads the
 * `client_id`/`scope`/`code` the issuer attached to the redirect URL;
 * Allow POSTs `{ code, accept: true }` to `/api/auth/oauth2/consent` and
 * follows the issuer back to the client's redirect_uri.
 */
function StaticConsoleConsent(): React.ReactElement {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const params = new URLSearchParams(window.location.search);
  const clientId = params.get('client_id') ?? '';
  const scope = params.get('scope') ?? '';
  const code = params.get('code') ?? '';

  async function accept(): Promise<void> {
    setError(null);
    setPending(true);
    try {
      const response = await fetch('/api/auth/oauth2/consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ code, accept: true })
      });
      // The endpoint answers with a redirect back to the client (fetch
      // follows it); land the browser there so the client's own callback
      // handling runs on a real page load.
      if (response.redirected) {
        window.location.replace(response.url);
        return;
      }
      const body = (await response.json().catch(() => null)) as {
        redirectTo?: string;
        redirect_uri?: string;
      } | null;
      const target = body?.redirectTo ?? body?.redirect_uri;
      if (target) {
        window.location.replace(target);
        return;
      }
      throw new Error('Consent completed but no redirect was returned.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Consent failed.');
    } finally {
      setPending(false);
    }
  }

  return (
    <main className='flex min-h-dvh items-center justify-center bg-background p-6 text-foreground'>
      <div className='w-full max-w-sm text-center'>
        <h1 className='mb-1 text-xl font-semibold'>
          <StaticConsoleMessage i18nKey='staticConsole.consentTitle' />
        </h1>
        <p className='mb-2 text-sm text-muted-foreground'>
          <StaticConsoleMessage i18nKey='staticConsole.consentDesc' />
        </p>
        {clientId ? <p className='mb-1 text-sm font-medium'>{clientId}</p> : null}
        {scope ? <p className='mb-6 text-xs text-muted-foreground'>{scope}</p> : null}
        {error ? (
          <p role='alert' className='mb-4 text-sm text-destructive'>
            {error}
          </p>
        ) : null}
        <button
          type='button'
          onClick={() => void accept()}
          disabled={pending || !code}
          className='rounded-md bg-foreground px-4 py-2 text-sm font-medium text-background hover:bg-foreground/90 disabled:opacity-50'
        >
          <StaticConsoleMessage i18nKey='staticConsole.consentAllow' />
        </button>
      </div>
    </main>
  );
}
