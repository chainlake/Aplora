'use client';

/**
 * Open-signal bridge between the always-mounted chrome (rail search button,
 * account-popup / phone-sheet command-menu rows, the global Ctrl/Mod+K
 * shortcut) and the lazily-loaded KBar palette.
 *
 * The `kbar` + `fuse.js` dependency (~24KB gz) used to ship inside the
 * shell chunk, i.e. on every first paint, even though the palette is
 * invisible until summoned. KBarLazyHost mounts the real provider off the
 * critical path (first idle window, or the first open request — whichever
 * comes first); this module is the dependency-free rendezvous both sides
 * use so neither needs to import the other (or the `kbar` package).
 */

type Listener = () => void;

const listeners = new Set<Listener>();
let pendingOpen = false;

export function requestKBarOpen(): void {
  pendingOpen = true;
  listeners.forEach((listener) => listener());
}

/** Consumed by the palette on mount: open immediately if a request arrived
 *  while the provider wasn't mounted yet (first Ctrl+K / search click). */
export function consumePendingKBarOpen(): boolean {
  const pending = pendingOpen;
  pendingOpen = false;
  return pending;
}

export function subscribeKBarOpen(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
