/**
 * Optional Sentry reporting (item 3). The SDK is never a static import:
 * `initSentry()` lazy-loads `@sentry/react` only when a DSN is configured,
 * so the default bundle pays nothing and the app boots identically with no
 * DSN. DSN resolution follows the existing runtime-config pattern
 * (`src/spa/main.tsx` auth-config fetch):
 *   1. `GET {gateway}/api/public/client-config` → `{ sentryDsn }`
 *      (Gateway BFF; absent on older gateways — then skip), bounded 8s;
 *   2. `import.meta.env.VITE_SENTRY_DSN` — local dev only (the Dockerfile
 *      empties every `VITE_*` at build time, so production can never bake one).
 *
 * Every event passes through `error-scrub.ts` in `beforeSend`; fetch/XHR
 * breadcrumbs are reduced to method + scrubbed URL + status (SSE stream
 * bodies are never logged); traces are sampled (0.1 prod, 1.0 dev).
 */

import { scrubBreadcrumb, scrubSentryEvent, type ScrubOptions } from './error-scrub';

const SENTRY_MODULE = '@sentry/react';

function devDsn(): string | null {
  try {
    const dsn = (import.meta.env.VITE_SENTRY_DSN as string | undefined)?.trim();
    return dsn ? dsn : null;
  } catch {
    return null;
  }
}

async function fetchSentryDsn(gatewayBase: string): Promise<string | null> {
  if (!gatewayBase) return devDsn();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(`${gatewayBase}/api/public/client-config`, {
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) continue;
      const body = (await response.json()) as {
        success: boolean;
        data?: { sentryDsn?: string };
      };
      const dsn = body?.data?.sentryDsn?.trim();
      if (dsn) return dsn;
      // Endpoint exists but carries no DSN — do not fall back to env: the
      // gateway explicitly opted out of client reporting.
      return null;
    } catch {
      /* retry once, then dev fallback */
    }
  }
  return devDsn();
}

/**
 * Initialize Sentry if (and only if) a DSN resolves. Never throws, never
 * blocks boot — callers fire and forget. Resolves `true` when reporting is
 * active. Safe to call twice (second call is a no-op).
 */
let initState: 'pending' | 'active' | 'inactive' = 'pending';
let initPromise: Promise<boolean> | null = null;

export function initSentry(options?: {
  gatewayBase?: string;
  release?: string;
  knownIds?: string[];
}): Promise<boolean> {
  if (initPromise) return initPromise;
  initPromise = (async (): Promise<boolean> => {
    try {
      const gatewayBase = options?.gatewayBase ?? '';
      const dsn = await fetchSentryDsn(gatewayBase);
      if (!dsn) {
        initState = 'inactive';
        return false;
      }
      const scrub: ScrubOptions = { knownIds: options?.knownIds ?? [] };
      // Variable specifier + @vite-ignore: no static dependency edge, so
      // the app builds and typechecks with the package absent (CI/dev
      // without install); with it installed this resolves to the real SDK.
      const Sentry = (await import(/* @vite-ignore */ SENTRY_MODULE)) as unknown as {
        init: (config: Record<string, unknown>) => void;
      };
      const environment = import.meta.env.PROD ? 'production' : 'development';
      Sentry.init({
        dsn,
        environment,
        release: options?.release,
        sendDefaultPii: false,
        tracesSampleRate: import.meta.env.PROD ? 0.1 : 1.0,
        tracePropagationTargets: ['localhost', /^https:\/\/[^/]*$/],
        beforeSend: (event: unknown) => scrubSentryEvent(event as never, scrub) as unknown,
        beforeBreadcrumb: (crumb: unknown) =>
          scrubBreadcrumb((crumb ?? {}) as never, scrub) as unknown,
        // Console breadcrumbs are the main SSE-payload leak vector
        // (dev logs of stream chunks): keep errors only.
        integrations: (defaults: unknown[]) =>
          (defaults as Array<{ name?: string }>).filter(
            (integration) => integration?.name !== 'Console'
          )
      });
      initState = 'active';
      return true;
    } catch {
      initState = 'inactive';
      return false;
    }
  })();
  return initPromise;
}

export function isSentryActive(): boolean {
  return initState === 'active';
}
