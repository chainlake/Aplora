# Notebook analysis (Plan 015, reference: MotherDuck screenshot + Databricks)

## Layout
- Middle column replaces the single `#data-prep-sql` textarea with a vertical
  cell list. Each cell: left gutter (drag handle + index), body, footer bar
  (per-cell Run, elapsed, row count).
- SQL cell body: same mono textarea styling as today (`font-mono text-xs`,
  `border-input`), inline result table below (reuse preview table pattern:
  max 25 rows, `shown/total`, warnings list).
- Markdown cell body: rendered view (react-markdown, text-sm) + Edit toggle
  swapping to a textarea. Used for the design block (goal/sources/grain)
  and for agent-generated comments.
- Top bar of the column: `Run all` (primary, `default` variant — the page's
  single CTA) + `+ SQL cell` / `+ Note` (outline). Run-all executes SQL cells
  top-down via existing `previewTransform`, stops at first error.
- Right column keeps the source/publish panel. Preview section becomes a
  per-cell status checklist (profile passed, each cell fresh) gating Publish.

## States
- Per cell: idle / running (spinner + `aria-busy`) / success (elapsed +
  row count) / error (destructive alert + message + retry, draft kept).
- Empty notebook: one empty SQL cell + guided empty text (never a blank page).
- Publish: unchanged `previewFresh` semantics, generalized to "every
  non-empty SQL cell has a fresh successful preview".

## Token mapping
- No new colors/spacing/font-sizes. Reuse `bg-card`, `border-border/60`,
  `text-muted-foreground`, `text-dense` badges, `ConfirmDeleteDialog` not
  needed (no destructive action in the cell list; cell delete is L1 single
  click with no dialog, matching chat-thread precedent).

## Conflicts / decisions
- No new Gateway endpoint in this plan: "Run all" = sequential
  `previewTransform` calls (synchronous v1 bound kept). Session-scoped run
  is a Gateway follow-up; `cellHashes` in the draft preserve lineage for it.
- Cross-feature imports avoided: notebook uses a local textarea + local
  `react-markdown` import, NOT `sql-editor/SqlEditor` or `ai-agent/AiMarkdown`
  (depcruise `no-features-cross-import` stays at 3 infos).
