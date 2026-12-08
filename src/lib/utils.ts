import { type ClassValue, clsx } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

// Project tokens that tailwind-merge can't classify on its own.
// `text-dense` (11px) and `text-body` (13px) are font SIZES, but their
// names match neither the default font-size scale nor any default color,
// so stock twMerge files them under text-COLOR and silently drops them
// whenever a real color class (e.g. `text-blue-700` on a Badge override)
// appears in the same `cn()` call -- the badge then inherits 16px body
// type. Registering them here makes size-vs-color merges keep both sides.
// Verified by `src/components/cn-font-size-groups.test.ts`.
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      'font-size': ['text-dense', 'text-body']
    }
  }
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatBytes(
  bytes: number,
  opts: {
    decimals?: number;
    sizeType?: 'accurate' | 'normal';
  } = {}
) {
  const { decimals = 0, sizeType = 'normal' } = opts;

  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
  const accurateSizes = ['Bytes', 'KiB', 'MiB', 'GiB', 'TiB'];
  if (bytes === 0) return '0 Byte';
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(decimals)} ${
    sizeType === 'accurate' ? (accurateSizes[i] ?? 'Bytest') : (sizes[i] ?? 'Bytes')
  }`;
}

/**
 * Shared visual spec for the "X" close button on every dialog/sheet/modal
 * panel — a single source of truth so it doesn't drift into 4 near-but-not-
 * quite-identical copies again (found copy-pasted, each slightly different,
 * across dialog.tsx, sheet.tsx, and data-sources-dialog.tsx before this;
 * the previous settings-dialog.tsx reference is now stale -- that file
 * is deprecated and the dialog was replaced by the /account/* route
 * surface).
 *
 * Rest state keeps the existing `opacity-70` dimming, but hover now ALSO
 * gets a small rounded background (`hover:bg-accent`) instead of only
 * fading to full opacity with no background at all — matching the compact
 * rounded-pill hover used by icon buttons elsewhere (e.g. the Primary
 * Rail's own collapse toggle), rather than reading as a different,
 * unstyled affordance. `size-8` gives the rounded shape room to read as a
 * "pill" around the icon instead of hugging the icon's own tight bounds.
 */
export const panelCloseButtonClasses =
  "ring-offset-background focus-visible:ring-ring absolute top-4 right-4 z-10 inline-flex size-8 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-70 transition-colors hover:bg-accent hover:text-accent-foreground hover:opacity-100 focus-visible:ring-2 focus-visible:ring-offset-2 focus:outline-none disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4";

/**
 * Ref callback that focuses the element when it mounts — the project-wide
 * replacement for the `autoFocus` attribute, which the jsx-a11y linter
 * bans (autofocus steals focus without user intent, which disorients
 * screen-reader and keyboard users; the ref callback focuses only after
 * the element has actually mounted, e.g. when a dialog opens, and can't
 * fire again for text the user is typing elsewhere). Previously this
 * pattern existed as private copies in dashboard-listing.tsx and
 * dashboard-tree-sidebar.tsx; consolidate new usages here.
 */
export function focusOnMount(element: HTMLElement | null): void {
  if (!element) return;
  if (typeof window !== 'undefined') {
    window.requestAnimationFrame(() => element.focus());
  } else {
    element.focus();
  }
}
