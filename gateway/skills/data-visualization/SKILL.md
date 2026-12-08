---
name: data-visualization
description: Choose the right chart for an analysis goal and build it with the render_dashboard tool using validated inline, SQL, or metric data. Use whenever the user wants a chart, graph, or visual comparison.
---

# Data Visualization

## When to use this skill

- The user wants any chart, graph, visual comparison, or "show me" with data.
- A single chart is just a one-chart dashboard — still use `render_dashboard`.
- Combine with `data-analysis` (numbers first) and `dashboard-design` (multi-card boards, filters, persistence).

## Workflow

1. **Validate the numbers first.** Run the query path (`slayer_query` for modeled data, `run_select_query` for one-off SQL) with a narrow time window before rendering. Never render unvalidated data.
2. **Pick the chart type** from `references/chart-selection.md` (goal → type → mapping). Default: bar for comparison, line for time, pie only for few-part composition, scatter for correlation, table when exact values matter.
3. **Choose the data mode per section** (see `references/echarts-guidelines.md`):
   - Inline `data: { categories, series }` — validated narrow-window rows, safest under scan governors.
   - `{ query: { sql } }` — server-executed, max 8 query sections per call; first selected column becomes categories.
   - `{ query: { metric } }` — preferred when a matching metric exists; always time-bound on huge tables (last complete hours, never unbounded).
4. **Call render_dashboard once.** One call renders the whole answer — every chart in this one call, not query-then-assemble across calls. Include the returned `announcement` verbatim (and `caveat` when present).
5. **Handle failure honestly.** Failed sections render with their error — report it, fix, re-run. Never claim a chart exists unless `render_dashboard` succeeded.

## Tool usage

- Data: `slayer_query`, `run_select_query`, `list_metrics` (find reusable metric ids).
- Render: `render_dashboard` only. `chart_type` is one of `bar | line | area | pie | scatter`.
- Never hand-write ECharts option JSON, DSML, or markup in chat text; never fabricate a `query_id`.

## Readability rules

- One message per chart: title names the source table when ambiguous; axes labeled; `y_format` set (number/currency/percent).
- Categories sorted and bounded (TOP-N + "Other" beats 200 slices); tables use typed columns with right-aligned numbers.
- Colors and stacks carry meaning; deltas show direction (up/down/neutral). No emoji as structural markers.

## Output requirements

- Reply includes the announcement verbatim; failed cards reported with their section error.
- State the data window and source for each chart; say what would change the picture.
- Never describe the board as saved/published unless `save: { title }` was requested and returned `saved`.
