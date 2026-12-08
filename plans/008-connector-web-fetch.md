# Plan 008: Connector static web fetch (Scrapling Level 1)

> **Executor instructions**: This plan changes only `chainlake-connector`.
> No browser engine, no crawl jobs, no persistence — stateless fetch and
> extract only, mirroring the `/files/parse` shape. Verify the real
> Scrapling 0.5.1 API against the installed package before coding; do not
> write interfaces from memory.
>
> **Drift check**: `git -C ~/repos/chainlake-connector diff --stat f80c870..HEAD -- src/chainlake_connector/files/web.py src/chainlake_connector/files/ssrf.py src/chainlake_connector/main.py pyproject.toml uv.lock tests/test_files_web*.py`

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MED — new outbound-network surface; must be SSRF-tight.
- **Depends on**: none (reads Plans 001 patterns only)
- **Category**: direction
- **Planned at**: Connector `f80c870`, 2026-11-05

## Why this matters

The Agent cannot ingest user-specified web pages today. Scrapling
(`scrapling==0.5.1`, verified installable: deps are only
`cssselect/orjson/tld/w3lib`) fits the connector as a `files/web.py`
submodule behind internal routes. Level 1 (static) only: Scrapling ships
no browser engine, and the connector image (8 CPU / 4 GiB, docling already
resident) has no headless-browser runtime — Levels 2/3 stay explicitly out
until a dedicated infra decision is made.

## Current state and conventions

- `src/chainlake_connector/main.py:77-87` gates everything but `/health`
  behind `X-Internal-Token`; new routes inherit this automatically.
- `/files/parse` (`main.py:497`, `ParseFileRequest :161`) is the shape
  precedent: Pydantic request model, `asyncio.to_thread` offload
  (`main.py:504-507`), sanitized errors, no raw exception text.
- DuckDB is per-request `:memory:` + close (`files/parse.py:158-161`);
  the new module must not add pooling or shared state.
- SSRF posture today is "we never fetch user URLs"
  (verified 2026-11-05): `transform.py:209-275` allowlists logical source
  IDs and bans raw URLs. The new fetcher is the first code that touches
  attacker-influenced URLs and must bring its own guard
  (`files/ssrf.py`, new).
- Runtime deps have no HTTP client (`httpx` is dev-only yet imported by
  `conn_pinot.py:38`); Scrapling's Fetcher brings its own transport —
  verify at implementation whether `httpx` must move to runtime deps.
- `pyproject.toml` optional-extras pattern; `uv.lock` is committed and
  must be re-locked (`uv lock`) with the diff reviewed (see Plan 007
  follow-up: pandas is capped `<3` for duckdb 0.10.3 — do not loosen).

## Contract

`POST /web/fetch` (internal, token-gated), request:

```json
{
  "url": "https://example.com/article",
  "mode": "auto",
  "max_pages": 1,
  "max_depth": 0,
  "allowed_domains": ["example.com"],
  "include_patterns": [],
  "exclude_patterns": [],
  "wait_for_selector": null,
  "extract": "auto",
  "include_links": true,
  "include_tables": true
}
```

- `mode: auto|static` only (`dynamic`/`stealth` rejected with 400 and a
  message pointing at the deferred browser decision).
- `max_pages` 1..20, `max_depth` 0..2, defaults 1/0; multi-page follows
  same-registrable-domain links only, canonicalizes, dedupes, loop-guards,
  per-page timeout, total time budget that fits the Gateway's 60 s parse
  timeout with headroom (target p99 well under).
- Response (bounded; never raw HTML beyond a small snippet for debugging,
  never full HTML into the result):

```json
{
  "url": "...", "final_url": "...", "title": "...",
  "fetch_mode": "static",
  "markdown": "...",
  "tables": [{ "columns": [], "rows": [[]], "row_count": 0 }],
  "links": ["..."],
  "warnings": ["..."],
  "pages_fetched": 1, "pages_failed": 0
}
```

- Markdown tables use GitHub syntax so the existing heading-aware
  `chunkMarkdown` keeps table rows intact.
- SSRF guard (`files/ssrf.py`): http/https only; block localhost,
  private/loopback/link-local/multicast IPv4+IPv6, cloud metadata
  endpoints; resolve-then-check DNS with a short TTL cache (document the
  residual rebinding window rather than claiming to close it); re-validate
  every redirect hop; port allowlist (80/443 + explicit opt-in list);
  response body cap; connect+read timeouts.
- `robots.txt` respected via stdlib `urllib.robotparser` with the
  connector's identifying User-Agent; disallowed URLs are skipped with a
  `warnings` entry, never an error.
- Errors are stable strings (`fetch_failed`, `blocked_robots`,
  `blocked_ssrf`, `unsupported_mode`, `budget_exceeded`) — no upstream
  text, no HTML snippets in errors.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Tests | `.venv/bin/python -m pytest tests/test_files_web_fetch.py tests/test_files_ssrf.py -q` | All pass |
| Full suite | `.venv/bin/python -m pytest tests/ -q` | Exit 0, count matches/beats 208 baseline |
| Lock check | `git diff --stat uv.lock` | Reviewed; pandas stays `<3`, duckdb stays `0.10.3` |

## Scope

**In scope**:
- `src/chainlake_connector/files/web.py` (new), `src/chainlake_connector/files/ssrf.py` (new)
- `src/chainlake_connector/main.py` (route + request model only)
- `pyproject.toml` + `uv.lock` (scrapling pin; httpx to runtime only if the verified API needs it)
- `tests/test_files_web_fetch.py`, `tests/test_files_ssrf.py` (new)

**Out of scope**:
- Browser engines, DynamicFetcher/StealthyFetcher, crawl-job persistence
- Gateway/Console/SLayer changes (Plans 009/010)
- pandas cap loosening, duckdb upgrade

## Steps

### Step 1: SSRF guard + tests first

Implement `files/ssrf.py` (validate → normalized URL or typed rejection)
with unit tests: blocked hosts/IP ranges/metadata endpoint/redirect hop,
port policy, body cap, robots skip. No network in these tests (inject a
fake resolver/fetcher).

**Verify**: new ssrf tests pass; full suite still green.

### Step 2: Static fetch + extraction behind `POST /web/fetch`

Install and probe the real `scrapling==0.5.1` API in the worktree venv
before coding (`Fetcher.get`, markdown export, table/link extraction —
record actual call shapes in a code comment). Single-page first, then
bounded same-domain link-following honoring `max_pages/max_depth`,
canonicalization, dedupe, per-page timeout, total budget. Emit the
contract schema above with row/char caps.

**Verify**: mocked-transport tests for single/multi-page, caps,
canonicalization, loop guard, timeout budget, robots skip, error-shape
stability; no live external fetches in tests.

### Step 3: Wire route + lockfile

Add the route + Pydantic model, pin `scrapling==<verified>`, `uv lock`,
review the lock diff (pins must not move except additions + pandas stays
`<3`). Run the full suite.

**Verify**: full `pytest tests/` green on a frozen sync; lock diff sane.

## Test plan

- SSRF matrix: localhost/127/10/8/172.16/192.168/::1/link-local/multicast/
  metadata IP + hostname resolving to same; redirect chain escaping scope;
  non-http schemes; disallowed ports; oversize bodies; slow servers vs budget.
- robots.txt allow/disallow/skip accounting in `warnings`.
- Caps: max_pages/max_depth enforced, canonical dedupe, no infinite loops.
- Contract: markdown tables in GitHub syntax; tables carry columns+rows;
  errors are stable codes without upstream text.

## Done criteria

- [ ] `POST /web/fetch` fetches bounded static pages and returns the contract.
- [ ] SSRF guard blocks the matrix above; `dynamic`/`stealth` 400 clearly.
- [ ] Full connector suite green on a frozen `uv sync`.
- [ ] Lock diff reviewed: no unrelated pin moves.
- [ ] No files outside Scope are modified.

## STOP conditions

- Installed Scrapling's API differs incompatibly from the design (e.g. no
  markdown/table export without a browser) — stop and re-scope, do not
  shim around it.
- Static fetch cannot meet the total time budget for the max caps — lower
  the caps rather than expanding timeouts.
- Any test requires live external network — rewrite it mocked.

## Maintenance notes

`web.py` stays stateless like `/files/parse`. If a persistent crawl-job
queue is ever needed, it belongs in the Gateway (which owns Postgres),
not here — this module keeps no tables and no background tasks.
