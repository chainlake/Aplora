-- 0038_dashboard_dsl_json: inline-DSL dashboard payload.
--
-- `render_dashboard` (agent) produces dashboards whose data is inline in
-- the DSL JSON instead of referencing persisted chart assets, so neither
-- `dashboard_charts` nor `charts`/`queries` rows exist for them. The DSL
-- is stored verbatim on the dashboard row; the console renders it with
-- DashboardRenderer and refresh/save flows read it back from here.
-- Personal scope by default (is_public = 0), same as the rest of this file.
ALTER TABLE dashboards ADD COLUMN dsl_json TEXT;
