-- 0032_dashboard_reports: analysis-report text attached to a dashboard.
--
-- `compose_dashboard` (agent) and the console's canvas-save flow produce a
-- full dashboard: N charts + one Markdown report (the left column of the
-- analysis view). Charts already persist in `dashboard_charts`; the report
-- body needs its own row so it survives refreshes and can be re-rendered
-- without re-running the agent. One row per dashboard; deleted with it.
CREATE TABLE IF NOT EXISTS dashboard_reports (
  dashboard_id TEXT PRIMARY KEY REFERENCES dashboards(id) ON DELETE CASCADE,
  markdown TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
