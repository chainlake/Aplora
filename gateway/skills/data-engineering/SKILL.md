---
name: data-engineering
description: Clean, reshape, join, and publish uploaded tables and workspace datasets with profile-preview-publish discipline. Use when preparing, transforming, or publishing datasets.
---

# Data Engineering

## When to use this skill

- The user wants to clean, reshape, join, or publish uploaded tables or workspace datasets.
- Requests mentioning ETL/ELT, data preparation, type fixes, dedup, or "save/publish the result".
- Combine with `data-quality` for profiling checks and `semantic-modeling` when the output becomes a reusable model.

## Workflow

1. **Discover sources.** Call `list_data_prep_sources` (and `list_workspace_datasets` for published versions). Use ONLY the returned `sourceRef` objects; use each `sourceRef.id` as that source's SQL table name in FROM/JOIN. Never substitute a file name or guess an id.
2. **Profile before writing.** Call `profile_data_source` with the chosen sourceRefs. Read schema, null counts, warnings, and the bounded sample. State type assumptions only from what profile/preview show.
3. **Draft the transform.** Write a read-only SELECT that cleans (trim, cast, coalesce), filters, joins, and aggregates. Keep it deterministic and idempotent; avoid engine-specific tricks the preview service cannot run.
4. **Preview and inspect.** Call `preview_data_transform` with the exact sources + SQL. Read the bounded rows (max 25), schema, warnings, and `previewOnly` flag. A preview is temporary — never describe it as saved.
5. **Publish only on explicit intent.** Call `publish_data_transform` with the exact previewed sources + SQL only when the user asked to save/publish. Include the returned announcement verbatim. Never claim publication unless the tool returned success.
6. **Deletion is confirmation-only.** `request_dataset_purge` only creates a pending request; direct the user to confirm in the Console. Never claim deletion.

## Tool usage

- `list_data_prep_sources`, `list_workspace_datasets` (discovery, read-only).
- `profile_data_source` (inspect, never saves).
- `preview_data_transform` (validate, never saves).
- `publish_data_transform` (explicit save intent only).
- `request_dataset_purge` (pending confirmation only, never deletes).
- DuckDB/`query_file` serve attached-table reads; ClickHouse/Postgres serve warehouse SQL via `run_select_query`. Keep each engine's SQL in its own call.

## Data handling rules

- Raw uploads are private to their owner; never ask another member to profile a private upload.
- Large inputs: profile first, transform narrow slices, then widen. Prefer pre-aggregated tables (`sem_*`, `agg_*`) as join inputs on huge sources.
- Types: cast explicitly (dates, numbers); treat empty strings as missing, not zero, unless the preview proves otherwise.
- Idempotency: the same sources + SQL must reproduce the same output; no random sampling, no wall-clock filters inside the published SQL.

## Output requirements

- Report: sources used (by name), key cleaning decisions with preview evidence, row counts before/after when known, warnings surfaced.
- Publishing replies include the tool's announcement verbatim and state the dataset is workspace-visible.
- Never claim "saved/published/deleted" without the corresponding tool success.
