'use client';

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuthContext } from '@/lib/auth/auth-context';

import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { Icons } from '@/components/icons';
import { useParams } from '@/spa/router';

import { getSharedAgentSession, type SharedAgentSessionData } from '../utils/api';
import { AiMarkdown } from './ai-markdown';

type LoadState = 'loading' | 'ready' | 'error';

function formatFullTime(iso: string): string {
  const value = new Date(iso);
  if (Number.isNaN(value.getTime())) return iso;
  const date = value.toLocaleDateString('en-CA');
  const time = value.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  return `${date} ${time}`;
}

function MessageBubble({ role, content }: { role: string; content: string }): React.ReactElement {
  const isUser = role === 'user';
  return (
    <div className={cn('flex scroll-mt-3', isUser && 'justify-end')}>
      <div
        className={cn(
          'flex min-w-0 flex-col gap-1',
          isUser ? 'max-w-[min(42rem,88%)] items-end' : 'w-full flex-1 max-w-full items-start'
        )}
      >
        {content ? (
          <div
            className={cn(
              'w-full text-sm leading-6',
              isUser
                ? 'bg-muted/70 text-foreground rounded-2xl rounded-tr-md px-4 py-1.5'
                : 'text-foreground px-1 py-1'
            )}
          >
            <AiMarkdown content={content} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function SharedSessionHeader({
  title,
  sharedByName,
  sharedAt
}: {
  title: string;
  sharedByName: string;
  sharedAt: string;
}): React.ReactElement {
  const { t } = useTranslation();
  return (
    <div className='border-border/60 sticky top-0 z-10 border-b bg-background/90 px-4 py-3 backdrop-blur'>
      <div className='mx-auto flex max-w-[48rem] items-center gap-3'>
        <Icons.chat className='text-muted-foreground size-4 shrink-0' />
        <div className='min-w-0 flex-1'>
          <h1 className='truncate text-sm font-medium'>{title || t('agent.sharedConversation')}</h1>
          <p className='text-muted-foreground text-xs'>
            {t('agent.sharedBy', { name: sharedByName, time: formatFullTime(sharedAt) })}
          </p>
        </div>
        <span className='bg-muted text-muted-foreground hidden rounded-full px-2.5 py-1 text-xs sm:inline-block'>
          {t('agent.readOnly')}
        </span>
      </div>
    </div>
  );
}

/**
 * Standalone read-only page for a shared Agent Session link
 * (/shared/agent-sessions/:token). Not nested in the authenticated console
 * shell: it reuses the Zitadel auth context but renders its own minimal
 * layout so a signed-out visitor is guided to sign in, then sees the
 * conversation once signed in and in the same org as the sharer.
 */
export function SharedAgentSessionPage(): React.ReactElement {
  const { t } = useTranslation();
  const { token = '' } = useParams<{ token: string }>();
  const { isLoaded, isSignedIn, signIn } = useAuthContext();
  const [state, setState] = useState<LoadState>('loading');
  const [data, setData] = useState<SharedAgentSessionData | null>(null);

  useEffect(() => {
    if (!isLoaded || !isSignedIn) return;
    let cancelled = false;

    async function load() {
      setState('loading');
      try {
        const result = await getSharedAgentSession(token);
        if (cancelled) return;
        setData(result);
        setState('ready');
      } catch {
        // The backend returns 404 for any invalid / revoked / expired / wrong-org
        // token. Keep the UI message deliberately vague (Batch 5) so the link's
        // state is never leaked to the client.
        if (cancelled) return;
        setState('error');
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [token, isLoaded, isSignedIn]);

  // Signed out → guide to sign in (keeps the shared URL so the user returns
  // here after auth, matching the acceptance criterion).
  if (isLoaded && !isSignedIn) {
    return (
      <main className='bg-background flex min-h-dvh flex-col items-center justify-center p-6'>
        <div className='bg-card w-full max-w-md rounded-lg border p-6 text-center shadow-sm'>
          <Icons.lock className='text-muted-foreground mx-auto mb-4 size-8' />
          <h1 className='text-lg font-semibold'>{t('agent.signInToView')}</h1>
          <p className='text-muted-foreground mt-2 text-sm leading-6'>
            {t('agent.signInToViewDesc')}
          </p>
          <div className='mt-5'>
            <Button
              className='w-full'
              onClick={() => void signIn(`/shared/agent-sessions/${token}`)}
            >
              {t('agent.signIn')}
            </Button>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className='bg-background flex min-h-dvh flex-col'>
      {state === 'loading' ? (
        <div className='mx-auto w-full max-w-[48rem] space-y-4 p-4 pt-6'>
          <Skeleton className='h-12 w-full' />
          <Skeleton className='h-24 w-full' />
          <Skeleton className='h-32 w-2/3' />
        </div>
      ) : state === 'error' || !data ? (
        <div className='flex flex-1 flex-col items-center justify-center p-6'>
          <div className='bg-card w-full max-w-md rounded-lg border p-6 text-center shadow-sm'>
            <Icons.warning className='text-muted-foreground mx-auto mb-4 size-8' />
            <h1 className='text-lg font-semibold'>{t('agent.sharedUnavailable')}</h1>
            <p className='text-muted-foreground mt-2 text-sm leading-6'>
              {t('agent.sharedUnavailableDesc')}
            </p>
            <div className='mt-5'>
              <Button variant='outline' className='w-full' onClick={() => window.history.back()}>
                {t('agent.goBack')}
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <>
          <SharedSessionHeader
            title={data.title}
            sharedByName={data.sharedByName}
            sharedAt={data.sharedAt}
          />
          <div className='mx-auto w-full max-w-[48rem] flex-1 space-y-4 px-3 py-4 sm:px-4'>
            {data.messages.length === 0 ? (
              <p className='text-muted-foreground py-10 text-center text-sm'>
                {t('agent.noMessages')}
              </p>
            ) : (
              data.messages.map((message) => (
                <MessageBubble key={message.id} role={message.role} content={message.content} />
              ))
            )}
          </div>
        </>
      )}
    </main>
  );
}
