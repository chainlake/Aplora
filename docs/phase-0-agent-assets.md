# Phase 0 agent assets

The Gateway migration `../chainlake-gateway/migrations/0009_query_chart_assets.sql` extends the existing `agent_threads` session model; it does not replace its message history. It adds `queries`, `charts`, `tool_calls`, and the `dashboard_chart_assets` many-to-many relation. Existing dashboard snapshots remain readable through `dashboard_charts`.

## Gateway API

- `GET /api/agent/sessions` and `GET /api/agent/sessions/:id` are compatibility aliases for the existing persistent agent thread API.
- `GET /api/agent/sessions/:id/tool_calls?projectId=:projectId` returns ordered tool audit events, including linked query/chart IDs and durations.
- `GET /api/queries/:id` returns the persisted query asset. `POST /api/queries/:id/rerun_in_editor` returns `{ sqlText, databaseName, params }` for Data Explorer.
- `GET /api/charts/:id` returns a chart asset. `POST /api/charts/:id/save_to_dashboard` accepts either `{ dashboardId }` or `{ title, projectId }` and links the chart to an existing/new dashboard while keeping the legacy dashboard snapshot readable.

All Agent and Data Explorer SQL still goes through the same ClickHouse request identity (`ctx.connection`) and shared read-only validator. Queries are constrained with ClickHouse `max_execution_time` and `max_bytes_to_read` settings; rejected or failed Agent calls are recorded in `tool_calls`.

## Console components

- `AiAgentViewPage` owns the three-pane workspace and session switching.
- `AiAgentTracePanel` renders the live/persisted execution trace and SQL actions.
- `AiAgentCanvasPanel` groups session charts and reuses `AiChartCard` / Dashboard save behavior.
- `DataExplorerWorkspace` accepts the `sql` and `database` route parameters emitted by “open in Data Explorer”.

## Manual verification

1. Run an Agent analysis and verify thread, `tool_calls`, `queries`, and `charts` rows share the session/query IDs.
2. Run a query from Data Explorer and verify it creates a `queries` row with source `data_explorer`.
3. Prompt the Agent to run `DELETE` or `DROP`; expect a rejected tool call and no ClickHouse write.
4. Use a limited connection and check both Agent and Explorer see the same tables/results.
5. Trigger a long/scanning query; expect a `timeout` query status and failed trace event.
6. Switch sessions, copy a SQL statement, open it in Data Explorer, and save a Canvas chart to a new and existing dashboard.
