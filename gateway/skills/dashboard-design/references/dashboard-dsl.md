# Dashboard DSL reference (gateway contracts)

## render_dashboard / create_dashboard_from_spec (v1 DSL)

Sections (`sections[]`):

- `stat_cards: { cards: [{ label, value, delta?, trend?: up|down|neutral }] }`
- `chart: { title, subtitle?, chart_type: bar|line|area|pie|scatter, data?: { categories?: string[], series: [{ name, data: number[], type?: bar|line|area|scatter, stack?, color? }] }, query?: { sql: string } | { metric: { metricId, groupBy?, filters?: [{ dimension, op, value? }] } }, axis?: { x_label?, y_label?, y_format?: number|currency|percent } }`
- `table: { title, columns: [{ key, label, align?, format? }], rows: [{ <key>: string|number }] }`
- `text: { content }` (Markdown)
- `row: { columns: [[...sections x2-3]] }`
- `tabs: { tabs / sections }` for grouped boards

Data rules: first SQL column → categories; `save: { title, reportMarkdown?, folderId? }` publishes a standalone page; without `save` the board still belongs to the session (Files panel). Max 8 query sections per call.

## Stored boards (v2 spec: get_dashboard_spec / patch_dashboard)

- Cards: `chart { ref | inline: { query: QuerySpec, viz: { type: bar|horizontal_bar|stacked_bar|line|area|stacked_area|pie|donut|scatter|table, mapping: { x?, y?, series? }, options } } }`, `stat { label?, query?, value?, delta? }`, `text { markdown }`.
- `QuerySpec`: `{ kind: 'metric', modelId?, metrics[], groupBy?, timeGrain?: day|week|month|quarter|year, filters?, orderBy?, limit? }` or `{ kind: 'sql', sql, columns? }`.
- `layout[]: { cardId, x, y, w, h }` on a 12-column grid; `filters[]: { id, name, type: date_range|dimension_filter|text, target: { modelId?, dimension }, default?, multi? }`.
- Patch ops: `add_card / remove_card / move_card / resize_card / update_card_viz / update_card_query / update_text / set_card_tab / add_tab / rename_tab / remove_tab / set_filter / remove_filter / set_title`, applied to `baseVersion` from `get_dashboard_spec`.
