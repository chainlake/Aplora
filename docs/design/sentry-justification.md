# Sentry — new runtime dependency justification (item 3)

## Why

The console is a static SPA with no server logs of its own: today a failed
agent stream, a broken dashboard save, or a white-screen render leaves no
server-side trace — support depends on users pasting screenshots. Sentry
(frontend-only `@sentry/react`) gives stack traces + breadcrumbs for exactly
those client failures. No flaw in the current error-UI changes this; it only
adds reporting behind the existing `userFacingError` UI.

## What is added

- `@sentry/react` (lazy `import()` — never in the critical path; the bundle
  pays nothing when no DSN is configured) and `@sentry/vite-plugin`
  (build-time sourcemap upload only, never shipped to the browser).
- No other new dependency. No new CSS variable, no UI copy, no design-token
  impact (`npm run lint:tokens` unchanged).

## Dockerfile / secrets rule compliance

- **No `VITE_*` secret is baked in.** `VITE_SENTRY_DSN` is honored only as a
  *local-dev* fallback (`.env.local`); the production `Dockerfile` keeps
  emptying every `VITE_*` variable, so a production bundle with a baked DSN
  cannot happen by accident.
- Production DSN arrives at **runtime** via `GET /api/public/client-config`
  (same-origin Gateway BFF, same bounded non-blocking pattern as the
  existing `/api/public/auth-config` fetch in `src/spa/main.tsx`). When the
  endpoint is absent (older gateways, local dev without gateway),
  `initSentry()` no-ops — the app boots exactly as before.
- Upload auth (`SENTRY_AUTH_TOKEN` / `SENTRY_ORG` / `SENTRY_PROJECT`) lives
  **only in CI secrets**, consumed by the vite plugin during the Docker
  build; nothing reaches `dist/` or the browser.

## Sourcemaps: CI only, upload-then-delete

- `build.sourcemap` stays `false` unless `SENTRY_UPLOAD_SOURCEMAPS=1`
  (set only in the CI build job). The plugin uploads with `hidden` source
  maps, then `sourcemaps.filesToDeleteAfterUpload: ['dist/**/*.map']`
  removes them from `dist/` so nginx never serves them.

## Scrubbing (enforced in `beforeSend` + breadcrumb filter)

`src/lib/error-scrub.ts` (pure, unit-tested) runs on every event before it
leaves the browser:

| Data | Treatment |
|---|---|
| SQL text | string/number literals → `?` (structure kept for grouping) |
| Query results / chart data | context/request payloads with result-ish keys → `[scrubbed]`; bodies dropped |
| Tokens | `Authorization`/`Cookie` headers dropped; `Bearer …` / `api_key=…` redacted in all strings |
| Tenant / workspace / org / thread IDs | caller-supplied known IDs replaced everywhere, plus UUIDs in URLs |
| Attachment contents | request/response bodies dropped (fetch/XHR breadcrumbs keep method + scrubbed URL + status only) |
| SSE payloads | **never logged** — stream bodies are dropped at the breadcrumb filter, not sampled |

`tracesSampleRate: 0.1` (dev 1.0). `tracePropagationTargets` is same-origin
only. `sendDefaultPii` stays off.

## Verification

- `src/lib/error-scrub.test.ts`: `node --experimental-strip-types --test
  src/lib/error-scrub.test.ts` (outside the `test:unit` glob, which does not
  cover `src/lib` — run explicitly, like the token guard).
- With no DSN configured (default local/CI): `initSentry()` resolves
  `false`, zero network calls, zero bundle cost beyond the lazy chunk that is
  never requested.
- With `VITE_SENTRY_DSN` set locally: one init, `beforeSend` scrub provable
  by forcing a test error and inspecting the outgoing envelope in devtools.
