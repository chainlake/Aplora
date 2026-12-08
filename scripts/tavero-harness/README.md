# Tavero / Storybook local harness

Helper scripts for UI verification in environments without a real backend.
All scripts run from the repo root. The Playwright e2e suite does NOT need
these (specs mock the gateway per-test); they exist for Tavero scans,
Storybook verification, and audit screenshots.

Prerequisite: a dev server on :5173.

## Stub gateway + stub OIDC (for Tavero scans)

```bash
node scripts/tavero-harness/stub-gateway.mjs        # :8787, CORS-enabled
VITE_GATEWAY_BASE_URL=http://127.0.0.1:8787 npm run dev   # :5173 (gateway-env flavor)
node scripts/tavero-harness/seed-session.mjs        # writes .tavero/session.json (127.0.0.1 origin)
npx tavero scan --url http://127.0.0.1:5173         # uses .tavero/routes.json examples
```

`seed-session.mjs` mirrors `e2e/helpers/zitadel-auth.ts` (localStorage OIDC
session) plus persisted UI prefs. Concrete workspace routes live in
`.tavero/routes.json` because Tavero cannot invent `:orgId` examples.
Human triage lives in `.tavero/decisions.json` (committed; `fix` /
`accepted` + reason per stable finding id).

## Other scripts

- `verify-route.mjs <route> <out.png>` — smoke-check what the dev server
  actually serves (guards against scanning a stale/misconfigured server).
- `verify-stories.mjs` — screenshots committed Storybook stories (serves
  `storybook-static/` on :6007, light + dark).
- `verify-popup.mjs` — account-popup submenu screenshots for
  `docs/ui-ux-audit/screenshots/` (same stub pattern as
  `e2e/account-popup.spec.ts`).
- `verify-account-area.mjs` — two-line account-area screenshots
  (name length × plan × role × theme × 1280/768) with overflow metrics.
- `debug-boot.mjs` — boot diagnosis (URL, body text, page errors).
