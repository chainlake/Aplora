# Global AI Agent Rail

`AgentPanelProvider` lives above Console routes, so the compact Agent session remains mounted while users move between Catalog, Data Explorer, and Dashboard. It owns the open state, drawer width, current conversation, and page context within a browser tab. The width is persisted in `localStorage` under `chainlake.agent-rail-width`.

On viewports at least 1280px wide, `AgentPanelInset` adds a matching right margin to the main application inset while the fixed rail is visible. This makes the rail push content instead of covering it. Below 1280px, the same rail changes to an overlay. Its resize handle is desktop-only and clamps the width between 320px and 50% of the viewport. A resize event is dispatched after the 200ms layout transition so chart grids can recalculate once the layout is stable.

## Page context

- Catalog registers the selected `database.table` (or database) as context.
- Data Explorer registers the active SQL tab, selected database, and persisted query ID when available.
- The rail sends this context with the next Agent message. If its asset references do not overlap the active session context, it asks the user to continue or start a new conversation.
- Dashboard’s responsive listing grid is based on `auto-fit/minmax`; its existing dashboard chart grid receives a post-transition resize event. Chart-level context buttons remain intentionally out of scope.

## Explorer adaptation

When the desktop rail opens, the Data Explorer automatically collapses its database tree to an icon strip. The expand button lets the user override that state; it does not auto-expand again while the rail remains open.

## Verification

1. Open the rail above and below 1280px; verify push vs overlay behavior.
2. Resize the desktop rail, refresh, and confirm the saved width is restored.
3. Open from a selected Catalog table, send a message, navigate to Explorer, and confirm the same conversation remains visible.
4. Select an unrelated Catalog table while the conversation remains active; confirm the continue/new-chat decision appears.
5. Open Explorer with the rail visible and verify the database tree becomes an icon strip, while dashboard cards/grid reflow without clipping.
