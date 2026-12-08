---
name: dashboard-design
description: Design readable dashboards with KPI layout, metric-backed charts, filters, and the stored-board edit flow. Use when creating, changing, or persisting a dashboard or multi-chart board.
---

# Dashboard Design

## When to use this skill

- The user wants a dashboard, a multi-chart board, KPI cards, or changes to an existing board.
- A standalone chart that must be saved/kept also routes here after `data-visualization` renders it.
- Combine with `semantic-modeling` (metric-backed cards) and `data-visualization` (chart types).

## Workflow

1. **Resolve the target.** Current session context gives the open dashboard id when available; a named dashboard resolves via `list_dashboards` (keyword). Never guess a raw id; never reuse the context id for a differently-named board.
2. **Read before changing.** For EXISTING boards: `get_dashboard_spec` first (draft + baseVersion, or readOnly snapshot). New boards: skip to step 3.
3. **Prefer metric queries.** New/changed card queries use metric QuerySpecs (`metricIds` from `list_metrics`): `{ kind: 'metric', metrics, groupBy?, timeGrain?, filters? }`. Raw SQL only when the semantic layer cannot express the question. See `references/dashboard-dsl.md` for the v1 render shape and v2 stored shape.
4. **Compose once.** `render_dashboard` renders session boards (one call, all cards; `save: { title }` only when the user asked to keep it as a standalone page). `create_dashboard_from_spec` creates NEW persisted boards. `patch_dashboard` edits existing boards with minimal ops (add/remove/move/resize cards, update viz/query, tabs, filters) against the `baseVersion` just read. Pass the board/ops payload as a JSON *string* (`dslJson` / `opsJson` — the provider rejects deeply nested objects); the shapes below describe the decoded document.
5. **Filters bind by dimension.** `update_dashboard_filter` creates/applies variables; cards adopt a filter only when their model declares its dimension (date_range also needs a time column). Raw-SQL cards never auto-bind — say so. Surface `skipped` + `caveat` honestly.
6. **Announce and hand off.** Include the returned `announcement` verbatim. Patches write the DRAFT only — say "updated the draft", never "live for everyone". On `stale:true`, rebase onto the returned spec and retry.

## Tool usage

- `list_dashboards`, `get_dashboard_spec`, `patch_dashboard`, `create_dashboard_from_spec`, `render_dashboard`, `update_dashboard_filter`, `list_metrics`.
- Layout: 12-column grid; omit layout on add_card for auto-placement; KPI stat cards in one row; comparative charts side by side.
- Never: re-render to edit (patch instead); fabricate card ids; send `inverseOps` back (the chat UI owns undo).

## Readability rules

- One board, one document/table unless asked to combine; each section title names its source when ambiguous.
- Rolling time windows (last complete hours), never frozen timestamps; unbounded metric queries over huge tables fail — always time-bound them.
- Failed sections render with their error: report, fix (at most 2 more attempts for the same change), then stop and report.

## Output requirements

- Reply carries the announcement verbatim (+ caveat when present), what changed per card, and draft-vs-published status.
- Never claim a chart/filter/dashboard exists unless its tool returned success.
