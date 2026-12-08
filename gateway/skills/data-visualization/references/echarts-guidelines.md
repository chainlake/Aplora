# ECharts data guidelines for render_dashboard

## Data modes (pick one per chart section)

- **Inline** `data: { categories, series }` — embed already-validated rows. Safest on huge tables and under scan governors. `series: [{ name, data: number[], type?, stack?, color? }]`, `type` in `bar | line | area | scatter`.
- **SQL** `{ query: { sql } }` — executed server-side under the read-only + scan governors (max 8 query sections per call). First selected column → categories; each other numeric column → one series. Keep the window narrow (last complete hours).
- **Metric** `{ query: { metric: { metricId, groupBy?, filters? } } }` — executed via the reusable-metric engine. Preferred when a matching metric exists. On huge tables ALWAYS constrain the model's time column to a narrow window; unbounded metric queries trip the scan governor and render as failed cards.

## Section fields that matter

- `chart_type: bar | line | area | pie | scatter` (section-level, required).
- `axis: { x_label?, y_label?, y_format?: number | currency | percent }` — always set `y_format`.
- `title` names the source table when the board mixes sources. One dashboard answers ONE document/table unless the user asked to combine.
- `data.categories: string[]`, `data.series[].data: number[]` — lengths must match; numbers only (format at display, not in data).
- `stat_cards: [{ label, value, delta?, trend?: up | down | neutral }]`, `table: { columns: [{ key, label, align?, format? }], rows }`, `text: { content }` (Markdown).

## Failure discipline

- Failed sections do not fail the call: they render with `error` and appear in `sections`. Report each honestly, fix the query, re-run.
- 0-row success: diff the section SQL against a working `run_select_query` probe (database qualification, DateTime-vs-string binds, lowercased wallets, stale model windows) before retrying.
- Scan/timeout: narrow to the latest complete hour, prefer `sem_*`/`agg_*` tables, PREWHERE the time column, GROUP BY + LIMIT instead of SELECT *.
