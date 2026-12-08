# Zitadel Setup Guide

> Current status: better-auth (self-hosted in the gateway, no external IdP)
> is the active identity provider (selected at runtime via
> `/api/public/auth-config`); the Zitadel path below is the legacy
> fallback. Build-time `VITE_*` auth variables are intentionally left empty —
> the browser fetches provider, authority, and client id at runtime.

This project authenticates users through a self-hosted Zitadel instance
deployed on a Kubernetes cluster. The browser-side SPA drives the OIDC
flow via `oidc-client-ts@3.5`; privileged session validation lives
server-side in Chainlake Gateway (the backend-for-frontend), which
forwards every API request to Zitadel for token introspection.

This document covers only what a developer working in this repo needs to
know. Zitadel itself has its own [official documentation](https://zitadel.com/docs);
this guide does not duplicate that.

## Why Zitadel, not Clerk

The previous version of this project used Clerk for B2C/B2B auth. We
migrated to Zitadel for full control over the auth surface, on-prem
deployability, and standardized OIDC so non-browser clients (CLI,
service accounts) can use the same identity. The migration kept the
client API surface intentionally small — `src/lib/auth/auth-context.tsx`
exposes `signIn` / `signOut` / `user` only, with no Zitadel-specific
calls leaking into feature code.

## Required Vite build variables

Two browser-safe variables are needed at build time. Both are
**public** values; no Zitadel secrets, PATs, or service-account keys
belong in the Vite bundle.

```env
# Authority is the Zitadel instance base URL — no path suffix, the
# OIDC client appends /.well-known/openid-configuration itself.
VITE_ZITADEL_AUTHORITY=https://xxx-xxxx.zitadel.cloud
VITE_ZITADEL_CLIENT_ID=1234567890@chainlake-console-dev
VITE_GATEWAY_BASE_URL=http://localhost:8787
```

The `env.example.txt` at the repo root is the source of truth and
includes inline comments for each. Copy it to `.env.local` for local
development. (Production builds bake in no per-environment values — the
browser resolves auth and the Gateway endpoint at runtime.)

## Application topology: one instance, two Applications

A single Zitadel instance is shared across all environments. Each
environment has its own **Application** (and therefore its own
`client_id`):

- **Dev Application** — used by `127.0.0.1:5173` / `localhost:5173`
  local dev and any shared dev deployments.
- **Prod Application** — used by `app.example.com` and any
  preview deployments gated on it.

The two apps share the same user pool and organization graph; only the
client_id and the registered redirect URIs differ. See
`src/lib/auth/zitadel-config.ts` for the runtime config that
materializes this split.

## Redirect URIs

Redirect / post-logout URIs are derived from `window.location.origin`
at runtime, not hardcoded — the same Vite build runs on every
environment. The two routes the OIDC client must reach are:

- `${origin}/auth/callback` — interactive OIDC callback, mounted in
  `src/lib/auth/auth-callback-page.tsx`. Renders a tiny "Signing you
  in..." loading state, then either navigates to the originally
  requested URL or to `/`.
- `${origin}/auth/silent-renew` — silent (iframe) token renewal,
  registered in `src/lib/auth/zitadel-config.ts`. Must be a separate
  route from the interactive callback so it can return fast with no UI
  (visible iframe content would block renewal).

Both routes must be added to **every Application's** "Redirect URIs"
list in the Zitadel console. The set is `{http://127.0.0.1:5173,
http://localhost:5173, https://app.example.com}` today; any new
environment that ships the build must add its origin.

## Server-side: how Gateway uses the session

The SPA never sees a Zitadel token directly. The flow is:

1. SPA finishes the OIDC code flow, stores the resulting tokens
   (id_token, access_token, refresh_token) via `oidc-client-ts`'s
   `UserManager`, keyed to a service-worker-backed session.
2. Every Gateway request carries the access token in the
   `Authorization: Bearer` header.
3. Gateway calls Zitadel's token introspection endpoint on every
   request, and additionally resolves the user's organization /
   role / project membership at request time. None of this is
   cached on the client; the client never knows what orgs the
   current session can see beyond what the API hands back.

This is why this repo has **no** `@clerk/*` runtime dependency
intake — the validation lives entirely in Gateway, not in the SPA.
The only place Zitadel is touched from the SPA is the OIDC code
flow via `oidc-client-ts`.

## Clerk removal (complete)

The pre-Zitadel Clerk integration is fully removed:

- `docs/clerk_setup.md` is **deleted**; the Clerk dashboard steps it
  described no longer apply.
- No `CLERK_*` variables exist in `env.example.txt`, `.env`, or the Pages
  build variables. The old `CLERK_SECRET_KEY` / `VITE_CLERK_PUBLISHABLE_KEY`
  entries and the local `.clerk/` directory are gone.
- No `@clerk/*` dependency or import remains in the app, the Playwright
  suite, or the build config (`@clerk/testing` removed from `package.json`,
  `vite.config.mts` no longer defines `VITE_CLERK_PUBLISHABLE_KEY`).
- Playwright signs in via the in-page Zitadel stub in
  `e2e/helpers/zitadel-auth.ts` (seeds an `oidc-client-ts` session +
  stubs OIDC discovery), so the suite needs no external auth service.
- The only remaining `Clerk` strings are historical references in code
  comments and the billing-migration notice in the locale files
  (`billingUnavailableDesc`), which accurately describe the past provider.

## For more information

- [Zitadel OIDC integration docs](https://zitadel.com/docs/guides/integrate/oidc)
- [oidc-client-ts API reference](https://github.com/authts/oidc-client-ts)
- The runtime Zitadel config: `src/lib/auth/zitadel-config.ts`
- The auth context: `src/lib/auth/auth-context.tsx`
