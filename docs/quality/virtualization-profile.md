# Virtualization profile — long agent thread (item 2)

Date: 2026-11-17. Method: fixed synthetic fixture
(`e2e/fixtures/long-thread.ts`, 300 messages / 200 history threads, zero
business data) + runner `e2e/long-thread-profile.spec.ts`, Playwright
chromium-1280 headed-headless, dev server, `PerformanceObserver:longtask`
tap installed via `addInitScript`, full trace captured (`--trace on`).

## Measured (dev-mode React, unminified — production will be faster)

| Scenario | Load longtasks | Load blocking | Scroll (40k px) | Scroll p50 | Stream f/u |
|---|---|---|---|---|---|
| 300 msgs + 200 rail rows | 14 | 4148 ms | 0 longtasks | 60 fps | 0 longtasks |
| 300 msgs, rail empty | 10 | 3401 ms | 0 longtasks | 60 fps | 0 longtasks |

DOM: 15,461 nodes full / 13,861 rail-empty. Transcript scrollHeight 39,695px.

## Decision: no virtualization, no new dependency

1. **Transcript (`ThreadPrimitive.Messages`, scroll/follow owned by
   `src/components/assistant-ui/elements/thread.aui.tsx:202`) is NOT
   virtualized** — the full 40k px sweep produces zero longtasks at 60fps.
   The load cost is one-time mount render, not scroll jank; virtualizing the
   transcript would trade mount cost for scroll/follow complexity in the
   exact owner the task forbids touching first.
2. **Outer lists need nothing**: the history rail already pages server-side
   (`THREAD_SIDEBAR_PAGE_SIZE = 30` + "Load more",
   `src/features/ai-agent/utils/queries.ts`); the 200-row stress page adds
   only ~700ms dev-mode blocking / ~1600 nodes, i.e. ~3.5ms per row.
   Workspace-panel lists and large result tables were not profiled — reuse
   this harness (`PROFILE_RAIL=empty` pattern) if a table shows pain, and
   only then evaluate `@tanstack/react-virtual` for that outer list with a
   written justification.
3. The load-mount cost (3.4s dev-mode blocking for 300 rich messages) is
   recorded as the item-7 baseline input, not as a virtualization trigger.

## Reproduce

```bash
# terminal 1: profiling server (bypasses root-owned node_modules/.vite-temp)
PROFILE_PORT=5174 node /tmp/opencode/serve-check.mjs
# terminal 2 (needs the /tmp syslib LD_LIBRARY_PATH on this container):
export LD_LIBRARY_PATH=/tmp/opencode/syslib/root/usr/lib/x86_64-linux-gnu
PLAYWRIGHT_BASE_URL=http://127.0.0.1:5174 \
  npx playwright test e2e/long-thread-profile.spec.ts --project=chromium-1280 --no-deps
PROFILE_RAIL=empty PLAYWRIGHT_BASE_URL=http://127.0.0.1:5174 \
  npx playwright test e2e/long-thread-profile.spec.ts --project=chromium-1280 --no-deps
```

`@tanstack/react-virtual` status: **not installed** (confirmed: no match in
`src/` or `package.json`). No justification exists to add it.
