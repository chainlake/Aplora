# Contributing to Chainlake Console

Thanks for your interest in contributing. This guide covers the workflow;
product context lives in `PRODUCT.md`, agent instructions in `AGENTS.md`,
and the user-facing overview in `README.md`.

## Prerequisites

- Node.js 24.18.0 (see `.nvmrc`)
- npm 11+
- A running Chainlake Gateway (or compatible backend) for real data; without
  one, only mocked/E2E flows work

## Setup

```bash
npm ci
cp env.example.txt .env.local   # then edit values for your machine
npm run dev                     # http://127.0.0.1:5173
```

Full stack (console + gateway + connector + Postgres + MinIO) via compose —
see [README](./README.md) → Quick start (full stack) and [`.env.example`](./.env.example).
The console itself needs no backend to develop against: E2E and most flows
run against route mocks.

## Before opening a PR

Run the same gates CI runs (`.github/workflows/quality-gates.yml`):

```bash
npm run lint
npm run typecheck
npm run lint:tokens   # hardcoded-style counts must not grow
npm run test:unit
npx playwright test e2e/p0-core.spec.ts
```

Keep `package-lock.json` `resolved` URLs on the public registry
(`registry.npmjs.org`); internal mirrors break installs for everyone else.

## Conventions (enforced in review)

- **SPA only**: no server routes, Worker handlers, secrets, or `next/*`
  imports. Gateway calls stay in the browser-safe service/client layer.
- **i18n**: every user-visible string goes through `src/locales/en.json` +
  `src/locales/zh.json` with i18next `{{var}}` syntax. No hard-coded copy in
  JSX, attributes, placeholders, or toasts.
- **Design tokens**: reuse `src/components/ui/*` and theme tokens — no
  hard-coded colors/spacing/font-sizes, no new UI libraries without an
  approved reason. See `docs/design/DESIGN.md`.
- **Destructive actions**: use the shared `ConfirmDeleteDialog` tiers
  (see `AGENTS.md`). Never `window.confirm` or hand-rolled dialogs.
- **Tests**: behavior changes ship with tests (P0 E2E for user flows, `*.test.ts`
  unit files next to source). E2E uses fixed mock fixtures — no real
  credentials, ever.
- **Commits/PRs**: branch from `main`, keep changes focused, describe the
  user-visible effect and the verification you ran.

## Reporting issues

Include the commit SHA, browser + viewport, repro steps, and (for UI bugs)
light/dark screenshots. Redact tokens, cookies, and personal data from
logs and screenshots.
