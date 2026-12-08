---
name: data-quality
description: Profile tables for completeness, accuracy, consistency, uniqueness, validity, and timeliness; diagnose nulls, duplicates, and schema breaks; and write actionable quality reports. Use when data looks wrong or before trusting an analysis.
---

# Data Quality

## When to use this skill

- Numbers look surprising, empty, or contradictory; follow-ups keep failing.
- Before publishing a dataset or presenting an analysis as final.
- Requests explicitly about nulls, duplicates, freshness, schema drift, or "check the data".
- Combine with `data-analysis` (suspicious findings) and `data-engineering` (before publish).

## Workflow

1. **Scope the check.** Name the table(s), the columns that matter for the question, and the quality dimensions in play (completeness, accuracy, consistency, uniqueness, validity, timeliness).
2. **Profile the shape.** `get_table_schema` + `get_table_sample` (10 rows) for warehouse tables; `profile_data_source` for prep inputs; `describe_file` + `query_file` for attached tables. Record row counts, column types, and which columns are nullable.
3. **Run targeted probes with read-only SQL** (`run_select_query`, capped at 100 rows):
   - Completeness: `COUNT(*)`, `COUNT(col)`, null share per key column.
   - Uniqueness: `GROUP BY key HAVING COUNT(*) > 1` on supposed keys.
   - Validity: range/enum checks (`WHERE amount < 0`, unexpected status values).
   - Consistency: same entity counted two ways; cross-source spot totals.
   - Timeliness: `MAX(event_time)` vs `get_current_time`; stale windows.
   - Schema: compare live columns against the semantic model's declared dimensions (`slayer_inspect`) or the last known schema.
4. **Bisect failures.** When a query returns 0 rows unexpectedly, diff the executed SQL against a working probe: database qualification, bind-type mismatch (string vs DateTime), case (lowercase wallets), stale model windows. One COUNT + one sample row per retry.
5. **Report findings.** Pass/fail per dimension, failing examples (ids, not data dumps), likely cause, and the concrete next check or fix.

## Tool usage

- Discovery: `list_tables`, `get_table_schema`, `get_table_sample`, `slayer_search`, `slayer_inspect`.
- Probing: `run_select_query` (SELECT/WITH only), `profile_data_source` (prep inputs), `query_file` (attached tables), `get_current_time` (freshness anchor).
- Never use quality checks as a pretext to write: no DDL, no deletes, no purge. Fixes go through `data-engineering` (transform) or `semantic-modeling` (definitions).

## Diagnosis heuristics

- Empty result ≠ broken source: check filters first (time predicates are the usual killer on huge tables).
- Scan/timeout errors: narrow the window (latest complete hour), prefer `sem_*`/`agg_*` tables, add PREWHERE on the time column, aggregate with GROUP BY + LIMIT.
- Duplicates: distinguish true key dupes from grain mismatch (event grain vs daily grain).
- Stale dashboards: frozen absolute hours and snapshot-only cards never refresh — say so.

## Output requirements

- Quality verdict per dimension with the probe cited (tool + SQL).
- Failing examples minimal (counts + a few keys), never full PII dumps.
- Explicit limits: what was NOT checked and what would overturn the verdict.
