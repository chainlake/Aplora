import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Navigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAuthContext } from '@/lib/auth/auth-context';

/**
 * Console-hosted sign-in form for the better-auth provider (self-hosted,
 * no external IdP). Talks straight to the gateway (`/api/auth/*`,
 * same-origin, so the session cookie is first-party), then hands off to
 * the normal OIDC flow via `signIn()` — the authorize endpoint sees the
 * fresh session and bounces straight back with a code.
 *
 * Shown only when the runtime provider is `better-auth`; Zitadel keeps
 * its hosted redirect flow.
 */
export function BetterAuthSignInForm({
  signIn,
  initialMode = 'sign-in'
}: {
  signIn: (returnPath?: string, options?: { prompt?: string }) => Promise<void>;
  initialMode?: 'sign-in' | 'sign-up';
}): React.ReactElement {
  const { t } = useTranslation();
  const { isLoaded, isSignedIn } = useAuthContext();
  const [mode, setMode] = React.useState<'sign-in' | 'sign-up'>(initialMode);
  const [name, setName] = React.useState('');
  const [email, setEmail] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);
  const [pending, setPending] = React.useState(false);
  const [checkingSession, setCheckingSession] = React.useState(true);

  // Already fully signed in (OIDC) — nothing to do here.
  // Otherwise, an existing better-auth session (e.g. landing here from an
  // authorize redirect) means we can skip the form and go straight back
  // into the OIDC flow.
  React.useEffect(() => {
    if (!isLoaded || isSignedIn) {
      setCheckingSession(false);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch('/api/auth/get-session', { credentials: 'same-origin' });
        const body = (await response.json().catch(() => null)) as { user?: unknown } | null;
        if (!cancelled && body?.user) {
          await signIn('/');
          return;
        }
      } catch {
        /* no session — show the form */
      }
      if (!cancelled) setCheckingSession(false);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded, isSignedIn]);

  if (isSignedIn) return <Navigate replace to='/' />;

  async function submit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    setPending(true);
    try {
      const endpoint = mode === 'sign-up' ? '/api/auth/sign-up/email' : '/api/auth/sign-in/email';
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(
          mode === 'sign-up' ? { name: name.trim(), email: email.trim(), password } : { email: email.trim(), password }
        )
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { message?: string; code?: string } | null;
        throw new Error(body?.message ?? t('staticConsole.authFailedDefault'));
      }
      await signIn('/');
    } catch (err) {
      setError(err instanceof Error ? err.message : t('staticConsole.authFailedDefault'));
    } finally {
      setPending(false);
    }
  }

  if (!isLoaded || checkingSession) {
    return (
      <main className='flex min-h-dvh items-center justify-center bg-background p-6 text-foreground'>
        <p className='text-sm text-muted-foreground'>
          <StaticConsoleMessage i18nKey='common.loading' />
        </p>
      </main>
    );
  }

  return (
    <main className='flex min-h-dvh items-center justify-center bg-background p-6 text-foreground'>
      <div className='w-full max-w-sm'>
        <h1 className='mb-1 text-xl font-semibold'>
          <StaticConsoleMessage i18nKey='staticConsole.signInTitle' />
        </h1>
        <p className='mb-6 text-sm text-muted-foreground'>
          <StaticConsoleMessage i18nKey='staticConsole.signInSubtitle' />
        </p>
        <div className='mb-4 flex gap-2' role='tablist' aria-label='sign-in mode'>
          {(['sign-in', 'sign-up'] as const).map((tab) => (
            <button
              key={tab}
              type='button'
              role='tab'
              aria-selected={mode === tab}
              onClick={() => {
                setMode(tab);
                setError(null);
              }}
              className={
                mode === tab
                  ? 'rounded-md bg-foreground px-3 py-1.5 text-sm font-medium text-background'
                  : 'rounded-md px-3 py-1.5 text-sm font-medium text-muted-foreground hover:text-foreground'
              }
            >
              <StaticConsoleMessage
                i18nKey={tab === 'sign-in' ? 'common.signIn' : 'staticConsole.signUp'}
              />
            </button>
          ))}
        </div>
        <form onSubmit={(event) => void submit(event)} className='flex flex-col gap-4'>
          {mode === 'sign-up' ? (
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='ba-name'>
                <StaticConsoleMessage i18nKey='staticConsole.nameLabel' />
              </Label>
              <Input
                id='ba-name'
                value={name}
                autoComplete='name'
                onChange={(event) => setName(event.target.value)}
                disabled={pending}
              />
            </div>
          ) : null}
          <div className='flex flex-col gap-1.5'>
            <Label htmlFor='ba-email'>
              <StaticConsoleMessage i18nKey='staticConsole.emailLabel' />
            </Label>
            <Input
              id='ba-email'
              type='email'
              value={email}
              autoComplete='email'
              onChange={(event) => setEmail(event.target.value)}
              disabled={pending}
            />
          </div>
          <div className='flex flex-col gap-1.5'>
            <Label htmlFor='ba-password'>
              <StaticConsoleMessage i18nKey='staticConsole.passwordLabel' />
            </Label>
            <Input
              id='ba-password'
              type='password'
              value={password}
              autoComplete={mode === 'sign-up' ? 'new-password' : 'current-password'}
              onChange={(event) => setPassword(event.target.value)}
              disabled={pending}
            />
          </div>
          {error ? (
            <p role='alert' className='text-sm text-destructive'>
              {error}
            </p>
          ) : null}
          <Button type='submit' disabled={pending}>
            <StaticConsoleMessage
              i18nKey={mode === 'sign-up' ? 'staticConsole.signUp' : 'common.signIn'}
            />
          </Button>
        </form>
      </div>
    </main>
  );
}

function StaticConsoleMessage({ i18nKey }: { i18nKey: string }): React.ReactElement {
  const { t } = useTranslation();
  return <>{t(i18nKey)}</>;
}
