-- Record the provenance of a semantic-layer resource: was the row created by
-- the Agent (via the `define_model` / `define_metric` tools) or by a user in
-- the Model management UI?
--
-- `charts.source` (migration 0009 / 0027) is the precedent for this kind of
-- provenance column. We deliberately do NOT reuse its value strings
-- ('ai_agent_session' / 'dashboard_manual'): those name the *chart* creation
-- surfaces, and the two enums have no reason to stay in lockstep. Here the two
-- surfaces are the Agent tool path and the manual management path, so the
-- values are 'ai_agent' / 'manual'.
--
-- `source` is display / audit metadata only. It does NOT participate in the
-- permission model: visibility and mutation rules stay derived from
-- `resource_permissions` (and, for metrics, from the owning model), exactly as
-- before.
--
-- Migration shape: a plain ALTER TABLE ADD COLUMN is enough here. SQLite's
-- ADD COLUMN restrictions forbid PRIMARY KEY / UNIQUE / a non-constant DEFAULT
-- on the new column, but an inline CHECK plus a literal DEFAULT are both
-- allowed, and the DEFAULT is materialised for every pre-existing row. So we do
-- NOT need the "create new table, copy rows, drop, rename" rebuild that
-- migrations 0025 / 0026 used — those rebuilds were required because SQLite
-- cannot ALTER an *existing* CHECK constraint, which is a different operation.
--
-- Backfill: every row that exists today was created through `define_model` /
-- `define_metric`, so the DEFAULT 'ai_agent' is the correct historical value
-- and no separate UPDATE is needed.

ALTER TABLE semantic_models
  ADD COLUMN source TEXT NOT NULL DEFAULT 'ai_agent' CHECK (source IN ('ai_agent', 'manual'));

ALTER TABLE metrics
  ADD COLUMN source TEXT NOT NULL DEFAULT 'ai_agent' CHECK (source IN ('ai_agent', 'manual'));
