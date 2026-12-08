# CLAUDE.md

This is a Vite + React Router 7 static SPA (shadcn/ui + base-ui admin dashboard),
deployed to Cloudflare Pages. Chainlake Gateway is the backend-for-frontend API
and owns all privileged server work (Zitadel session verification, data access, AI
streaming, provider config). This repo has no server runtime, no Next.js code,
and no server secrets — see [AGENTS.md](./AGENTS.md) for the do-not-add list.

## Key References

- **[AGENTS.md](./AGENTS.md)** — Full project overview, runtime architecture, source layout, environment, deployment
- **[docs/forms.md](./docs/forms.md)** — Form system: TanStack Form + Zod, composable fields, validation, multi-step, sheet/dialog forms
- **[docs/themes.md](./docs/themes.md)** — Theme system: OKLCH colors, adding themes, font config
- **[docs/nav-rbac.md](./docs/nav-rbac.md)** — Navigation RBAC: access control, Zitadel session integration
- **[docs/zitadel_setup.md](./docs/zitadel_setup.md)** — Zitadel OIDC auth setup: env vars, redirect URIs, server-side session validation

## UI Design

- **Design system** — `docs/design/DESIGN.md` is normative for all UI work (§9 checklist gates changes);
  current-state survey in `docs/design/00-ui-current-state.md`; reference→implement flow in
  `docs/design/reference-workflow.md` (+ analysis template, reviewer prompt, worked demo).
- **Reuse first** — `src/components/ui/*` (Base UI wrappers) + `chainlake.css` tokens; no hardcoded
  colors/spacing/font-sizes (guard: `npm run lint:tokens`, ratchet vs `docs/design/token-baseline.json`,
  warning level); exemptions in DESIGN Appendix A. One approved exception: `text-dense` (11px) token.
- **Icons** — `@/components/icons` only, except `assistant-ui/elements/*` + `ai-agent/aui/*`
  (documented lucide exception, DESIGN §2.4).
- **Delete confirms** — shared `ConfirmDeleteDialog` L1/L2/L3 (see AGENTS.md); never hand-roll AlertDialog.
- **States** — every data-driven area needs loading/empty/error/no-permission states.

## Critical Conventions

- **React Query** for all data fetching — client-only `queryOptions()` + `useSuspenseQuery`/`useQuery`, `useMutation` for forms, `<Suspense fallback>` for streaming (no server prefetch/hydration — this is a pure SPA)
- **API layer** per feature — `api/types.ts` → `api/service.ts` → `api/queries.ts`; queries use key factories (`entityKeys.all/list/detail`); components import from service and queries, never from mock APIs directly
- **nuqs** for URL search params — `useQueryStates` on the client, use `getSortingStateParser` for sort (same parser as `useDataTable`)
- **Routing** — React Router 7 via the helpers in `src/spa/`; never import from `next/*`
- **Auth** — Zitadel OIDC via `oidc-client-ts` (config in `src/lib/auth/zitadel-config.ts`); e2e signs in via the in-page stub in `e2e/helpers/zitadel-auth.ts`. Never import from `@clerk/*` (this is a Vite SPA, not Next.js)
- **Icons** — only import from `@/components/icons`, never from `@tabler/icons-react` directly
- **Forms** — use `useAppForm` + `useFormFields<T>()` from `@/components/ui/tanstack-form`
- **Page headers** — use `PageContainer` props (`pageTitle`, `pageDescription`, `pageHeaderAction`), never import `<Heading>` manually
- **Formatting** — single quotes, JSX single quotes, no trailing comma, 2-space indent
