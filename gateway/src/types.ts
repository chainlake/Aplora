import type { D1LikeDatabase } from './lib/db-postgres-adapter';

export interface Env {
  DB: D1LikeDatabase;
  /** Cloudflare Hyperdrive binding — the Postgres connection pool. */
  HYPERDRIVE: Hyperdrive;
  /** Identity adapter selection: 'zitadel' (legacy) or 'logto'. */
  AUTH_PROVIDER?: 'zitadel' | 'logto';
  /** Logto public endpoint, e.g. http://localhost:30090. */
  LOGTO_ENDPOINT?: string;
  /** In-cluster base URL for discovery/JWKS/Management API, e.g.
   *  http://logto:3001. When unset, the public
   *  endpoint is used (works only if that URL is reachable from the pod). */
  LOGTO_INTERNAL_URL?: string;
  /** Logto OIDC issuer; defaults to `${LOGTO_ENDPOINT}/oidc`. */
  LOGTO_ISSUER?: string;
  /** API resource indicator the console requests, e.g. https://api.example.com. */
  LOGTO_API_RESOURCE?: string;
  /** Public SPA application id (safe to expose). */
  LOGTO_CONSOLE_CLIENT_ID?: string;
  /** M2M app credentials for the Management API (server-side secrets). */
  LOGTO_MANAGEMENT_CLIENT_ID?: string;
  LOGTO_MANAGEMENT_CLIENT_SECRET?: string;
  /** Management API resource indicator; defaults to `${LOGTO_ENDPOINT}/api`. */
  LOGTO_MANAGEMENT_RESOURCE?: string;
  /** Organization role names used by the adapter (defaults: org_admin/org_member). */
  LOGTO_ORG_ADMIN_ROLE?: string;
  LOGTO_ORG_MEMBER_ROLE?: string;
  CONSOLE_IDENTITY_SECRET: string;
  /** @deprecated Clerk migration in progress — no longer read by
   *  browser-identity.ts. Left in Env/buildEnv until every remaining Clerk
   *  reference across the three repos is gone, then remove in one pass. */
  CLERK_SECRET_KEY?: string;
  /** Zitadel instance domain, e.g. https://xxx-xxxx.zitadel.cloud — no
   *  trailing slash needed, browser-identity.ts normalizes it either way. */
  ZITADEL_AUTHORITY?: string;
  /** Optional in-cluster base URL for server-to-server Zitadel API calls,
   *  e.g. http://zitadel-proxy.zitadel.svc.cluster.local:8080. When set,
   *  browser-identity.ts / org-admin.ts / self-service.ts route their
   *  Zitadel API calls through it (with the public authority's hostname
   *  as the Host header) instead of hairpinning pod -> egress ->
   *  Cloudflare -> tunnel -> back into the cluster (~9s measured live).
   *  Token `iss` validation still uses ZITADEL_AUTHORITY; browser-facing
   *  URLs are unaffected. Unset = previous behavior (direct authority). */
  ZITADEL_INTERNAL_URL?: string;
  /** Comma-separated client_ids trusted to have minted the access token —
   *  the dev Application's and prod Application's client_id. Empty means
   *  "trust any client_id from this authority", which is intentionally
   *  allowed (not required) so local dev doesn't hard-fail if this isn't
   *  set yet; DO set it before this goes anywhere near production traffic. */
  ZITADEL_CLIENT_IDS?: string;
  /** Personal Access Token for the `chainlake-gateway-org-admin` Zitadel
   *  Service User (IAM_OWNER). SECRET — lives in Infisical /gateway, not
   *  the plain gateway-config ConfigMap (unlike ZITADEL_AUTHORITY/
   *  ZITADEL_CLIENT_IDS, which aren't confidential). Used ONLY by
   *  src/api/org-admin.ts for the Part B org-management proxy — every
   *  other Zitadel call in this codebase uses the calling user's own
   *  token, never this one. See that file's header comment for the
   *  authorization model that keeps this from becoming a privilege
   *  escalation path. */
  ZITADEL_SERVICE_ACCOUNT_PAT?: string;
  /** The chainlake-auth Project's ID — the Project that owns the
   *  `platform_admin` (Zitadel Project Role) and the `org:admin`/`org:member`
   *  (per-org Zitadel Authorizations on that Project) custom roles. Required
   *  to scope every UserGrant/Authorization list-or-mutate call in
   *  org-admin.ts to grants on THIS project; without it, a generic
   *  "list this user's authorizations" call would also surface grants on
   *  unrelated projects if any ever exist. Not a secret — same category
   *  as ZITADEL_CLIENT_IDS. */
  ZITADEL_AUTH_PROJECT_ID?: string;
  /** Brevo API key (SECRET, Infisical /gateway) -- used ONLY for emails
   *  this app sends itself (org invitations, etc.), bypassing Zitadel's
   *  own notification system entirely. Zitadel only supports ONE active
   *  SMTP provider/sender identity at a time (confirmed from
   *  zitadel.com/docs), so it can't give different Chainlake features
   *  their own sender address (invitations@ vs notifications@ vs
   *  noreply@, matching what Clerk did) -- that only works for emails we
   *  send directly via Brevo's own API, not anything Zitadel triggers
   *  natively (registration verification, password reset via its login
   *  UI). See src/lib/brevo.ts. */
  BREVO_API_KEY?: string;
  /** Zitadel's internal ID for the Google Identity Provider configured on
   *  this instance (visible in the Zitadel console URL when viewing that
   *  provider's settings) -- not a secret, but instance-specific and
   *  opaque, so it's config, not something to derive/guess in code. Used
   *  by connected-accounts.ts to start a Google account-linking intent
   *  for a specific, known provider rather than looking one up by name
   *  on every request. */
  GOOGLE_IDP_ID?: string;
  /** Public product URL (Batch 3 console→app migration, D2): every
   *  user-facing absolute link the gateway emits (email buttons, Google
   *  account-linking landing pages) is derived from this via
   *  src/lib/app-url.ts. Absent = default https://app.example.com. */
  APP_BASE_URL?: string;
  CORS_ALLOWED_ORIGINS?: string;
  CONNECTOR_ORIGIN?: string;
  /** SLayer sidecar base URL (compiler mode). Defaults to
   *  `http://slayer:5143` on the compose network. The gateway is the
   *  sidecar's only caller (SLayer REST has no auth of its own). Set
   *  SLAYER_ORIGIN (or equivalent) when the sidecar lives elsewhere. */
  SLAYER_ORIGIN?: string;
  /** query_file connector timeout in ms (default 30000, capped at 300000). */
  CONNECTOR_QUERY_TIMEOUT_MS?: string;
  /** query_file retry backoff in ms between the two attempts (default 1000). */
  CONNECTOR_QUERY_RETRY_DELAY_MS?: string;
  /** Shared secret sent as X-Internal-Token to connector — see the
   *  CONNECTOR_INTERNAL_TOKEN comment in chainlake-connector's main.py for
   *  why this exists (connector has no auth of its own otherwise). */
  CONNECTOR_INTERNAL_TOKEN?: string;
  /** Cloudflare API token scoped to Workers AI (embeddings/rerank/whisper).
   * This is the ONLY remaining Cloudflare credential (Batch 3 removed the
   * AI Gateway transport entirely) — those three routes call
   * api.cloudflare.com directly and never went through the gateway. */
  WORKERS_AI_TOKEN?: string;
  /** Cloudflare account id — still required to build Workers AI `/ai/run/`
   * URLs. The AI_GATEWAY_ID sibling (gateway instance id) is gone with the
   * gateway transport. */
  AI_GATEWAY_ACCOUNT_ID?: string;
  /** Parallel embedding batches (default 3, max 8) — see embedConcurrency. */
  EMBED_CONCURRENCY?: string;
  /** Image caption provider: litellm | workers-ai | auto (default). */
  IMAGE_CAPTION_PROVIDER?: string;
  /** LiteLLM-side vision model name for image captions (ops-configured). */
  IMAGE_CAPTION_MODEL?: string;
  /** Docling enhance parse budget in minutes (default 45). */
  ENHANCE_PARSE_TIMEOUT_MINUTES?: string;
  AI_DEFAULT_MODEL?: string;
  // LiteLLM proxy (Batch 2 pilot, Batch 3 the only inference transport):
  // all platform inference routes through it.
  LITELLM_PROXY_URL?: string;
  LITELLM_MASTER_KEY?: string;
  // Base64-encoded 32-byte master key (Cloudflare Worker secret) used to
  // envelope-encrypt Org/Personal provider credentials (tenant_provider_credentials).
  // Set via `wrangler secret put TENANT_CREDENTIAL_ENCRYPTION_KEY`.
  TENANT_CREDENTIAL_ENCRYPTION_KEY?: string;
  AGENT_NAV_TOOL_LIMIT?: string;
  AGENT_SUBSTANTIVE_TOOL_LIMIT?: string;
  AGENT_PATCH_MAX_RETRIES?: string;
  /** Total fetch attempts for connector /execute (default 2, clamped 1..3). */
  CONNECTOR_RETRIES?: string;
  AGENT_REASONING_EFFORT?: string;
  AGENT_MAX_TOKENS?: string;
  AGENT_QUERY_ROW_LIMIT?: string;
  AGENT_CHART_ROW_LIMIT?: string;
  // Set to "1" or "true" to emit per-step serialization timing via `diag` SSE events.
  // Never set in production; intended only for local dev / CPU-profiling sessions.
  AGENT_DIAG?: string;
  /** P2: "1" restores pre-P2 auto re-injection of thread history images
   *  (default off — view_image + manifest cover follow-ups on demand). */
  AGENT_HISTORY_IMAGES_AUTO?: string;
  /** P2: per-turn file manifest budget (chars, default 6000). */
  AGENT_MANIFEST_MAX_CHARS?: string;
  /** P2: small current-turn doc inline threshold (chars, default 4000). */
  AGENT_MANIFEST_INLINE_DOC_CHARS?: string;
  /** P2: history budget (chars, default 24000). */
  AGENT_HISTORY_MAX_CHARS?: string;
  /** P2: cheap model for lazy document summaries (via LiteLLM proxy). */
  DIGEST_SUMMARY_MODEL?: string;
  /** P3: session OCR caps (defaults: 200 pages, 1 running/user, 3/org). */
  OCR_MAX_PAGES?: string;
  OCR_MAX_RUNNING_PER_USER?: string;
  OCR_MAX_RUNNING_PER_ORG?: string;
  /** F3: OCR running-state TTL ms (default 3600000 = 60min). */
  OCR_RUNNING_TIMEOUT_MS?: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  /** Plan 006 (composer file storage): MinIO S3 endpoint + bucket for
   *  agent uploads. Endpoint is a plain ConfigMap value
   *  (http://minio.minio.svc.cluster.local:9000 in-cluster); the two
   *  credential fields are SECRETs from Infisical /minio via gateway-secret. */
  MINIO_ENDPOINT?: string;
  MINIO_BUCKET?: string;
  MINIO_ACCESS_KEY?: string;
  MINIO_SECRET_KEY?: string;
  /** S3 SigV4 region for the object store client. Defaults to `us-east-1`
   *  (MinIO behavior preserved); set `auto` for Cloudflare R2. */
  S3_REGION?: string;
  /** Max multipart upload body for POST /api/ai-chat/files (bytes). */
  AGENT_UPLOAD_MAX_BYTES?: string;
  /** Max multipart audio body for POST /api/ai-chat/transcribe (bytes). */
  AGENT_TRANSCRIBE_MAX_BYTES?: string;
  /** CronJob token for POST /api/internal/files/purge-expired (SECRET, Infisical /gateway). */
  INTERNAL_PURGE_TOKEN?: string;
  /** Phase B E2E: "1" routes /api/ai-chat/stream{,-v2} to the deterministic
   *  mock in src/api/mock-llm.ts (no LiteLLM/connector traffic, no tokens).
   *  NEVER set in production. */
  E2E_MOCK_LLM?: string;
}

export interface Identity {
  sub: string;
  orgId: string;
  organizationId?: string;
  organizationRole?: string;
  /** All orgs the user has any grant in, deduped — not just the one
   *  resolved as "active" for this request. Populated by
   *  verifyBrowserIdentity (Zitadel); undefined for Console-issued
   *  identity assertions, which don't carry this. Powers GET /api/orgs/mine. */
  organizations?: { id: string; name?: string; role: string }[];
  platformRole: 'platform_admin' | 'user';
  exp: number;
  connection?: { url: string; username: string; password: string; database?: string };
}

export interface QueryResult {
  data?: Record<string, unknown>[];
  meta?: { name: string; type: string }[];
  rows?: number;
  stats?: { rows_read?: number; bytes_read?: number };
}

export interface AgentToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface AgentMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_call_id?: string;
  tool_calls?: AgentToolCall[];
}

export interface AgentProfile {
  id: string;
  name: string;
  instructions: string;
}
