-- Batch 4 (Dashboard Filter / Variable DSL): per-dashboard filter variables
-- that can be bound to dashboard charts and "applied" to re-execute the
-- subscribed metric-backed charts with the variable's current value.
--
-- `dashboard_variables` is a child of `dashboards` (ON DELETE CASCADE). Each
-- variable declares a `type` ('date_range' | 'dimension_filter' | 'text') and a
-- `config_json` carrying the model / dimension it targets plus a default value.
--
-- A variable is *bound* to a chart instance on a dashboard via
-- `dashboard_charts.bound_variables_json` (a JSON array of variable names).
--
-- Placement note: the binding column lives on `dashboard_charts` (the
-- per-dashboard chart instance), NOT on `dashboard_chart_assets` (the shared
-- chart asset table). Two dashboards can reuse the same shared chart asset while
-- carrying different variable bindings — the binding is a property of the
-- dashboard instance, so it must be stored per dashboard_charts row. `chart_id`
-- on `dashboard_charts` still links back to the shared asset for metric_refs.

CREATE TABLE dashboard_variables (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('date_range', 'dimension_filter', 'text')),
  config_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(dashboard_id, name),
  FOREIGN KEY (dashboard_id) REFERENCES dashboards(id) ON DELETE CASCADE
);

ALTER TABLE dashboard_charts ADD COLUMN bound_variables_json TEXT;
