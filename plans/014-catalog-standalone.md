# Plan 014: Standalone Catalog route decoupled from SQL execution

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. This plan changes only `chainlake-console`. Do not add server
> routes, Worker handlers, secrets, or Next.js runtime code. If anything in
> "STOP conditions" occurs, stop and report — do not improvise. When done,
> update the status row for this plan in `plans/README.md`.
>
> **Drift check (run first)**: `git -C ~/repos/chainlake-console diff --stat 938a7862..HEAD -- src/features/sql-editor src/config src/spa src/locales src/components/layout`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MED — navigation + sidebar restructuring, no data loss
- **Depends on**: none
- **Category**: direction
- **Planned at**: Console `938a7862`, 2026-11-12

## Why this matters

The current "catalog" is embedded in the SQL editor sidebar
(`sql-editor-sidebar.tsx`) and only exists when `getSidebarMode() == 'sql'`.
If the editor becomes a full-width Notebook (multi-cell + inline results),
that heavy tree will squeeze the canvas — MotherDuck/Databricks both use a
collapsible drawer + a standalone Catalog page. Assets are also scattered
today: connections/databases in the explorer tree, files in `knowledge`,
outputs in `data-prep/datasets`, semantics in `models`. One shared discovery
surface unblocks all later Notebook/Agent work.

## Current state

- `src/config/nav-config.ts:120-168` defines `getPrimaryNavItems()` (home,
  agent, sql-editor, dashboards, knowledge, data-prep, models, settings).
  No `catalog` id exists. `getPrimaryNavActiveId()` (`nav-config.ts:228-258`)
  and `getSidebarMode()` (`src/components/layout/app-sidebar.tsx:29-47`)
  map `/sql-editor` → `sql` mode only.
- `src/components/layout/app-sidebar.tsx:257-258` renders
  `SqlEditorSidebar` for `sidebarMode === 'sql'`. That component
  (`src/features/sql-editor/components/sql-editor-sidebar.tsx:125-433`)
  owns: connections tree (`ConnectionsTreeList`), files group
  (`FilesGroup`, from `knowledgeListQueryOptions`), pinned/recent/saved tabs.
- Data hooks to reuse (no new fetching logic): `explorerConnectionsQueryOptions`,
  `explorerDatabasesQueryOptions`, `explorerTablesQueryOptions`
  (`src/features/sql-editor/api/queries.ts`), `knowledgeListQueryOptions`
  (`src/features/knowledge/api/queries.ts`), `datasetsQueryOptions`
  (`src/features/data-prep/api/queries.ts`), `modelsQueryOptions`
  (`src/features/models/api/queries.ts`).
- Conventions: TanStack Query key/options pattern (see
  `src/features/knowledge/api/queries.ts:12-25`); secondary-panel primitives
  (`SecondaryPanelHeader/Tabs/Search`); icons only via `@/components/icons`;
  all copy in `src/locales/en.json` + `zh.json` with `{{var}}` interpolation;
  `reference-workflow.md` requires analysis → single-file HTML mockup →
  confirmation → React for any new visual pattern.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Build | `npm run build` | Exit 0 |
| Lint | `npm run lint` | Exit 0 (changed files clean) |
| Types | `npm run typecheck` | Parity with `main` (pre-existing errors only, zero new) |
| Unit | `npm run test:unit` | All pass |
| Tokens | `npm run lint:tokens` | Counts do not grow vs `docs/design/token-baseline.json` |

## Scope

**In scope**:
- `src/features/catalog/` (new: route page, tree component reusing explorer/
  knowledge/dataset/model hooks, `api/queries.ts` re-export only — no new
  endpoint shapes)
- `src/config/nav-config.ts` (add `catalog` primary item + active-id match)
- `src/components/layout/app-sidebar.tsx` (add `catalog` sidebar mode reusing
  the same tree; keep `sql` mode rendering a collapsed picker)
- `src/spa/static-console-shell.tsx` (register `/catalog` route)
- `src/features/sql-editor/components/sql-editor-sidebar.tsx` (extract-only
  refactor: move pure tree rendering into `src/features/catalog/` and
  re-import; no behavior change)
- `src/locales/en.json`, `src/locales/zh.json`
- Tests: `src/features/catalog/**/*.test.ts`, `e2e/catalog.spec.ts` (mocked)

**Out of scope**:
- Any Gateway/Connector change or new API endpoint
- Notebook multi-cell execution (Plan 015)
- New CSS variables, hardcoded colors/spacing, new UI libraries
- Changing Knowledge upload ownership or Models defaults
- Modifying `docs/design/DESIGN.md`

## Git workflow

- Branch from `main` tip: `feature/console-014-catalog`
- One commit per step; conventional style (e.g. `feat(catalog): ...`)
- Do NOT push, merge to `main`, or touch another session's changes.

## Steps

### Step 0: Mockup gate (required before UI code)

Write analysis per `docs/design/templates/reference-analysis.md` for a
Supabase-style Catalog page (left tree: Databases / Files / Datasets / Models;
center: preview/schema/lineage; actions: `Open in Notebook`, `+ New cell`,
`Pin`), then a single-file HTML mockup under `docs/design/reference/`
reusing `chainlake.css` token values. Present for maintainer confirmation.
If not confirmed, STOP.

**Verify**: approval recorded in the change report; no React code yet.

### Step 1: Extract shared tree without behavior change

Move the pure tree rendering (`ConnectionsTreeList`, `FilesGroup`,
`DatabaseTreeNode`, search/filter helpers) from `sql-editor-sidebar.tsx`
into `src/features/catalog/components/catalog-tree.tsx` with identical props.
Re-import from the sidebar so the SQL page renders byte-identical. No hook
changes.

**Verify**: `npm run build` exit 0; existing `e2e/p0-core.spec.ts` still
passes (mocked backend).

### Step 2: Add `/catalog` route + nav + sidebar mode

Add `catalog` to `PrimaryNavItem` ids, `getPrimaryNavItems()`,
`getPrimaryNavActiveId()` (`/^\/catalog/`), `getSidebarMode()` (return
`'catalog'`), register lazy route in `static-console-shell.tsx`, create
`src/features/catalog/components/catalog-page.tsx` (tree left, preview
center using existing `ExplorerDatabaseMetadataPanel` /
`ExplorerTableMetadataPanel` patterns). SQL sidebar keeps working; Catalog
is full-page.

**Verify**: navigate to `/w/<org>/catalog` renders tree; `npm run lint`
clean on changed files.

### Step 3: Read-only actions + i18n

Wire row actions: `Open in Notebook` (router push to notebook/new with
`?source=` params — actual notebook lands in 015, for now push to
`/sql-editor?database=&table=&conn=` preserving current deep-link contract),
`Copy name`, `Pin/Recent` via existing `useExplorerStore`. Add all strings
to `en.json` + `zh.json` (`catalog.*` keys), reuse `ui/*` + tokens only.

**Verify**: `npm run test:unit` all pass including new
`catalog-tree.test.ts` (filter, pin toggle, deep-link params);
`npm run lint:tokens` counts unchanged.

### Step 4: E2E + quality gates

Add `e2e/catalog.spec.ts` (mocked Gateway): empty/loading/error states,
search filters tree, row action builds the correct deep-link, 390/768/1280
layouts without page-level horizontal scroll. Screenshot self-check at
1280/768/390 × light/dark vs mockup (max 3 iterations; if no browser/login,
mark "to be done manually" with exact steps).

**Verify**: `npx playwright test e2e/catalog.spec.ts` green;
`i18n-guard` green (no CJK outside whitelist, en/zh key parity).

## Test plan

- `catalog-tree.test.ts`: search filtering, pinned/recent store interaction,
  deep-link param building, stale-connection null fallback.
- `e2e/catalog.spec.ts`: four states (loading/empty/error/ready), action
  navigation, responsive widths.
- Existing suites: `test:unit`, `p0-core.spec.ts` unchanged green.

## Done criteria

- [ ] `/catalog` route exists, nav-highlighted, with shared tree (no duplicated
  fetch logic — same query options as explorer).
- [ ] SQL editor renders identically to before (extract-only refactor).
- [ ] All copy in `en.json` + `zh.json`; `i18n-guard` passes.
- [ ] `npm run build && npm run lint && npm run test:unit && npm run lint:tokens` pass (typecheck parity with main).
- [ ] Screenshots attached or marked manual with exact steps.
- [ ] No files outside Scope modified.

## STOP conditions

- Gateway contract for listing differs from the query options above — stop,
  do not invent a new endpoint (that is Gateway work, not this plan).
- Mockup not confirmed — stop before React.
- Existing `ui/*` cannot build the layout without a custom component — stop
  and request a written justification decision instead of creating one.
- Token ratchet fails — report, do not expand scope.

## Maintenance notes

- Future Notebook work (015) will collapse the SQL-embedded tree into a
  picker and keep this page as the canonical discovery surface. If a new
  asset type appears (e.g. semantic entities), add it here first, not in
  the editor sidebar.
- Reviewer: scrutinize that no fetch logic was duplicated — only re-exported.

## Execution review — 2026-11-12 (console `90eeabc7`)

- `npm run build` exit 0; `npm run lint` exit 0 (warnings pre-existing);
  `npx tsc --noEmit` clean; `npm run lint:tokens` counts unchanged;
  `node:test` catalog filter 5/5 + `i18n-guard` 4/4 green.
- `e2e/catalog.spec.ts` 1/1 + `e2e/p0-core.spec.ts` 5/5 on chromium-1280.
  Screenshot self-check at 1280 (light) attached in session; 768/390 +
  dark remain manual (same steps as 005: dev server, `/w/<org>/catalog`).
- Scope held: no Gateway change, no fetch duplication (query options
  re-exported), no new tokens/libs.
