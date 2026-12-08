---
name: semantic-modeling
description: Define reusable semantic models, metrics, and relationships so recurring business questions answer from names instead of hand-written SQL. Use when an aggregation repeats or a domain needs a shared vocabulary.
---

# Semantic Modeling

## When to use this skill

- The same table + aggregation appears across turns; the user builds out a domain ("set up ...", workspace home page).
- The user asks about metrics, dimensions, business terms, or "our definition of X".
- Natural-language questions that should resolve to a named model/metric instead of raw SQL.
- Combine with `data-analysis` (find the recurring pattern) and `dashboard-design` (metric-backed cards).

## Workflow

1. **Reuse before creating.** `list_models` / `list_metrics` / `list_relationships` first. A matching metric answers via `render_dashboard { query: { metric } }` with no exploration; a matching model answers via `slayer_query`. Never re-create what exists (409 means: list, resolve the id, proceed).
2. **Explore through the compiler.** `slayer_search` (keyword → models/measures) → `slayer_inspect` (columns, measures, joinedFields dotted paths) → `slayer_query` (measures, dimensions, filters, optional `timeGrain` + `timeDimension`). Never hand-write a JOIN a relationship covers; joined fields use dotted paths (`customers.region`, `sum(customers.credit)`).
3. **Define the model sparingly.** `define_model` only for multi-part systematic analysis over one domain — never for a single ad-hoc question. Dimensions are columns the conversation actually groups/filters on. Default connection applies; pass `dataConnectionId` only for an explicitly different source. After success, include the returned `announcement` verbatim.
4. **Define the metric on recurrence.** `define_metric` when the system prompt's repeated-pattern hint fires or the aggregation clearly recurs. Aggregation in `sum | count | avg | min | max | count_distinct` (+ optional `expression` column, pinned `filters`, or `formula` for ratios/time-shift). Include its `announcement` verbatim.
5. **Relate models.** `define_relationship` between two same-source models (columns are declared dimension names; cardinality read source→target, usually `many_to_one`). List first to avoid dupes; after success include the announcement.

## Tool usage

- Discovery: `slayer_search`, `slayer_inspect`, `list_models`, `list_metrics`, `list_relationships`.
- Answer: `slayer_query` (deterministic compile + compiled SQL to cite).
- Writers: `define_model`, `define_metric`, `define_relationship` (all workspace-visible; announce each).
- Never: raw `run_select_query` when a model covers the question; fabricated model/metric ids (always resolve via list tools).

## Modeling rules

- One model per source table family; dimensions named for business language, not raw column codes.
- Time: declare `timeColumn` when the table has one so `timeGrain` bucketing works; dashboards use rolling windows, never frozen timestamps.
- Filters pinned on a metric re-apply on every query — say so when defining.
- Boards stay refreshable: one model per board unless asked to combine; prefer `{ query: { metric } }` sections over frozen inline data.

## Output requirements

- State which model/metric answered (name + id), the compiled SQL when `slayer_query` ran, and what you saved (announcement verbatim).
- Never silently create: every writer call is announced, never oversold.
