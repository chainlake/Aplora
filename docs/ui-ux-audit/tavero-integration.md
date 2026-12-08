# Tavero integration — feasibility & setup

Evaluated 2026-11-18 against tavero 0.7.0 (MIT, modified 2026-10-25).

## Verdict: compatible, integrated as config; install deferred

| Requirement | Tavero capability | Fit |
|---|---|---|
| React SPA | React 19 + Vite dev builds (uses React dev fiber data) | ✅ repo is React 19.2.4 + Vite 7 |
| Runtime inspection | Crawls dev server at mobile/tablet/desktop, maps elements → component + file:line | ✅ |
| Cross-page consistency | buttons / cards / colors / scales rules, stable finding ids | ✅ |
| Token inconsistency | Colors outside tokens + nearest token (ΔE) + hardcoded literal file:line | ✅ overlaps `lint:tokens`; Tavero sees *rendered* values |
| Actionable for agents | MCP tools (`tavero_context`, `tavero_findings`, `tavero_finding`, `tavero_scan`, `tavero_diff`) + `expected` token/component | ✅ |
| Dark theme | Extra desktop dark pass, reports light-stuck backgrounds / dark-on-dark text | ✅ (Tailwind class dark mode is supported) |

## Known limits (why Tavero is necessary but not sufficient)

- Buttons/cards/scales are checked on the **light theme only**; dark gets
  color checks only.
- Card detection is **heuristic / preliminary**.
- No interaction-state, loading/empty/error-variant, keyboard-focus, or
  information-hierarchy coverage — those stay on Playwright + human review
  (see `UI-QUALITY.md` §7).
- Human decisions (`Fix` / `Intended` / `Canonical`) need the local panel
  (`npx tavero ui --open`).

## Setup (exact commands)

```bash
# registry must stay public (see AGENTS.md lockfile rule)
npm install --registry=https://registry.npmjs.org --save-dev tavero
npx playwright install chromium   # only if the Tavero browser is missing
npx tavero login --url http://127.0.0.1:5173/login   # one-time, by a human (use the
                                              # 127.0.0.1 origin: Tavero's preflight check can fail
                                              # on `localhost` where ::1 takes precedence)
npm run tavero:scan        # full crawl: npx tavero scan --url http://127.0.0.1:5173
npm run tavero:findings    # worst-first list
npx tavero finding <id>    # one finding: file:line + expected token/component
# after a fix, rescan only what changed, then:
npm run tavero:diff
```

Agent loop (also in `UI-QUALITY.md`): `tavero_context` before writing UI →
fix one finding using its `expected` → partial `tavero_scan(routes+rules)` →
`diff` lists it resolved. Never write under `.tavero/` (gitignored except
`decisions.json`, which is committed to share Fix/Intended/Canonical calls).

## MCP wiring

`.mcp.json` registers a `tavero` server (`npx tavero mcp`). After install,
confirm the launch command against `node_modules/tavero/SKILL.md` (and mirror
it to `.claude/skills/tavero/SKILL.md` for Claude Code) — the exact
subcommand was taken from Tavero's agent docs and has not been run in this
environment yet.

## Status / blocker

~~`npm install` could not run in this session~~ — RESOLVED 2026-11-18 (Phase 2):
`node_modules` ownership repaired project-locally, `npm install tavero`
completed from the public registry (lockfile `resolved` verified
`registry.npmjs.org`), three authenticated scans executed against the stub
gateway (see `final-verification-report.md` §2). Remaining manual step for a
real-backend environment: `npx tavero login --url http://127.0.0.1:5173/login`
(one-time, by a human) to replace the stub session, then
`npm run tavero:scan`; triage with the panel; `decisions.json` is already
committed and shared.
