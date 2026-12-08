# CHANGELOG

## 1.1.9 - 2026-07-19

### Added

- Added Data Explorer above AI Agent in the Console navigation, with an RBAC-filtered CHouse database/table browser, read-only SQL editor, streamed result table, and query statistics.
- Added Console BFF routes for CHouse Explorer metadata and `/api/query/execute-stream`, preserving the per-Clerk-user CHouse identity exchange and CHouse audit/data-access enforcement.
- Added PostgreSQL connection notes to the operations guide.

### Changed

- Relayed CHouse's native DeepAgent SSE stream directly instead of adapting a completed synchronous response, so Console retains live tool execution and chart events.

### Security

- Restricted the Console Data Explorer boundary to one read-only `SELECT` or `WITH` statement; CHouse remains the final authority for RBAC permissions and table access policies.

## 1.1.8 - 2026-07-17

### Changed

- Added a fallback for the dashboard overview's implicit parallel-route child so client-side route recovery renders cleanly.
- Hoisted KBar result rendering and calendar chevrons to stable module-level components.
- Preserved underlying CHouse UI proxy errors when rethrowing network failures for improved diagnostics.

### Fixed

- Resolved all lint warnings and errors across the AI Agent composer and Markdown renderer, KBar, Calendar, and CHouse UI proxy.

## 1.1.7 - 2026-07-17

### Changed

- Added a React Query data layer for AI Agent status, models, conversation history, and individual threads, including cache updates for create, rename, delete, and send actions.
- Prefetch the AI Agent shell from the dashboard sidebar and prefetch individual conversations from history-row hover and keyboard focus for faster navigation.
- Open the AI Agent directly in new-chat mode so the composer is usable while the initial connection and history load are still in progress.

### Fixed

- Added compact history-row loading placeholders so loading state no longer looks like an empty conversation list.
- Prevented stale thread data after sending a message or deleting a conversation by updating or clearing the corresponding query cache.

## 1.1.6 - 2026-07-16

### Changed

- Reworked the AI Agent new-chat welcome state into a Claude-style layout with a centered composer, time-based user greeting, and compact prompt-gallery categories below the input.
- Replaced the four static welcome prompt chips with five categorized prompt galleries for discovery, SQL, performance, charts, and operations workflows.
- Added expandable prompt-gallery lists with hover-to-fill composer behavior, category switching, a close control, and a one-time staggered vertical entrance animation for new chats.
- Updated the AI Agent composer so light mode uses a white input surface while dark mode keeps the existing dark input treatment.
- Refined AI Agent interaction affordances with hand cursors for prompt galleries, prompt rows, model selection, and chat-history action controls.
- Matched the Agent history/conversation split line to the app sidebar border style for page-level consistency.

### Fixed

- Fixed prompt-gallery layout jumps by aligning collapsed and expanded gallery grids and removing horizontal animation transforms.
- Fixed chat-history action hover feedback so the right-side menu button has a larger, darker hover target than the row background.

## 1.1.5 - 2026-07-16

### Changed

- Refined AI Agent follow-up message scrolling so new user bubbles are rendered first, then smoothly moved toward the top of the message pane before the assistant continues streaming.
- Added a temporary response runway during active AI Agent turns so follow-up prompts have enough scroll space to land near the top without hiding the incoming assistant response.

### Fixed

- Fixed follow-up prompts staying at the bottom of the chat pane and pushing the assistant response off-screen until the user manually scrolled.
- Removed the previous jumpy scroll behavior where the conversation briefly appeared to clear before older content returned.

## 1.1.4 - 2026-07-16

### Changed

- Split the AI Agent tool-call renderer out of the main message row so tool timelines, summaries, and chart outputs are easier to maintain.
- Reworked AI Agent tool-call display so live runs keep a lightweight expanded timeline, while completed responses show a compact `Used N tools` summary with expandable tool details.
- Updated the AI Agent composer with a full dark-mode input background, darker placeholder text, textarea-wide click/focus behavior, and cleaner model selector hover/active states.
- Replaced the streaming wait message with a ChatGPT/Claude-style stop button that switches back to send when the response finishes.
- Added anchored scrolling for new AI Agent turns so the latest user message is kept near the top while the assistant response streams below it.

### Fixed

- Fixed completed tool summaries so expanded rows show tool names, labels, and details instead of icon-only entries.
- Fixed `render_chart` output collapsing into a narrow empty frame by allowing chart cards and chart containers to expand to the assistant column width.
- Fixed streaming tool-call row alignment and removed redundant `DONE` labels from the running state.
- Fixed stopped-response handling so aborted streams do not leak stale CHouse UI thread context into the next user prompt.
- Fixed AI Agent stream proxying so request abort signals are forwarded through the CHouse UI bridge.

## 1.1.3 - 2026-07-16

### Changed

- Reworked the AI Agent workspace chrome to match the dashboard overview card system, including stronger borders, `bg-card` surfaces, and cleaner split-pane framing.
- Tightened the AI Agent thread list and composer spacing so the workspace feels more compact and consistent across dashboard pages.
- Updated the user message flow so user bubbles feel lighter, with thinner vertical padding and a cleaner action rhythm.
- Added inline user-message edit mode with a fixed-width composer-style editor, `Cancel` / `Save & Submit`, and re-submit behavior.
- Added persistent user-message actions after copy so the time, edit, and copy controls stay visible until another action clears them.
- Updated message timestamps to display as fixed `YYYY-MM-DD HH:MI` text and removed the tooltip hover from the time label.
- Kept the agent message renderer aligned with the current wrapping and fixed-width editor behavior.

### Fixed

- Fixed the edit state so it no longer shrinks to text length and instead stays a stable-width editor with left-aligned wrapped content.
- Fixed copy-action visibility so the action row no longer disappears on mouse leave after copy is clicked.
- Fixed the user bubble visual weight by reducing vertical padding and tightening the spacing around the action row.

## 1.1.2 - 2026-07-16

### Changed

- Reworked the AI Agent delete-confirmation dialog into a lighter Claude-style modal with a thinner body, tighter copy rhythm, and cleaner button treatment.
- Moved the delete dialog backdrop to the full page so the entire dashboard dims consistently instead of only the Agent workspace.
- Tuned the dialog backdrop to use a subtler blur and a lighter dark overlay so the modal reads clearly without overwhelming the page.
- Simplified the dialog close path so Cancel returns immediately, while Delete keeps the confirm flow and post-close cleanup intact.
- Removed hover delay from the dialog actions and adjusted pointer states so the confirmation controls feel more immediate.
- Expanded `allowedDevOrigins` in `next.config.ts` so the Next.js dev server accepts the additional Tailnet source IP used in this environment.

### Fixed

- Fixed dialog flashing during Cancel and Delete close flows by separating immediate cancel cleanup from the post-close delete cleanup path.
- Fixed the dialog height and line spacing so the title, body copy, and actions feel less thick and more balanced.
- Fixed hover affordances on the dialog actions and history menu items so button targets now use a hand cursor consistently.

## 1.1.1 - 2026-07-16

### Changed

- Reworked the AI Agent thread list to feel closer to Claude with tighter left-sidebar rhythm, cleaner history-row spacing, and a more compact hover/active interaction model.
- Updated the history row actions so the right-side menu button only appears on hover or active states, while the title keeps enough reserved space to avoid overlap.
- Switched the rename flow to edit the whole history row inline with a primary-colored outline and Enter-to-save behavior.
- Added a local `kubectl port-forward` note to `README.md` for reaching the CHouse UI service on port 8080 during development.

### Fixed

- Fixed the history-row action button lingering after hover ends by decoupling it from focus-only visibility.
- Fixed the history title and action button overlap by keeping text truncation and action visibility in sync with popup-open state.
- Standardized input text selection styling so rename fields use the app-wide system selection colors instead of a theme-tinted selection color.

## 1.1.0 - 2026-07-15

### Changed

- Switched the AI Agent default theme from Supabase to Claude for fresh sessions.
- Made the assistant message column expand to the full available width so responses feel closer to Claude and no longer leave a large empty right margin.
- Improved the tool-call and chat-history chrome with sharper hover feedback, tighter spacing, and more readable active/hover states.
- Updated the composer focus behavior so clicking `New Chat` or any history thread immediately focuses the input.
- Refined Markdown rendering to keep tables horizontally scrollable while allowing code blocks and text blocks to preserve their original single-line flow.
- Kept chart cards aligned with the assistant flow by rendering the chart only, without the extra data table preview under the chart.

### Fixed

- Fixed Markdown regressions in the AI Agent view, including nested list structure, horizontal rules, bold text, and fenced code blocks.
- Fixed `run_select_query` and `render_chart` tool details so SQL appears as dedicated SQL code blocks instead of raw JSON payloads.
- Fixed `render_chart` output order and presentation so metadata, SQL, chart, and markdown text read in a more natural sequence.
- Fixed table rendering so long result rows can scroll horizontally instead of being truncated or wrapped away.
- Fixed composer hover and active borders so the input affordance is easier to spot.

## 1.0.9 - 2026-07-15

### Changed

- Reworked the AI Agent markdown renderer to use a ReactMarkdown + GFM pipeline so nested lists, horizontal rules, bold text, tables, and fenced code blocks behave much closer to `chouse-ui`.
- Aligned tool-call rendering with `chouse-ui` by showing `run_select_query` and `render_chart` SQL as dedicated SQL code blocks instead of raw JSON blobs.
- Reordered the assistant message flow so tool calls, chart cards, and markdown正文 follow a more natural `tools -> chart -> markdown` presentation.
- Refined `render_chart` tool details into weaker metadata chips plus a SQL block, while hiding the raw JSON arguments block for that tool.
- Tightened the tool-status chrome by shrinking the status icon, strengthening the connector line slightly, and keeping the row styling closer to the upstream assistant.
- Updated the chart card layout so agent charts render full-width without the extra table preview that was previously appended below the chart.
- Changed the default app theme from Supabase to Claude so fresh sessions now open with the Claude theme unless a user preference cookie is already set.

### Fixed

- Fixed Markdown regressions in the AI Agent view, including `---` rendering, nested list structure, and code block highlighting behavior.
- Fixed chart card width collapsing while tool details were open, and removed the extra data table that appeared under `render_chart` charts.
- Fixed `render_chart` tool output from dumping a single JSON object by splitting the SQL and metadata into separate display sections.

## 1.0.8 - 2026-07-15

### Changed

- Renamed the AI Agent component files from `ai-agents-*` to `ai-agent-*` so the internal feature naming stays singular and consistent with the existing `src/features/ai-agent` folder.
- Updated the Agent page entrypoint to import the renamed single-file components without changing the `/dashboard/agent` route or visible `AI Agent` label.

### Fixed

- Kept the AI Agent feature compiling cleanly after the filename and symbol rename by updating all local imports to the new single-word component names.

## 1.0.7 - 2026-07-13

### Changed

- Flattened the Agent page layout so the thread list and chat pane feel like one workspace instead of two nested cards.
- Removed the right-side header strip from the Agent view to give the message stream more vertical room.
- Tightened the Agent composer height and padding so the actual conversation area gets more room on screen.
- Kept the existing CHouse UI streaming, chart rendering, and Markdown rendering behavior intact while adjusting the surrounding chrome.
- 增加消息区最大宽度从max-w-3xl到max-w-[50rem]

### Fixed

- Restored the Agent page flat layout after an accidental style rollback.

## 1.0.6 - 2026-07-13

### Added

- Added CHouse UI connectivity for the Agent page through host-side proxy routes, including status, model list, thread CRUD, and streaming chat support.
- Added inline rendering for CHouse UI `chart-data` payloads so agent responses can show charts and the underlying structured rows directly inside the conversation.
- Added Markdown rendering for assistant responses so headings, lists, links, code blocks, blockquotes, and tables display natively in the Agent view.
- Added a reusable local chart card that maps CHouse chart specs onto the app's existing dashboard chart system instead of copying the upstream CHouse implementation.

### Changed

- Kept the Agent experience tied to the existing `chainlake-app` visual system while wiring it to the live CHouse UI backend.
- Restored the New Chat welcome state so the empty agent panel returns when creating a fresh conversation.
- Updated assistant message rendering to support structured content and repeated tool tags without React key collisions.
- Improved CHouse UI proxy handling so JSON requests carry the correct content type and backend error messages are surfaced to the UI.

### Fixed

- Fixed the Agent chat flow so message sends reach CHouse UI with the expected payload and no longer fail validation on missing `threadId` or `message`.
- Fixed duplicate tool badge keys when CHouse returns the same tool name multiple times in one response.
- Fixed the Agent welcome panel from disappearing after the API integration by separating the new-chat state from the active thread state.

## 1.0.5 - 2026-07-13

### Added

- Added a Chat-style folder structure for the AI Agent feature with separate component and utility files for the view, composer, thread list, message row, empty state, and shared data/helpers.

### Changed

- Renamed the AI Agent feature directory from `src/features/ai-agents` to `src/features/ai-agent` to use the singular folder name while keeping the `/dashboard/agent` route and visible `AI Agent` menu label unchanged.

### Fixed

- Kept the AI Agent route and visible menu label unchanged while only normalizing the internal repository folder name and import paths.
- Fixed baseUrl warning in tsconfig.josn

## 1.0.4 - 2026-07-13

### Added

- Added a ChatGPT-style New Chat welcome state with prompt chips that fill the composer instead of sending immediately.
- Added empty-state history copy for the AI Agent sidebar when there are no recent chats.

### Changed

- Refined the AI Agent history sidebar spacing, density, hover behavior, and selected-state styling to feel closer to ChatGPT and Claude.
- Updated the AI Agent welcome area to stay top-aligned and separate from the composer so the header copy remains stable while typing.
- Tuned the AI Agent composer to keep model controls and send actions anchored on the last row while the text area grows above them.
- Constrained the AI Agent composer to a capped internal scroll height so long prompts scroll inside the input instead of expanding indefinitely.
- Adjusted prompt chip interactions so clicking a suggestion pre-fills the composer, focuses the field, and leaves the user in control before sending.

### Fixed

- Fixed the AI Agent history panel so deleting the last chat returns to the New Chat state and shows the empty sidebar message.
- Fixed composer hover and active styling so the right-hand input behaves consistently when focused, blurred, or reused after prompt selection.
- Fixed the AI Agent composer width and layout so it stays aligned with the message column and does not track the left sidebar collapse state.

## 1.0.3 - 2026-07-13

### Added

- Added AI Agent user-message actions for edit and copy, using project-owned icons.
- Added inline user-message editing with `Cancel` and `Send` controls so edited prompts can be resent from the message position.

### Changed

- Improved the AI Agent model selector to size naturally to model names while staying aligned next to the send button.
- Simplified AI Agent message chrome by removing assistant avatars and rendering agent responses as plain text, similar to ChatGPT and DeepSeek.
- Rebalanced message styling so user prompts use the muted theme-aware bubble background while agent responses are displayed without a bubble background.
- Refined message action controls to icon-only buttons with bottom-positioned tooltips and lighter icon coloring.

### Fixed

- Fixed truncated model names such as `DeepSeek V4 Flash` in the model selector.
- Removed extra borders and oversized spacing from user message bubbles and inline edit boxes.

## 1.0.2 - 2026-07-12

### Fixed

- Fixed `Performance.measure('ParallelRouteDefault')` runtime TypeError by wrapping parallel route slots in `<Suspense>` boundaries in the overview layout.

## 1.0.1 - 2026-07-12

### Added

- Added AI Agents workspace shell with sidebar history, model selector, composer, and message view.
- Added real-time auto-scroll behavior to AI Agent messages matching the Chat page pattern.

### Changed

- Aligned AI Agent page layout with the Chat page layout (plain scrollable div, consistent padding/structure).
- Moved AI Agent route from `/dashboard/ai-agents` to `/dashboard/agent` for a cleaner URL.
- Updated AI Agent history sidebar items to show thread title + two-line excerpt (matching Chat's font size and line-clamp style).
- Upgraded composer panel with model selection dropdown and improved send button placement.

### Fixed

- Fixed AI Agent message area requiring manual scrolling — now auto-scrolls to latest messages like Chat.
- Fixed composer padding and spacing to match the Chat component layout.

## 1.0.0 - 2026-07-12

### Added

- Created the initial Chainlake Console release from the upstream dashboard starter.
- Added upstream dashboard updates from `Kiranism/next-shadcn-dashboard-starter`, including the Next.js 16 dashboard foundation, Base UI migration, expanded forms, tables, chat, notifications, kanban, themes, and cleanup tooling.
- Documented the no-proxy `bun run dev` workflow for environments where local HTTP proxy settings interfere with Bun or Next.js.

### Changed

- Renamed the project package to `chainlake-console`.
- Kept Chainlake's Supabase-inspired default theme while merging upstream dashboard updates.
- Moved Clerk protected dashboard access from deprecated middleware path matching to route/layout-level protection with `auth.protect()`.
- Configured Clerk sign-in and sign-up redirects explicitly so successful authentication lands on `/dashboard/overview`.
- Simplified the development script to run Next.js directly without the cleanup banner.

### Fixed

- Fixed sign out behavior in the sidebar and user navigation so Clerk fully resets the session before returning to the sign-in page.
- Fixed a post-sign-out login loop where Clerk could remain stuck on the `Rendering` state after re-authentication.
- Resolved merge conflicts from upstream in lockfile, package metadata, auth pages, sidebar/header components, theme switching, legal/about pages, and overview charts.
