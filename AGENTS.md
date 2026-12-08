# Chainlake Console agent guide

## Runtime architecture

This repository builds a Vite + React Router static SPA. Any static file
server can host the generated `dist/` files; the reference `Dockerfile`
builds a two-stage nginx image (build with all `VITE_*` auth/gateway
variables emptied, serve `dist/` with `/api/` reverse-proxied to the
Gateway service configured at deploy time via `GATEWAY_UPSTREAM`).
Chainlake Gateway is the backend-for-frontend API
and owns all privileged server work, including OIDC session validation, data access,
AI streaming, and provider configuration.

Do not add server routes, Worker handlers, server secrets, or Next.js runtime
code to this repository.

## Commands

```bash
npm ci
npm run dev
npm run build
npm run lint
npm run format
```

> `package-lock.json` `resolved` URLs must stay on the public registry
> (`registry.npmjs.org`). If your local npm uses an internal mirror, it
> silently writes mirror URLs into the lockfile and the Docker/CI build
> fails with `ENOTFOUND` outside that network. Either `npm install
> --registry=https://registry.npmjs.org ...` for dependency changes or fix
> up the `resolved` entries before pushing (keep `integrity` untouched —
> it is content-addressed and mirror-independent).

The production build output is `dist/`. See `README.md` → Deployment for
how to build and serve it (any static host works; the reference
`Dockerfile` documents the nginx + `GATEWAY_UPSTREAM` setup).

## Environment

Only browser-safe build variables are allowed, and production builds bake in
no per-environment values: the `Dockerfile` empties all `VITE_*` auth/gateway
variables at build time, and the browser resolves authentication and the
Gateway endpoint at runtime (same-origin `/api`, auth config from
`/api/public/auth-config`). For local development only, `.env.local`
(see `env.example.txt`) may carry:

```env
VITE_GATEWAY_BASE_URL=http://localhost:8080
VITE_AUTH_PROVIDER=better-auth
VITE_AUTH_AUTHORITY=http://localhost:8080/api/auth
```

Never place PATs, AI provider keys, Cloudflare management tokens,
or data-service credentials in the repository or any build variables.
See `docs/zitadel_setup.md` for the full setup guide.

## Source layout

```text
src/spa/        Vite entrypoint and SPA-only router/link/dynamic/image helpers
src/features/   Product features
src/components/ Shared UI, layout, forms, and themes
src/config/     Navigation and infobar configuration
src/lib/        Browser-safe Gateway client and utilities
src/styles/     Theme tokens and global styles
```

## Conventions

- Use React Router through the helpers in `src/spa/` when a compatibility API
  is required; do not import from `next/*`.
- Authentication goes through OIDC via `oidc-client-ts` (see
  `src/lib/auth/zitadel-config.ts`). The provider is resolved at runtime from
  `/api/public/auth-config` (`zitadel` or `logto`; Logto is current, Zitadel
  paths are the legacy fallback). There are no Clerk dependencies or
  imports left in this repo (app, e2e, or config) — do not reintroduce any.
  Never import from `@clerk/nextjs` (this is a Vite SPA, not Next.js).
- Use `cn()` for conditional class names.
- Register icons through `src/components/icons.tsx`; do not import an icon
  package directly in feature components.
- Keep Gateway calls in the existing browser-safe service/client layer.
- Monorepo services (`gateway/`, `connector/`) are separate deployables with
  their own Dockerfiles; orchestrate them with root `compose.yaml` + `.env`
  (see `.env.example`). Console talks to the gateway only via same-origin `/api`.
- Console gates (`lint`/`typecheck`/`test:unit`/`format`) intentionally exclude
  `gateway/` and `connector/` (see `tsconfig.json`, `.oxlintrc.json`, and the
  `format` script): each service keeps its own toolchain (Bun / uv).
  Cross-service contract changes go through the committed mirror files
  (`src/features/ai-agent/dashboard/spec-v2*.ts`, synced via
  `npm run sync:dashboard-spec`).
- Never commit `.env`, real credentials, or IdP/LLM keys. Externals (OIDC
  issuer, LiteLLM) are documented in `.env.example`, never baked in.
- Preserve the feature-based structure and run `npm run build && npm run lint`
  after functional changes.
- Branch before any repo change: create a feature branch (or worktree) first;
  never commit directly to `main` and never touch another session's uncommitted
  changes. QA/audit roles stay read-only (see below).

## Delete confirmations

All destructive confirmations go through the shared
`src/components/confirm-delete-dialog.tsx` (`ConfirmDeleteDialog`).
Do not assemble `AlertDialog`/`Dialog` primitives by hand for deletes,
do not use inline two-click confirms, and never use `window.confirm`
(it breaks the visual language and its buttons are not localizable).

Pick the tier by blast radius:

- **L1 — low-stakes / recoverable** (chat thread, session revoke, disconnect,
  dashboard variable): single click. `title` + short `description`,
  no `requireText`.
- **L2 — hard-to-recover named resource** (file, project, provider,
  dashboard, folder): single click, but the `description` must name the
  resource. Deleting a **project** additionally requires `requireText`
  set to the project name (same bar as org deletion).
- **L3 — workspace/account scope, irreversible** (organization, account):
  typed confirmation via `requireText` (org: the org name; account: the
  fixed `DELETE` literal, which has no name to type) plus `requireLabel`.

The dialog's confirm button is always solid destructive red; do not
override its style per call site.

## UI changes (design system)

- Read `docs/design/DESIGN.md` before any UI change; its §9 checklist gates the work.
- Reuse `src/components/ui/*` and `chainlake.css` tokens. No hardcoded colors/spacing/font-sizes,
  no new UI libraries, no new CSS variables without a written reason confirmed by the user.
  Exemptions are listed in `DESIGN.md` Appendix A (echarts adapter, vendor brand colors,
  runtime-dynamic values); exempt spots must carry a code comment with the reason.
- New custom components need a written justification (why existing `ui/*` can't cover it).
- New visual patterns follow `docs/design/reference-workflow.md` (analysis → mockup → confirm → implement).
- Destructive confirmations: shared `ConfirmDeleteDialog` only (tiers already defined above).
- Every UI change: `npm run lint:tokens` (ratchet: counts must not grow vs
  `docs/design/token-baseline.json`) + screenshot self-check at 1280/768/390 in light+dark,
  max 3 iterations; attach results to the change report. If no browser/login is available,
  mark steps "to be done manually" with exact steps instead of pretending.
- Copy: all user-facing text via i18n (`en`+`zh`, i18next `{{var}}`), never expose raw stacks;
  one term per concept (see DESIGN §8).
- Permanent step-by-step workflow (before/during/after, audit guide, new-route checklist):
  `UI-WORKFLOW.md`.

## Language and i18n rules

1. All user-visible text must go through i18n (`src/locales/en.json` +
   `src/locales/zh.json`, used via `useTranslation()`/`t()`). Never leave
   hard-coded natural language (any language) in JSX text, `title` /
   `aria-label` / `placeholder` / `alt` attributes, or `toast.*` calls.
2. Use i18next syntax only: `{{var}}` interpolation and `_one` / `_other`
   plural suffixes. Never use ICU (`{x, plural, ...}`) or single-brace
   (`{var}`) placeholders — they render literally.
3. Chinese is allowed only in: locale files, code comments, bilingual
   detection regexes / heuristics, and data constants. Everything else
   user-facing must exist in both `en` and `zh`.
4. Guard rails: `src/features/ai-agent/utils/i18n-guard.test.ts` fails the
   unit suite on CJK outside comments/whitelist, bare-English UI strings,
   en/zh key mismatch, or non-i18next placeholders. Keep its whitelist
   minimal and every entry justified with a reason.

## Quality gates & agent roles (quality system)

- Test-first: behavior changes ship with tests (`e2e/p0-core.spec.ts` for P0 flows, `node:test` unit files next to source). Baselines live in `docs/quality/baselines.md` — never lower a gate or edit a baseline to make a check pass.
- Commands: `npm run lint`, `npm run typecheck`, `npm run test:unit`, `npm run lint:tokens` (design ratchet), `npx playwright test e2e/p0-core.spec.ts`, `evals/check-grounding.py`.
- E2E determinism: no real LLM in tests. Chat streams use fixed SSE/UIMessage fixtures mirroring gateway `E2E_MOCK_LLM` scenarios; fixtures in `e2e/fixtures/` (generated, no business data).
- Roles (`.claude/agents/`): reviewers (`qa-agent`, `design-reviewer`, `architect-reviewer`, `security-tenant-reviewer`) are read-only and never declare anything fixed; `implementer` changes code one triaged batch at a time (failing test first); `verifier` independently re-runs and passes/sends-back. Audit reports go to `docs/audit/`; human triage in `docs/audit/TRIAGE.md`.
- Feature source of truth: `docs/quality/feature-inventory.md` (+ `.yaml`). Uncertain expectations stay "待确认" — never guess assertions.
