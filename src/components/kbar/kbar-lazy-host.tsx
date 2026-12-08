'use client';

import { Suspense, lazy, useEffect, useRef, useState, type ReactNode } from 'react';
import { requestKBarOpen, subscribeKBarOpen } from './kbar-open-signal';

const KBarLazy = lazy(() => import('./index'));

function scheduleIdle(callback: () => void): void {
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(() => callback(), { timeout: 4000 });
  } else {
    window.setTimeout(callback, 2000);
  }
}

/**
 * Mounts the KBar provider off the critical path: on the first idle window
 * (chunk downloads then, shortcuts register then), or immediately on the
 * first open request (search click / Ctrl+K) if idle hasn't fired yet.
 * Children render identically with or without the provider — the palette
 * portal only appears when opened.
 *
 * The provider mounts as a SIBLING of the app subtree (with null children),
 * never around it: wrapping {children} only after `ready` flips would move
 * every element under a new parent type (fragment -> KBarLazy) and React
 * would remount the whole app — wiping all ephemeral UI state (open
 * sheets, dropdowns, composer drafts) the first time idle fires or the
 * palette opens. Siblings mount without touching the existing tree.
 */
export function KBarLazyHost({ children }: { children: ReactNode }): React.ReactElement {
  const [ready, setReady] = useState(false);
  const readyRef = useRef(false);

  useEffect(() => {
    const mount = () => {
      if (readyRef.current) return;
      readyRef.current = true;
      setReady(true);
    };
    const unsubscribe = subscribeKBarOpen(mount);
    // Warm + mount off the critical path. First paint already happened by
    // the time idle fires, so this chunk never competes with it.
    scheduleIdle(mount);
    // Pre-mount shortcut: the provider's own toggle handling doesn't exist
    // yet, so claim the very first Ctrl+K here (mount + pending-open makes
    // the palette open on mount). Once mounted, kbar owns the shortcut and
    // this handler stands down (readyRef) so there's no double-toggle.
    const onKeyDown = (event: KeyboardEvent) => {
      if (readyRef.current) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        requestKBarOpen();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      unsubscribe();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  return (
    <>
      {children}
      {ready && (
        <Suspense fallback={null}>
          <KBarLazy>{null}</KBarLazy>
        </Suspense>
      )}
    </>
  );
}
