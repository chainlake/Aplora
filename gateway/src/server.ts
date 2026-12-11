import {
  createPostgresClient,
  PgD1Adapter,
  buildDatabaseUrlFromEnv,
  buildDirectDatabaseUrlFromEnv
} from './lib/db-postgres-adapter';
import { verifyConsoleIdentity } from './auth/console-identity';
import { isJwtBearer } from './auth/browser-identity';
import { getIdentityProvider } from './identity';
import { authHandler, authBaseURL } from './auth/better-auth';
import { failure, json } from './lib/http';
import { preflight, withCors } from './lib/cors';
import { route } from './index';
import { runScheduledAccountDeletions } from './api/account-deletion';
import { runNotificationCleanupSweep } from './api/notifications';
import { handleCreateLead } from './api/leads';
import { broadcastRefreshToUser } from './notifications/stream-registry';
import type { Env, Identity } from './types';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

// 常驻进程：连接池在启动时建一次，整个进程生命周期复用，不再是 Hyperdrive
// 模式下"每次请求开一个、结束就关"的 workaround。
const sql = createPostgresClient(buildDatabaseUrlFromEnv(), {
  max: Number(process.env.DATABASE_POOL_MAX ?? 10)
});

// Phase 3 (SSE) — dedicated LISTEN connection, deliberately SEPARATE
// from the pooled `sql` above and NOT going through PgBouncer at all.
// See buildDirectDatabaseUrlFromEnv's own comment (db-postgres-adapter.ts)
// for why: the pooler here runs `pool_mode = transaction`
// which
// reassigns the underlying backend connection every transaction — a
// `LISTEN` registered on a transaction-pooled connection isn't reliably
// still attached to whatever backend connection later receives a
// matching `NOTIFY`. `max: 1` because this connection does exactly one
// thing for the life of the process; postgres.js's own `.listen()`
// already creates its own dedicated internal connection with automatic
// backoff reconnection (confirmed from porsager/postgres's own docs,
// not assumed) — `max: 1` here just keeps this client from ever being
// tempted to hand the connection out for an ordinary query too.
//
// Every Pod (of the 2 replicas — no cross-Pod coordination needed, see
// notification-sse-design.md) runs this same subscription independently
// and reacts only to the users it personally has an open SSE connection
// for (stream-registry.ts's broadcastRefreshToUser is a local, per-Pod
// no-op for any other user).
const notificationListenClient = createPostgresClient(buildDirectDatabaseUrlFromEnv(), { max: 1 });
notificationListenClient
  // Postgres LISTEN/NOTIFY channel name — a DB-side contract (triggers emit
  // to it). Not branding: keep the legacy prefix when renaming the product.
  .listen('chainlake_notifications', (payload) => {
    let userId: string | undefined;
    try {
      userId = (JSON.parse(payload) as { userId?: string }).userId;
    } catch (error) {
      console.error('Malformed notification broadcast payload; ignoring.', { payload, error });
      return;
    }
    if (userId) broadcastRefreshToUser(userId);
  })
  .catch((error) => {
    // A failure to even establish the initial LISTEN subscription must
    // not crash the process — SSE degrades to "no live push" for this
    // Pod, and the console's polling fallback (see
    // notification-sse-design.md section 2.3) still works regardless.
    console.error('Failed to establish the notification LISTEN subscription.', error);
  });

// 数据库连接串的拼接逻辑现在挪到 db-postgres-adapter.ts 的
// buildDatabaseUrlFromEnv() 里了（scripts/apply-pg-schema.ts 的迁移
// initContainer 需要复用同一份逻辑，不能只留在这个文件里）——主机/库名走
// ConfigMap，密码单独走 Secret，由进程在启动时拼成完整 URL，密码轮换时只需
// 改 CHAINLAKE_DB_PASSWORD 一个值。

// 把 process.env 拼成 Env 接口需要的形状。DB 字段用上面常驻的连接池包出来
// 的适配器，其余字段原样从环境变量读——字段列表对照 src/types.ts 的 Env
// 接口，一个不漏。
function buildEnv(): Env {
  return {
    DB: new PgD1Adapter(sql),
    HYPERDRIVE: undefined as never, // 容器路径不再使用，类型上占位即可
    AUTH_PROVIDER: process.env.AUTH_PROVIDER === 'zitadel' ? 'zitadel' : 'better-auth',
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    CONSOLE_IDENTITY_SECRET: requireEnv('CONSOLE_IDENTITY_SECRET'),
    CLERK_SECRET_KEY: process.env.CLERK_SECRET_KEY,
    ZITADEL_AUTHORITY: process.env.ZITADEL_AUTHORITY,
    ZITADEL_INTERNAL_URL: process.env.ZITADEL_INTERNAL_URL,
    ZITADEL_CLIENT_IDS: process.env.ZITADEL_CLIENT_IDS,
    ZITADEL_SERVICE_ACCOUNT_PAT: process.env.ZITADEL_SERVICE_ACCOUNT_PAT,
    ZITADEL_AUTH_PROJECT_ID: process.env.ZITADEL_AUTH_PROJECT_ID,
    CORS_ALLOWED_ORIGINS: process.env.CORS_ALLOWED_ORIGINS,
    CONNECTOR_ORIGIN: process.env.CONNECTOR_ORIGIN,
    CONNECTOR_INTERNAL_TOKEN: process.env.CONNECTOR_INTERNAL_TOKEN,
    WORKERS_AI_TOKEN: process.env.WORKERS_AI_TOKEN,
    AI_GATEWAY_ACCOUNT_ID: process.env.AI_GATEWAY_ACCOUNT_ID,
    IMAGE_CAPTION_PROVIDER: process.env.IMAGE_CAPTION_PROVIDER,
    IMAGE_CAPTION_MODEL: process.env.IMAGE_CAPTION_MODEL,
    ENHANCE_PARSE_TIMEOUT_MINUTES: process.env.ENHANCE_PARSE_TIMEOUT_MINUTES,
    AI_DEFAULT_MODEL: process.env.AI_DEFAULT_MODEL,
    LITELLM_PROXY_URL: process.env.LITELLM_PROXY_URL,
    LITELLM_MASTER_KEY: process.env.LITELLM_MASTER_KEY,
    TENANT_CREDENTIAL_ENCRYPTION_KEY: process.env.TENANT_CREDENTIAL_ENCRYPTION_KEY,
    AGENT_NAV_TOOL_LIMIT: process.env.AGENT_NAV_TOOL_LIMIT,
    AGENT_SUBSTANTIVE_TOOL_LIMIT: process.env.AGENT_SUBSTANTIVE_TOOL_LIMIT,
    AGENT_REASONING_EFFORT: process.env.AGENT_REASONING_EFFORT,
    AGENT_MAX_TOKENS: process.env.AGENT_MAX_TOKENS,
    AGENT_QUERY_ROW_LIMIT: process.env.AGENT_QUERY_ROW_LIMIT,
    AGENT_CHART_ROW_LIMIT: process.env.AGENT_CHART_ROW_LIMIT,
    AGENT_DIAG: process.env.AGENT_DIAG,
    CF_ACCESS_CLIENT_ID: process.env.CF_ACCESS_CLIENT_ID,
    CF_ACCESS_CLIENT_SECRET: process.env.CF_ACCESS_CLIENT_SECRET,
    // Found via real testing (GOOGLE_IDP_ID): both of these were present
    // in the container's actual environment (confirmed via the running
    // container's own process.env, e.g. compose env_file or a K8s Secret)
    // but never made it into this Env object, because this
    // buildEnv() function has its OWN separate explicit list -- adding a
    // key to the deployment's env source is necessary but not
    // sufficient; it also has to be added HERE, or the running app never
    // sees it despite the container's own process.env genuinely having
    // it. BREVO_API_KEY was missed when the invite-email feature
    // (org-admin.ts's handleAddOrgMember) was added -- meaning that
    // feature was likely silently broken (env.BREVO_API_KEY
    // undefined -> sendBrevoEmail's own "not configured" error, logged
    // but not surfaced to any operator) since it
    // shipped, not just now.
    BREVO_API_KEY: process.env.BREVO_API_KEY,
    GOOGLE_IDP_ID: process.env.GOOGLE_IDP_ID,
    APP_BASE_URL: process.env.APP_BASE_URL,
    MINIO_ENDPOINT: process.env.MINIO_ENDPOINT,
    MINIO_BUCKET: process.env.MINIO_BUCKET,
    MINIO_ACCESS_KEY: process.env.MINIO_ACCESS_KEY,
    MINIO_SECRET_KEY: process.env.MINIO_SECRET_KEY,
    AGENT_UPLOAD_MAX_BYTES: process.env.AGENT_UPLOAD_MAX_BYTES,
    AGENT_TRANSCRIBE_MAX_BYTES: process.env.AGENT_TRANSCRIBE_MAX_BYTES,
    INTERNAL_PURGE_TOKEN: process.env.INTERNAL_PURGE_TOKEN
  };
}

const env = buildEnv();

Bun.serve({
  port: Number(process.env.PORT ?? 8080),
  hostname: '0.0.0.0',
  idleTimeout: 120,
  async fetch(request): Promise<Response> {
    const start = performance.now();
    const url = new URL(request.url);

    const log = (status: number, extra?: string) => {
      const ms = Math.round(performance.now() - start);
      const line = `${request.method} ${url.pathname} ${status} ${ms}ms`;
      if (status >= 500) console.error(extra ? `${line} — ${extra}` : line);
      // 401s carry verifyBrowserIdentity's exact reason (expired token vs
      // signing-keys vs untrusted authority). Print it: without this the
      // access log can't distinguish "user's token expired" (harmless,
      // re-login fixes) from "server can't reach Zitadel" (outage — every
      // request 401s), and we once diagnosed a full outage blind because
      // of exactly that gap.
      else console.log(extra ? `${line} — ${extra}` : line);
    };

    if (request.method === 'OPTIONS') {
      const res = preflight(request, env);
      log(res.status);
      return res;
    }
    if (url.pathname === '/api/health') {
      const res = withCors(request, env, json({ success: true, data: { status: 'healthy' } }));
      log(res.status);
      return res;
    }

    // Better Auth (email/password + session + OIDC issuer). Mount the whole
    // `/api/auth/*` tree -- including `/api/auth/oauth2/*` -- on the
    // better-auth handler, which owns its routes AND its CORS headers
    // (do not wrap with withCors: duplicate ACAO headers break browsers).
    // Same-origin behind the console proxy, so session cookies are first-party.
    if (url.pathname === '/api/auth' || url.pathname.startsWith('/api/auth/')) {
      const res = await authHandler(env)(request);
      log(res.status);
      return res;
    }
    // Public, unauthenticated -- the console SPA fetches this on startup to
    // get the current Zitadel authority and client_id at runtime rather than
    // baking them in at build time. This prevents console login from breaking
    // after a Zitadel rebuild (which creates a new client_id that the old
    // static bundle wouldn't know about).
    if (
      request.method === 'GET' &&
      (url.pathname === '/api/public/zitadel-config' || url.pathname === '/api/public/auth-config')
    ) {
      const provider = env.AUTH_PROVIDER === 'zitadel' ? 'zitadel' : 'better-auth';
      // better-auth issuer: the auth baseURL itself (discovery lives at
      // {base}/.well-known/openid-configuration, verified live). The browser
      // reaches it through the console proxy, so the authority is the
      // console origin, never the gateway's.
      const issuer = provider === 'better-auth' ? authBaseURL(env) : '';
      const res = withCors(
        request,
        env,
        json({
          success: true,
          data: {
            provider,
            // Keep the legacy field names for the current console bundle;
            // Logto uses `authority` = issuer and `clientId` = SPA app id.
            authority: provider === 'better-auth' ? issuer : (env.ZITADEL_AUTHORITY ?? ''),
            clientId:
              provider === 'better-auth'
                ? 'console-spa'
                : (env.ZITADEL_CLIENT_IDS ?? '').split(',')[0].trim(),
            apiResource: undefined
          }
        })
      );
      log(res.status);
      return res;
    }
    // Public, unauthenticated -- called from chainlake-site (a marketing
    // site with no Zitadel session) before any identity is established.
    // Deliberately under /api/public/ so it's visually obvious in this
    // file, and everywhere else, that this route skips the identity check
    // every other route goes through below.
    if (url.pathname === '/api/public/leads') {
      let res: Response;
      try {
        res = withCors(request, env, await handleCreateLead(env, request));
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Lead submission failed.';
        console.error('POST /api/public/leads uncaught:', error);
        res = withCors(request, env, failure(msg, 502));
      }
      log(res.status);
      return res;
    }

    // Plan 009: internal purge authenticates via INTERNAL_PURGE_TOKEN, not
    // browser identity — handle before the 401 gate so the CronJob needs no
    // Zitadel session.
    if (request.method === 'POST' && url.pathname === '/api/internal/files/purge-expired') {
      try {
        const { handleInternalPurgeExpired } = await import('./api/agent-files');
        const res = withCors(request, env, await handleInternalPurgeExpired(env, request, url));
        log(res.status);
        return res;
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Gateway request failed.';
        console.error(`${request.method} ${url.pathname} uncaught:`, error);
        const res = withCors(request, env, failure(msg, 502));
        log(res.status, msg);
        return res;
      }
    }
    // Phase 4: scheduled dashboard refresh runner — same CronJob-token trust
    // class as the purge/sweep above (INTERNAL_PURGE_TOKEN, no Zitadel session).
    if (request.method === 'POST' && url.pathname === '/api/internal/dashboards/refresh-due') {
      try {
        const { handleRefreshDue } = await import('./api/dashboard-refresh');
        const res = withCors(request, env, await handleRefreshDue(env, request, url));
        log(res.status);
        return res;
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Gateway request failed.';
        console.error(`${request.method} ${url.pathname} uncaught:`, error);
        const res = withCors(request, env, failure(msg, 502));
        log(res.status, msg);
        return res;
      }
    }
    // Knowledge-base index sweeper — same CronJob-token trust class as the
    // purge above (INTERNAL_PURGE_TOKEN, no Zitadel session).
    if (request.method === 'POST' && url.pathname === '/api/internal/documents/process-pending') {
      try {
        const { handleInternalProcessPending } = await import('./api/documents');
        const res = withCors(request, env, await handleInternalProcessPending(env, request));
        log(res.status);
        return res;
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Gateway request failed.';
        console.error(`${request.method} ${url.pathname} uncaught:`, error);
        const res = withCors(request, env, failure(msg, 502));
        log(res.status, msg);
        return res;
      }
    }

    let identity: Identity;
    try {
      identity = isJwtBearer(request)
        ? await getIdentityProvider(env).resolveIdentity(env, request)
        : await verifyConsoleIdentity(request, env);
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unauthorized.';
      const res = withCors(request, env, failure(msg, 401));
      log(res.status, msg);
      return res;
    }
    try {
      const res = withCors(request, env, await route(request, env, identity, url));
      log(res.status);
      return res;
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Gateway request failed.';
      console.error(`${request.method} ${url.pathname} uncaught:`, error);
      const res = withCors(request, env, failure(msg, 502));
      log(res.status, msg);
      return res;
    }
  }
});

console.log(`chainlake-gateway listening on :${process.env.PORT ?? 8080}`);

// Batch 3 — account deletion sweep. The gateway is now a long-running
// container (not stateless per-request Cloudflare Workers), so a plain
// setInterval is the simplest fit here -- no separate K8s CronJob/extra
// deployment needed for something this infrequent and low-stakes to run a
// few minutes late. Runs once at startup (covers requests that became due
// while the gateway was down/restarting) and then every hour. Errors from
// an individual run must not crash the process -- there's always a next
// hour to retry, and runScheduledAccountDeletions() already isolates
// per-row failures from each other internally.
async function runAccountDeletionSweep(): Promise<void> {
  try {
    const { processed, failed } = await runScheduledAccountDeletions(env);
    if (processed > 0 || failed > 0) {
      console.log(`Account deletion sweep: ${processed} processed, ${failed} failed.`);
    }
  } catch (error) {
    console.error('Account deletion sweep failed.', error);
  }
}
void runAccountDeletionSweep();
setInterval(() => void runAccountDeletionSweep(), 60 * 60 * 1000);

// Notification Center Phase 1 — 90-day retention cleanup, confirmed in review. Same setInterval-on-a-long-running-container shape as the
// account deletion sweep just above (no separate K8s CronJob needed for
// something this infrequent/low-stakes); runs once at startup, then
// every 24h -- a day-scale cadence is plenty for a 90-day cutoff, no
// need to run it hourly like the deletion sweep, which has actual
// per-user deadlines to hit.
async function runNotificationCleanup(): Promise<void> {
  try {
    const { deleted } = await runNotificationCleanupSweep(env);
    if (deleted > 0) {
      console.log(
        `Notification cleanup sweep: ${deleted} recipient rows deleted (90-day retention).`
      );
    }
  } catch (error) {
    console.error('Notification cleanup sweep failed.', error);
  }
}
void runNotificationCleanup();
setInterval(() => void runNotificationCleanup(), 24 * 60 * 60 * 1000);

// AI Gateway edge keep-warm. User messages arrive minutes apart while the
// Cloudflare edge drops idle client connections (~100s), so without this
// every message pays a cold TLS handshake + edge setup (~1-1.4s measured
// live) instead of the warm ~0.2-0.4s. A tiny GET to LiteLLM's
// unauthenticated liveness endpoint exercises TCP + TLS + in-cluster
// routing — no inference, no cost, no secrets involved. Same
// setInterval-on-a-long-running-container shape as the sweeps above.
// (Previously warmed the Cloudflare AI Gateway edge; Batch 3 removed that
// transport, so the warmup moved to LiteLLM.)
const LITELLM_WARM_MS = 55_000;
async function warmLiteLLMEdge(): Promise<void> {
  const proxyUrl = env.LITELLM_PROXY_URL;
  if (!proxyUrl) return;
  try {
    const origin = new URL(proxyUrl).origin;
    await fetch(`${origin}/health/liveliness`, { signal: AbortSignal.timeout(10000) });
  } catch {
    /* best-effort only — a failed warmup must never affect traffic */
  }
}
setTimeout(() => {
  void warmLiteLLMEdge();
  setInterval(() => void warmLiteLLMEdge(), LITELLM_WARM_MS);
}, 10000);

// 进程护栏：客户端中途断开（硬刷新、关闭页面、取消上传）会让底层的
// Node 风格 stream 触发无监听器的 'error: aborted'，Bun 默认直接杀进程
// （exit 1 → CrashLoopBackOff）。这类瞬时网络错误不携带共享状态损坏，
// 记录后继续服务；其他未知异常仍走默认行为（退出，由 k8s 重启）。
function isTransientStreamError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return true;
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (
    typeof code === 'string' &&
    ['ECONNRESET', 'EPIPE', 'ECANCELED', 'ABORT_ERR'].includes(code)
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /aborted|aborting|socket hang up|connection (reset|refused|lost)|EPIPE|ECONNRESET/i.test(
    message
  );
}

process.on('uncaughtException', (error) => {
  if (isTransientStreamError(error)) {
    console.error('Transient client-disconnect, continuing to serve.', error);
    return;
  }
  console.error('Uncaught exception, exiting.', error);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  if (isTransientStreamError(reason)) {
    console.error('Transient rejected promise (client disconnect), continuing.', reason);
    return;
  }
  console.error('Unhandled rejection, exiting.', reason);
  process.exit(1);
});

// 优雅关闭：k8s 滚动更新时会先发 SIGTERM，给正在处理的请求一点缓冲时间，
// 再关连接池，避免直接砍断进行中的查询。
process.on('SIGTERM', async () => {
  await sql.end({ timeout: 10 });
  await notificationListenClient.end({ timeout: 10 });
  process.exit(0);
});
