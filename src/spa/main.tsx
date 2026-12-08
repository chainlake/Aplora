import { createRoot } from 'react-dom/client';
import './styles.css';
import '@/lib/i18n';
import { StaticConsoleApp } from './static-console-app';
import { installStaleChunkGuard } from './stale-chunk';
import { setZitadelRuntimeConfig } from '@/lib/auth/zitadel-config';
import { initSentry } from '@/lib/sentry';

// Before anything can request a hashed chunk: a tab left open across a
// deploy must recover instead of surfacing a blank "text/html" MIME error.
installStaleChunkGuard();

const root = document.getElementById('root');

if (!root) throw new Error('Static Console root element was not found.');

const reactRoot = createRoot(root);

// Fetch Zitadel authority + client_id from the gateway at startup so the
// bundle never needs a rebuild after a Zitadel instance rebuild. Falls
// through silently on error — getZitadelConfig() will then fall back to
// VITE_ZITADEL_* env vars, which covers local dev without the gateway.
// Bounded (timeout + one retry): an unbounded hanging fetch would leave
// the pre-React spinner up forever, and getUserManager() self-heals on the
// next call once fresher config exists, so failing fast here is strictly
// better than blocking first paint on a stalled request.
const gatewayBase =
  (import.meta.env.VITE_GATEWAY_BASE_URL as string | undefined)?.replace(/\/$/, '') ?? '';

async function fetchRuntimeAuthConfig(): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(`${gatewayBase}/api/public/auth-config`, {
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) continue;
      const body = (await response.json()) as {
        success: boolean;
        data: {
          provider?: 'zitadel' | 'better-auth';
          authority: string;
          clientId: string;
          apiResource?: string;
        };
      };
      if (body?.success && body.data.authority && body.data.clientId) {
        setZitadelRuntimeConfig(body.data);
        return;
      }
    } catch {
      /* retry once, then fall back to env vars */
    }
  }
}

fetchRuntimeAuthConfig()
  .catch(() => {
    // Gateway unreachable (local dev without gateway running) — fall back to env vars.
  })
  .finally(() => {
    reactRoot.render(<StaticConsoleApp />);
  });

// Optional client error reporting (item 3): resolves its DSN from the same
// Gateway BFF channel at runtime, no-ops without one, and never blocks or
// breaks boot — hence fire-and-forget outside the render path.
void initSentry({ gatewayBase }).then(() => undefined);
