# Chainlake Gateway

Backend-for-frontend API for Chainlake Console: OIDC session validation, governed data access, AI streaming, notifications, and platform configuration.

This directory is a monorepo snapshot of the gateway service. The console (repo root) talks to it over same-origin `/api`, reverse-proxied by the console's nginx to the `gateway` compose service.

## Run

Standalone (needs Postgres + env, see repo-root [`.env.example`](../.env.example)):

```bash
bun install --frozen-lockfile
bun run scripts/apply-pg-schema.ts   # idempotent migrations
bun run src/server.ts                # :8080
```

Or via compose from the repo root: `docker compose up --build` (starts postgres, minio, connector, migrate, gateway, console).

## Layout

```text
src/
├── agents/        # AI agent orchestration, tools, chart specs
├── api/           # HTTP route handlers (/api/*)
├── auth/          # Console/Gateway identity verification
├── connectors/    # Connector client (calls the connector service)
├── identity/      # Logto / Zitadel identity providers
├── lib/           # Postgres adapter, crypto, utilities
├── notifications/ # Notification center + SSE stream
├── permissions/   # Authorization
├── sql/           # SQL policy layer
└── server.ts      # Entrypoint (:8080, /api/health)
scripts/            # Migrations (apply-pg-schema.ts), parity/verify helpers
migrations-pg/      # Postgres schema (idempotent; applied by compose `migrate`)
```

## Configuration

All configuration is environment variables (see `src/types.ts` for the full `Env` shape and `.env.example` at the repo root). The essentials:

| Variable | Purpose |
| --- | --- |
| `DATABASE_HOST/PORT/NAME/USER`, `CHAINLAKE_DB_PASSWORD` | Postgres (compose default: `postgres:5432`) |
| `CONNECTOR_ORIGIN`, `CONNECTOR_INTERNAL_TOKEN` | Connector service (compose default: `http://connector:8000`) |
| `AUTH_PROVIDER` (`logto`/`zitadel`) + issuer vars | External OIDC IdP (bring your own) |
| `LITELLM_PROXY_URL`, `LITELLM_MASTER_KEY` | LLM inference for the AI agent |
| `MINIO_ENDPOINT/ACCESS_KEY/SECRET_KEY/BUCKET` | S3-compatible storage for uploads |
| `TENANT_CREDENTIAL_ENCRYPTION_KEY`, `INTERNAL_PURGE_TOKEN` | App secrets (generate real values) |

Unset optional integrations (Cloudflare Workers AI, Brevo, SLayer, Google IdP) degrade gracefully.
