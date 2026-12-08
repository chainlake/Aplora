---
name: data-analysis
description: Analyze structured data, break down business questions into metrics and dimensions, run read-only SQL exploration, and report evidence-backed insights with limits. Use for trend, distribution, comparison, and anomaly analysis.
---

# Data Analysis

## When to use this skill

- The user asks what happened, why it changed, how metrics trend, or how segments compare.
- Any task that needs exploring tables and returning findings with numbers.
- Combine with `data-quality` when the result looks suspicious, `semantic-modeling` when an aggregation recurs, and `data-visualization` / `dashboard-design` when the user wants charts.

## Workflow

1. **Frame the question.** Restate the business question, the metric(s), the time window, and the segments. If any are missing, pick the narrow default (last complete hour/day, top segment) and say so.
2. **Discover cheaply.** `list_data_sources` first when more than one source may matter. Then `list_databases` → `list_tables` → `get_table_schema` on the relevant source. Pass `dataConnectionId` on EVERY call when several sources are visible.
3. **Prefer the semantic layer.** Run `slayer_search` (keyword → models/measures), then `slayer_inspect`, then `slayer_query` for warehouse questions a model covers. It compiles deterministic SQL and returns the compiled statement to cite.
4. **Fall back to raw SQL deliberately.** Use `run_select_query` (read-only SELECT/WITH, results capped at 100 rows) for one-off exploration, engine-specific tricks, uploads (`__uploads__`), or cross-source comparison (one query per source, join small results in reasoning — never a cross-database JOIN).
5. **Validate before concluding.** Re-run a bisecting COUNT/sample probe when a result is empty or surprising. Match filter types to column types (no string-vs-DateTime coercion), lowercase wallet addresses where storage is lowercased, and check for stale windows baked into a model's baseTable.
6. **Report with evidence.** Every claim cites the SQL or slayer call that produced it. State assumptions, coverage, and what you did NOT check.

## Tool usage

- Navigation: `list_data_sources`, `list_databases`, `list_tables`, `get_table_schema`, `slayer_search`, `slayer_inspect`, `get_current_time`.
- Execution: `slayer_query` (preferred for modeled warehouse data), `run_select_query` (one-off SQL), `get_table_sample` (max 10 rows before writing SQL).
- Do not use: `publish_data_transform` (that is `data-engineering`), `render_dashboard` (that is `data-visualization`), `define_model`/`define_metric` unless the pattern recurs (that is `semantic-modeling`).

## Analysis principles

- Read-only always: SELECT/WITH only. Never mutate, never claim a write.
- Bound the question: one metric family per pass, then fan out. Never call a tool twice with identical arguments.
- Small results, cited: prefer TOP-N + GROUP BY over SELECT *. Keep each request bounded (12 tool calls max for one question).
- Time windows roll: use the last complete hour/day, never a frozen absolute hour, so follow-ups stay comparable.
- Cross-engine discipline: one tool call per source; correlate small result sets in context.

## Output requirements

- Answer structure: question restated → key numbers → how they were computed (tool/SQL cited) → caveats.
- Every number traces to a query result. No query, no number.
- End with limits: data coverage, window, segments excluded, and the one check that would change the conclusion.
