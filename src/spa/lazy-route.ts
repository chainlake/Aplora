import { lazy, type ComponentType } from 'react';

import { isStaleChunkError, recoverFromStaleChunk } from './stale-chunk';

// Route modules are React.lazy-compatible: a `default` export of a component.
// `any` here mirrors React.lazy's own signature so each call site keeps its
// own props typing without this helper narrowing it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type LazyModule = { default: ComponentType<any> };

/**
 * `React.lazy` with one retry, then stale-chunk recovery.
 *
 * Route chunks are requested by hash. When a deploy rotates them, the first
 * import 404s into the SPA fallback (HTML) and React would surface the
 * "text/html" MIME failure as an unhandled rejection — a permanently blank
 * page for anyone whose tab predates the deploy. Retrying once covers a
 * transient edge miss; a second failure reloads onto the current build.
 */
export function lazyRoute(loader: () => Promise<LazyModule>) {
  return lazy(async () => {
    try {
      return await loader();
    } catch (error) {
      if (!isStaleChunkError(error)) throw error;
      try {
        return await loader();
      } catch (retryError) {
        recoverFromStaleChunk();
        throw retryError;
      }
    }
  });
}
