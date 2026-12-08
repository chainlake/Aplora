-- SLayer formula support on metrics (Phase 2a).
--
-- `formula` holds a SLayer-style named measure expression
-- (e.g. `sum(revenue) / count(*)`, `time_shift(sum(revenue), -1, 'year')`).
-- NULL means a legacy simple metric: `aggregation` + optional `expression`
-- only, which the converter renders as `agg(expr)` (D0-1: simple is the
-- special case of formula). Storing the formula (instead of only the triple)
-- is what makes ratio / YoY / window measures visible on the data model
-- page and recompilable by the SLayer sidecar.
--
-- Nullable with no DEFAULT: pre-existing rows keep working through the
-- aggregation triple, and the converter treats NULL/blank as "no formula".
-- Migration shape is a plain ALTER TABLE ADD COLUMN (same rationale as
-- 0030: SQLite allows a bare nullable TEXT column without a table rebuild).

ALTER TABLE metrics
  ADD COLUMN formula TEXT;
