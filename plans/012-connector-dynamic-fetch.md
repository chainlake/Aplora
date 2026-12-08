# Plan 012: Connector dynamic fetching via headless Chromium (Scrapling Level 2)

> **Executor instructions**: This plan changes `chainlake-connector`,
> one Gateway tool-description line, and documents (not applies) the
> `chainlake-infra` resource patch. Verify the real playwright +
> headless-Chromium path against the installed packages before coding
> (Step 1 is a launch + render probe, not an assumption); do not write
> browser code from memory. No stealth, no crawl jobs, no persistence —
> dynamic rendering only, same stateless response contract as Plan 008.
>
> **Drift check**: `git -C ~/repos/chainlake-connector diff --stat 0261c00..HEAD -- src/chainlake_connector/files/web.py src/chainlake_connector/files/browser.py src/chainlake_connector/main.py pyproject.toml uv.lock Dockerfile tests/test_files_web*.py tests/test_files_browser.py`

## Status

- **Priority**: P2
- **Effort**: L
- **Risk**: HIGH — headless browser in a 4 Gi shared service image.
- **Depends on**: Plan 008 (frozen `/web/fetch` contract)
- **Category**: direction
- **Planned at**: Connector `0261c00` (Plan 008 merged), Gateway `928ddd5`, 2026-11-05
- **Re-scoped**: 2026-11-06 — Step 1 STOP: `DynamicFetcher` does not exist
  in scrapling 0.5.1 (verified: no such class; `dir(scrapling.fetchers)`
  has no dynamic entry; the only browser stack is patchright-based
  stealth, which stays OUT). Engine changed to official playwright +
  headless Chromium with rendered HTML fed back into Scrapling's
  `Selector` parse (see Engine decision). Prior worktree
  `/tmp/opencode/chainlake-connector-012` + branch
  `feature/connector-dynamic-fetch-012` are clean and reusable; no code
  was written.

## Why this matters

Plan 008 proved its boundary honestly: Vue/React SPAs return a shell
with no content (verified live: `whtdsc.com` transaction detail —
`<div id="app">` + "Loading...", zero tables). Static-only is a
completed, correct subset, not a bug. This plan adds opt-in JS rendering
for exactly that class, without changing the contract shape or the
no-browser default.

## Engine decision (locked by this plan, not left to implementation)

- Use official `playwright` (sync API) + headless Chromium (re-scoped
  2026-11-06: scrapling 0.5.1 has no `DynamicFetcher`; its only browser
  stack is patchright-based stealth, which stays OUT). No fingerprint
  spoofing, no cloudflare-solving, no stealth plugins — plain headless
  browsing only, which is normal page fetching, not circumvention.
  Rendered HTML is fed back into Scrapling's `Selector` tree and the
  existing bounded renderers, so extraction stays in one grammar.
- Transport stays `httpx` for static; browser path only when
  (a) caller passes `mode: 'dynamic'`, or (b) `mode: 'auto'` AND the
  static result is empty AND the shell shows JS-app signals (`#app`/
  `#root` mount node, `noscript` JS-required note, framework bundles).
  Empty-but-not-app-shell pages do NOT escalate (avoid burning browser
  budget on plain-empty pages).
- One shared headless Chromium, one incognito context per fetch
  (cross-tenant isolation: contexts never reused across requests),
  closed after each fetch. Single in-process semaphore (max 1 concurrent
  render — same pattern as the docling gate).
- `wait_for_selector` becomes real on the dynamic path (wait for
  attached state, bounded by the per-page timeout); on the static path
  it stays a presence check (already documented in the tool contract).

## Current state and conventions

- `files/web.py` (Plan 008): static `httpx` fetch, `Selector` parse,
  bounded renderers, 45 s total budget, `MAX_*` caps, `WebFetchError`
  stable codes.
- `files/ssrf.py`: entry-URL guard (literal + resolved IP, redirect-hop
  revalidation, DNS TTL cache, port allowlist, body/timeout budgets,
  robots.txt).
- `main.py`: `POST /web/fetch` + `WebFetchRequest`
  (`mode: auto|static` — this plan adds `'dynamic'` to the enum);
  uvicorn runs single-worker (Dockerfile CMD has no `--workers`), so a
  lazy process-singleton browser is safe.
- Connector image: `Dockerfile` `EXTRAS` includes `web` (Plan 011);
  k8s `apps/connector`: req 500m/1Gi, lim 8 CPU/4 Gi (Plan 008 audit).
- Pre-AVX2 nodes (E5-2680 v2 — the documented duckdb-pin reason):
  headless Chromium on these CPUs is the top deployment risk (see STOP).

## Contract changes (all additive, backward compatible)

- `mode` gains `'dynamic'`; `auto` may escalate static→dynamic once per
  request when the JS-shell heuristic fires (record the escalation in
  `warnings`, `fetch_mode: 'dynamic'` in the response).
- Response shape unchanged (same fields, same caps); tables/markdown
  renderers reused on the rendered DOM.
- Subresource containment: the browser MUST NOT become an open proxy —
  this is load-bearing now that a real browser executes page JS (XHRs,
  beacons, subresources). Abort in `page.route` anything that is not
  http(s), plus any host resolving (at request time) to a blocked range
  per the existing `ssrf` predicates (reuse the IP-classification
  helpers; DNS resolve per distinct host with the same TTL cache).
  Same-domain + CDN subresources stay allowed; document the residual
  (TOCTOU between check and connect) like Plan 008 did.
- Sandbox: keep Chromium sandbox enabled; only if the nodes reject it
  (user namespaces), fall back to an explicit, commented
  `--no-sandbox` with the justification recorded — never silently.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Tests | `.venv/bin/python -m pytest tests/test_files_web_fetch.py tests/test_files_ssrf.py tests/test_files_browser.py -q` | All pass |
| Full suite | `.venv/bin/python -m pytest tests/ -q` | Exit 0, count matches/beats 351 baseline |
| Lock check | `git diff --stat uv.lock` | pandas stays `<3`, duckdb stays `0.10.3` |

## Scope

**In scope**:
- `src/chainlake_connector/files/browser.py` (new: singleton browser,
  per-fetch incognito context, subresource guard, budget accounting)
- `src/chainlake_connector/files/web.py` (dynamic path + escalation heuristic only)
- `src/chainlake_connector/main.py` (`mode` enum + pass-through only)
- `pyproject.toml` + `uv.lock` (new `browser` extra: `playwright`;
  playwright browsers downloaded at image build, not at test time)
- `Dockerfile` (`EXTRAS` += `browser`; `playwright install --with-deps
  chromium` step — verify apt availability in the base image first;
  `PLAYWRIGHT_BROWSERS_PATH` if needed)
- `tests/test_files_browser.py` (new) + extensions to web/ssrf tests
- Gateway `src/agents/tools.ts`: update the `scrape_url` static-only
  sentence to describe dynamic escalation (one line + test fix if a test
  snapshots it)

**Out of scope**:
- StealthyFetcher / anti-detection / captcha / login handling (still 400,
  explicit unsupported)
- Crawl-job persistence, Gateway async workers, Console changes
- `chainlake-infra` manifests themseleves (document the exact patch:
  file, values, rationale — apply manually at deploy)
- pandas cap loosening, duckdb upgrade

## Steps

### Step 1: Prove the browser path in this environment

Install the `browser` extra in the isolated worktree venv, then probe,
in order: (a) official `playwright` sync API imports and drives a
headless Chromium against a local `http.server` fixture serving a
JS-rendered page; (b) the rendered DOM feeds the existing
Scrapling-`Selector` extraction and bounded renderers unchanged;
(c) record CPU flags of the probe machine and whether they cover the
pre-AVX2 production nodes (E5-2680 v2) — if the probe machine has AVX2
but prod does not, the launch verdict stays open and Step 1 does NOT
count as passed for deploy purposes (see STOP). Keep the probe as a
scratch (uncommitted) script; record versions + flags + outcome in a
code comment where the browser singleton will live.

**Verify**: scratch probe renders the fixture (markdown + tables);
CPU/flag assessment written down; no code committed yet.

### Step 2: Browser singleton + subresource guard + tests

Implement `browser.py` per the contract (singleton, per-fetch incognito
context, semaphore max 1, shared budget accounting with the static
path, subresource abort via `page.route` + `ssrf` IP predicates).
Unit-test with a fake page/context/browser (zero real browser in unit
tests); integration test with the real headless Chromium against the
local fixture server, skipped automatically when the browser binary is
absent (`pytest.mark.skipif`), so frozen-sync CI without browsers stays
green.

**Verify**: new tests green with and without a browser binary present.

### Step 3: Wire escalation + route + lockfile + Dockerfile

`mode: 'dynamic'` pass-through; `auto` single-escalation on JS-shell
signals with `warnings` entry; `Dockerfile` changes; `uv lock`;
full suite on frozen sync.

**Verify**: full `pytest tests/` green; lock diff reviewed (no
unrelated pin moves); `git diff --check` clean.

### Step 4: Gateway tool-contract line + infra patch doc

Update the `scrape_url` description (dynamic escalation behavior);
write the exact `chainlake-infra` patch (file `apps/connector/
connector.yaml`: memory limit value + justification; browser env knobs
`BROWSER_ENABLED/BROWSER_MAX_CONCURRENCY/BROWSER_PAGE_TIMEOUT`) into
the execution notes — apply manually at deploy, never from the agent.

**Verify**: gateway targeted tests green; `tsc` baseline unchanged.

## Test plan

- Real-Chromium-against-local-fixture integration (gated skip).
- Fake-browser unit tests: singleton reuse, context-per-fetch isolation,
  semaphore, budget sharing, subresource abort matrix (private IP host,
  metadata hostname, non-http scheme, CDN allowed).
- Escalation matrix: static-empty + app-shell → dynamic once;
  static-empty without shell signals → no escalation; explicit dynamic;
  stealth/dynamic-unsupported paths unchanged (stealth still 400).
- No live external network in any test, ever.

## Done criteria

- [ ] JS-rendered fixture page yields markdown + tables through the
  dynamic path; static path behavior byte-identical.
- [ ] Subresource guard blocks the SSRF matrix at the browser layer.
- [ ] Caps/budgets hold (shared 45 s envelope; one render at a time).
- [ ] Dockerfile + lock reviewed; infra patch documented with exact values.
- [ ] Full suite green on frozen sync; no unrelated pin moves.
- [ ] No files outside Scope are modified.

## STOP conditions

- Chromium does not launch on the target CPUs (SIGILL/pre-AVX2, or probe
  machine has AVX2 while prod nodes do not — inconclusive counts as not
  passed) or the sandbox is unusable and `--no-sandbox` is deemed
  unacceptable — stop, report, do not ship a neutered browser.
- The installed playwright/Chromium API differs incompatibly from the
  verified probe — stop and re-scope, do not shim around it.
- Any test needs live external network or a real LLM — rewrite it mocked.
- Infra cannot take the memory increase — stop; the feature stays
  image-gated off (route 400s with a clear message) rather than
  destabilizing the shared service.

## Maintenance notes

The browser is the most expensive shared resource in the connector
after docling. Keep exactly one render path (official playwright driving
headless Chromium, parsed via Scrapling's Selector), one concurrency
slot, and the shared budget envelope; any second browser consumer must
go through `browser.py`, never a private launch.
