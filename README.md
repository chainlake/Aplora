# Aplora

> **AI-powered Data App Platform** — Turn business data and knowledge into intelligent applications. Maintained by [Chainlake](https://github.com/chainlake).

[![Quality Gates](https://github.com/chainlake/Aplora/actions/workflows/quality-gates.yml/badge.svg)](https://github.com/chainlake/Aplora/actions/workflows/quality-gates.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![React 19](https://img.shields.io/badge/React-19-149eca?logo=react&logoColor=white)](https://react.dev/)
[![Vite 7](https://img.shields.io/badge/Vite-7-646cff?logo=vite&logoColor=white)](https://vite.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node 24](https://img.shields.io/badge/Node-24.18.0-339933?logo=node.js&logoColor=white)](./.nvmrc)
<a href='https://github.com/chainlake/Aplora'><img src='https://img.shields.io/github/stars/chainlake/Aplora?style=social' alt='GitHub stars' /></a>

Connect databases and knowledge bases. Build business context with semantic intelligence. Use AI to explore, analyze, and create interactive data applications.

## Three core capabilities

1. **Connect & Understand** — Connect structured and unstructured data sources and understand their business context.
2. **Analyze & Reason** — Use semantic models, ontology and AI agents to produce grounded business insights.
3. **Build Data Apps** — Transform insights into interactive, reusable data applications.

Aplora is an AI-powered Data App Platform, shipped as a **monorepo** with its frontend and backend services:

- **Console** (repo root) — static React SPA. Ships as static files with no backend code and no baked-in secrets.
- **[`gateway/`](./gateway/)** — Bun backend-for-frontend API: OIDC session validation, governed data access, AI streaming, notifications, platform configuration.
- **[`connector/`](./connector/)** — Python database bridge, called only by the gateway. Never exposed to browsers.

> Placeholder domains such as `https://app.example.com` (this app) and `https://gateway.example.com` (the Gateway API) are used below as illustrations. Real deployment URLs are injected at deploy time and are never baked into the bundle.

## Table of contents

- [Three core capabilities](#three-core-capabilities)
- [Features](#features)
- [Architecture](#architecture)
- [Quick start (full stack)](#quick-start-full-stack)
- [Quick start (console only)](#quick-start-console-only)
- [Configuration](#configuration)
- [Development](#development)
- [Testing](#testing)
- [Deployment](#deployment)
- [Project structure](#project-structure)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Security](#security)
- [License](#license)
- [Acknowledgments](#acknowledgments)

## Features

- **🤖 AI Agent** — natural-language chat over workspace data: SQL generation, tool calls, streaming responses, and charts.
- **📚 Catalog** — metadata browser for databases, tables, schemas, and table details.
- **📓 Notebooks** — standalone SQL exploration workspace (list + cell detail).
- **📊 Dashboards** — saved charts and editable sheets (`react-grid-layout` + Recharts).
- **🧠 Knowledge & Models** — knowledge bases over unstructured assets; metrics / semantic-layer canvas.
- **🔌 Data sources & Prep** — lakehouse / warehouse connections and prep pipelines.
- **⚙️ Platform** — workspace switching, team management, usage/billing, notifications, AI provider connections, account preferences (profile, security keys, connected accounts), system/light/dark themes, English/Chinese UI, and a `kbar` command menu.

## Architecture

```text
Browser
  └─ Console SPA (React + Vite static files, served by nginx)
       ├─ Email/password sign-in (console-hosted form, better-auth session),
       │  then plain OIDC (oidc-client-ts; issuer resolved at runtime):
       │  user profile, organizations
       └─ Gateway (same-origin /api reverse proxy, no CORS):
          authenticated APIs, AI streaming, metadata, query execution,
          dashboards, and platform configuration
            ├─ Connector (internal): MySQL/PostgreSQL/ClickHouse/… bridges
            ├─ Postgres (+ pgvector): platform state, agent threads, audit
            └─ S3-compatible object store (dev: RustFS; prod: managed S3/MinIO)
```

Key principle: the browser only ever talks to the **same origin**. The Gateway base path and the OIDC provider configuration are resolved **at runtime** (`/api/public/auth-config`), so production builds bake in no per-environment values. Server credentials, provider keys, database credentials, and management tokens live in the Gateway / cluster secrets — never in this repository.

## Quick start (full stack)

One command boots console + gateway + connector + Postgres + S3:

```bash
cp .env.example .env   # fill in REQUIRED secrets (see comments)
docker compose up --build
# open http://localhost:8080, sign up with any email + password
```

The compose stack applies gateway migrations automatically (`migrate` service) and creates the object-storage bucket (`s3-init`). Identity is self-hosted (better-auth inside the gateway — no external IdP needed). What you may still **bring yourself** (all optional, documented in [`.env.example`](./.env.example)):

- **LLM inference** (LiteLLM proxy recommended) — required for the AI agent. Without it the app boots, but AI chat returns errors.
- **External OIDC** (Zitadel) — legacy alternative to the built-in provider.
- **Managed S3/MinIO**, **Cloudflare Workers AI**, **Brevo email**, **SLayer** — production hardening / optional features.

## Quick start (console only)

**Prerequisites:** Node.js 24.18.0 (see [`.nvmrc`](./.nvmrc)) and npm 11+. For real data you also need a running Aplora Gateway (or compatible backend) — without one, only mocked/E2E flows work.

```bash
npm ci
cp env.example.txt .env.local   # then edit values for your machine
npm run dev                     # http://127.0.0.1:5173
```

## Configuration

Browser build variables (local development only, via `.env.local`; see [`env.example.txt`](./env.example.txt) for the full list):

| Variable | Purpose | Example |
| --- | --- | --- |
| `VITE_GATEWAY_BASE_URL` | Gateway address for local dev (production uses same-origin `/api`) | `http://localhost:8080` |
| `VITE_AUTH_PROVIDER` | OIDC provider, local-dev fallback (`better-auth` default, `zitadel` legacy) | `better-auth` |
| `VITE_AUTH_AUTHORITY` | OIDC issuer, local-dev fallback | `http://localhost:8080/api/auth` |
| `VITE_AUTH_CLIENT_ID` | OIDC client id, local-dev fallback | `console-spa` |

Rules:

- Only publishable values belong here. **Never** put provider API keys, service-user secrets, database credentials, or any Gateway secret into the SPA or build variables.
- Production builds intentionally bake in **no** per-environment values: the `Dockerfile` empties all `VITE_*` auth/gateway variables, and the browser resolves the Gateway endpoint (same-origin `/api`) and authentication from `/api/public/auth-config` at runtime.

## Development

| Command | Purpose |
| --- | --- |
| `npm run dev` | Run the Vite development server. |
| `npm run build` | Build the static production bundle into `dist/`. |
| `npm run start` | Preview the built SPA locally. |
| `npm run lint` / `npm run lint:fix` / `npm run lint:strict` | Run Oxlint / auto-fix / warnings-as-errors. |
| `npm run lint:tokens` | Design-token ratchet: hardcoded-style counts must not grow. |
| `npm run typecheck` | Run `tsc --noEmit`. |
| `npm run test:unit` | Run unit tests colocated with source (`*.test.ts`). |
| `npm run format` / `npm run format:check` | Format sources / verify formatting. |
| `npm run gen:i18n-keys` | Regenerate i18n key metadata. |
| `npm run storybook` / `npm run build-storybook` | Component workshop. |

Conventions (enforced in review — see [`CONTRIBUTING.md`](./CONTRIBUTING.md) and [`AGENTS.md`](./AGENTS.md)):

- **SPA only**: no server routes, worker handlers, secrets, or `next/*` imports. Gateway calls stay in the browser-safe service/client layer.
- **i18n**: every user-visible string goes through `src/locales/en.json` + `src/locales/zh.json` (i18next `{{var}}` syntax).
- **Design tokens**: reuse `src/components/ui/*` and theme tokens — no hard-coded colors/spacing/font-sizes, no new UI libraries without an approved reason.
- **Destructive actions** use the shared `ConfirmDeleteDialog` (tiers documented in `AGENTS.md`) — never `window.confirm` or hand-rolled dialogs.
- Keep `package-lock.json` `resolved` URLs on the public registry (`registry.npmjs.org`); internal mirrors break installs for everyone else.

## Testing

- **Unit**: `npm run test:unit` — colocated `*.test.ts` files (276 tests, run with Node's built-in runner).
- **E2E**: `npx playwright test` — Playwright specs under [`e2e/`](./e2e/) with a mocked backend (fixed fixtures, stubbed OIDC session, zero real LLM calls), so no secrets or external auth service are needed. The P0 core suite is `e2e/p0-core.spec.ts` (`--project=chromium-1280`).
- **Grounding eval**: `python3 evals/check-grounding.py` — static, no-LLM fixture check.
- **Gates**: every pull request runs [Quality Gates](.github/workflows/quality-gates.yml): lint, typecheck, token guard, unit tests, grounding eval, and the P0 core E2E.

## Deployment

Any static file server can host the `dist/` output. The reference [`Dockerfile`](./Dockerfile) builds a two-stage image:

1. **Build** (`node:22-alpine`): `npm ci` + `npm run build` with all `VITE_*` auth/gateway variables emptied, so no environment is baked into the bundle.
2. **Serve** (`nginx:alpine` on port 8080): serves `dist/` with SPA fallback to `index.html`, and reverse-proxies `/api/` to the Gateway service so browser and API stay same-origin (no CORS).

The Gateway upstream is a runtime setting (`GATEWAY_UPSTREAM`, rendered into the nginx config by the stock entrypoint via `envsubst`):

```bash
docker build -t aplora .
docker run -p 8080:8080 \
  -e GATEWAY_UPSTREAM=gateway.internal:8080 \
  aplora
```

The default is a placeholder and serves no real traffic until you override it. The image carries no runtime application secrets and no per-environment configuration; Gateway deployment and its secrets live outside this repository.

## Project structure

```text
src/                 # Console SPA (features, components, lib, locales, styles)
gateway/             # Bun backend-for-frontend API (server.ts :8080, /api/health)
connector/           # Python DB bridge (uvicorn :8000, /health)
vite.config.mts      # SPA build configuration (only `@` alias; no server code)
Dockerfile           # Console multi-stage static build + nginx image
compose.yaml         # Full-stack orchestration (console/gateway/connector/postgres/s3)
.env.example         # Compose configuration template (copy to .env)
cloudflare-worker/   # Optional edge warmup worker (pre-warms Vite chunks)
e2e/                 # Playwright specs (mocked backend) + fixtures
docs/                # Design system, quality gates, and operations guides
```

Runtime model: Vite → static `dist/` → static file server. The Gateway remains the only backend runtime for the Console; do not add server routes, worker handlers, or secrets to this repository.

## Documentation

- [`PRODUCT.md`](./PRODUCT.md) — product definition (positioning, users, modules, workflows).
- [`docs/design/DESIGN.md`](./docs/design/DESIGN.md) — normative design system spec.
- [`docs/quality/`](./docs/quality/) — quality gates, baselines, and test-account conventions.
- [`cloudflare-worker/`](./cloudflare-worker/) — optional edge warmup worker.
- [Changelog](./CHANGELOG.md)

## Contributing

Contributions are welcome! Please read [`CONTRIBUTING.md`](./CONTRIBUTING.md) first — it covers setup, the PR gates, and the conventions enforced in review. By participating you agree to keep the conversation respectful and to never commit secrets, credentials, or real user data.

## Security

If you discover a security issue, **do not open a public issue** — please use GitHub's private vulnerability reporting instead. Details in [`SECURITY.md`](./SECURITY.md).

## License

MIT — see [LICENSE](./LICENSE).

## Acknowledgments

Aplora began from [Kiranism's Next Shadcn Dashboard Starter](https://github.com/Kiranism/next-shadcn-dashboard-starter) and has since been rebuilt into the Aplora SPA. Thanks to the upstream template authors — and to every contributor who helps improve this project.
