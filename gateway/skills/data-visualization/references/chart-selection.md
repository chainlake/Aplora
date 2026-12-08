# Chart selection (goal → type → mapping)

Applies to the `render_dashboard` v1 DSL (`chart_type: bar | line | area | pie | scatter`).

| Goal | Type | Mapping |
|---|---|---|
| Compare categories (TOP-N) | `bar` | categories = dimension, one series per metric |
| Trend over time | `line` | categories = time grain asc, series = metric(s) |
| Part of a changing total | `area` | categories = time, stacked series per segment |
| Composition of a total (<=6 parts) | `pie` | one series, categories = parts |
| Correlation / distribution | `scatter` | x/y numeric pairs; categories unused |
| Exact values / audit | `table` | typed columns, numbers right-aligned |

Rules:

- More than 6 pie slices → switch to `bar` (TOP-N + Other).
- More than ~30 categories → aggregate to TOP-N first (server SQL), never dump raw rows.
- Dual units (counts + currency) → split into two charts or a table; never force two scales into one section.
- Time always ascends; the first SQL column becomes categories, each other numeric column one series.
