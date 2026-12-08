# Plan 013: Web-ingestion leftovers — flaky gateway suites, image build, DNS rebinding

> **Executor instructions**: This plan runs AFTER Plan 012 is merged to
> every repo's `main`. Step 0 gates on that: verify the 012 merge commits
> exist on each `main`, record the actual tip SHAs, and use those recorded
> SHAs (not the ones below) as the drift bases. Work in isolated
> worktrees, one branch per repo. No live external network or real LLM in
> tests, ever. Do not merge or push without an explicit order.
>
> **Drift check** (re-anchor to post-012 tips at execution; planned-at
> anchors below): `git -C ~/repos/chainlake-connector diff --stat <CONNECTOR_BASE>..HEAD -- src/chainlake_connector/files/ Dockerfile pyproject.toml uv.lock tests/test_files_*.py` and `git -C ~/repos/chainlake-gateway diff --stat <GATEWAY_BASE>..HEAD -- src/agents/tools.test.ts src/agents/service.test.ts src/api/agent-v2-stream.test.ts src/api/org-providers.test.ts`

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED — touches test robustness, the production image build, and
  the SSRF validator's residual window. No product behavior changes except
  where a red finding forces a minimal fix (record it).
- **Depends on**: Plan 012 merged to `main` on all repos
- **Category**: correctness
- **Planned at**: Connector `aabb40e`, Gateway `01ce365`, Console `f211e398`, 2026-11-06 (pre-012 anchors; re-anchor per Step 0)

## Why this matters

The web-ingestion final report (`plans/web-ingestion-final-report.md`
§11) closed Plans 008–011 with three honest leftovers instead of
pretending they were done:

1. Gateway `bun test --isolate` has 8–14 flaky failures confined to
   untouched LLM-streaming suites (~5 s timeouts, reproduced on clean
   base). Either a real root cause (mock timers, port conflicts, a
   hard-coded 5 s wait on something environmental) or a documented,
   quarantined environmental exclusion — not the current limbo.
2. The connector Docker image was never actually built. `EXTRAS` now
   includes `web` (+012's `browser`), but no one has proven the image
   builds, serves `/web/fetch`, and launches headless Chromium —
   including on pre-AVX2 nodes.
3. DNS rebinding was narrowed (TTL cache + per-hop revalidation) but the
   TOCTOU between check and connect remains documented-but-open.

## Current state and conventions

- Plan 011's adversarial suite lives in
  `tests/test_files_ssrf.py` / `tests/test_files_web_fetch.py`
  (connector) — extend it, don't invent a second harness.
- Gateway flaky family: `src/api/agent-v2-stream.test.ts`,
  `src/agents/service.test.ts`, `src/api/org-providers.test.ts`
  (names may shift; re-enumerate at execution — the signature is
  `~5000ms` timeouts under full-suite parallel load, green in isolation).
- Connector serve path: `Dockerfile` (`EXTRAS` build-arg), single-worker
  uvicorn, `MINIO_*`/`CONNECTOR_INTERNAL_TOKEN` via env. k8s manifests
  live in the separate `chainlake-infra` repo — this plan prepares an
  exact patch file for review; it does NOT apply infra changes or push
  images without an explicit order.
- Frozen-sync recipe (verified): `uv sync --frozen --python 3.12
  --extra duckdb --extra files --extra web --extra pinot`
  (+012's `browser` extra at execution); pandas must stay `<3`,
  duckdb stays `0.10.3`.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Connector full suite | `.venv/bin/python -m pytest tests/ -q` | Exit 0 |
| Gateway flaky-file isolation | `bun test --isolate <files>` | Pin down pre-existing vs introduced |
| Gateway full suite | `bun test --isolate` | Exit 0, or every failure proven environmental per the rule below |
| Gateway types | `bun run typecheck` | Exactly the 13 pre-existing TS2591 errors; no new errors |
| Image build + smoke | `docker build` + `/health` + route + Chromium fixture render | All green; record node CPU flags |

## Scope

**In scope**:
- Connector: `files/ssrf.py` (connect-time re-resolution abort only),
  `Dockerfile` (only if the build proves a line missing), adversarial
  test extensions, `uv.lock` only if a strictly required dep is missing
- Gateway: flaky-suite root-cause fix (timers/ports/waits) or documented
  quarantine with base-line proof — no test deletions, no weakened assertions
- A `docker/` smoke script or doc if one does not exist (keep it minimal)
- Exact `chainlake-infra` patch file (prepared, not applied)

**Out of scope**:
- New features, new endpoints/tables, stealth/captcha/Login handling
- Async crawl-job queues, browser-pool expansion
- Pushing images, applying infra manifests, merging to `main`
- Console changes (nothing outstanding there)

## Steps

### Step 0: Gate on Plan 012 merged

Verify each `main` contains the 012 commits (`git log --oneline -5`);
record actual tip SHAs; create one isolated worktree + feature branch per
touched repo from those tips. If 012 is absent anywhere, STOP and report.

**Verify**: recorded SHAs; clean worktrees on the right bases.

### Step 1: Gateway flaky-suite root cause

Reproduce on clean base first (proves pre-existing). Find the ~5 s
timeout source. Fix the root cause (deterministic timers, port
allocation, adequate timeouts — never delete or weaken tests). If and
only if a failure requires network beyond localhost or a real model,
document it per-file with the base-line evidence and quarantine it
explicitly (skip with reason + tracking note), do not silently ignore.

**Verify**: `bun test --isolate` exit 0, or a per-file environmental-proof
ledger with zero unexplained failures.

### Step 2: Docker image build + smoke

`docker info` must exist, else STOP. Build with the 012-era Dockerfile,
smoke-test: `/health` 200; `POST /web/fetch` without token → 401
(route served + auth enforced); one static fetch against a local
fixture server (no external network); headless Chromium launches and
renders a local JS fixture page; record node CPU flags vs requirements.
Fix `Dockerfile`-level gaps in place (missing installs/paths/flags);
anything bigger is a STOP + report.

**Verify**: build log + smoke outputs attached to the report; no image
pushed.

### Step 3: DNS rebinding residual

Add connect-time re-resolution: abort when the resolved set at connect
time escapes the allowlist that passed at check time (keep the TTL
cache). Extend the 011 adversarial suite (rebinding flip-flop at
connect time, multi-A with one bad IP, slow-drip). No new components,
no infra-level resolver.

**Verify**: new tests green on frozen sync; full suite green.

### Step 4: Infra patch file + final ledger

Write the exact `chainlake-infra` patch (file `apps/connector/
connector.yaml`: memory limit value + browser env knobs) as a reviewable
diff file — do not apply. Update this plan's Done list with the
per-item outcome (fixed vs env-documented), following the final report's
honest triage convention (`implemented-verified` /
`implemented-unverified` / `designed-only`).

**Verify**: patch file exists with file/values/rationale; report complete.

## Test plan

- Flaky-file matrix before/after on base and branch (prove no behavior change beyond robustness).
- Adversarial SSRF incl. connect-time re-resolution; zero live network.
- Image build + smoke on the recorded node type.
- Full per-repo gates per Commands table.

## Done criteria (disposition 2026-11-06, executor ledger)

- [x] Every `bun test --isolate` failure is either fixed with root cause or ledgered as environmental with base-line proof; no test deleted or weakened. — **implemented-verified (no fix needed)**: historical 8–14 LLM-streaming flakes did NOT reproduce — 6× full `bun test --isolate` on post-012 tip `f9e7ac5` (3 solo, 2 concurrent, 1 under connector-pytest load), all 1171/0; suspect-file loops 5×46/0, LLM-family loops 3×95/0. Code audited for the signature (no fixed ports, no large sleeps, fetch stubbed per-test, engine timeouts 60s/180s not 5s). Zero test changes.
- [x] Connector image builds, serves `/web/fetch`, and runs headless Chromium on a fixture page. — **implemented-verified**: `docker build` exit 0 (image 5.41 GB, pre-AVX2 E5-2680 v2 host); smoke — `/health` 200, no-token 401, static/dynamic loopback correctly refused `400 blocked_ssrf`, in-image Chromium 156.0.8078.4 launched as uid 1000 and rendered the JS fixture. Build log + smoke outputs in the execution report. Nothing pushed.
- [x] Connect-time DNS re-resolution aborts escapes; adversarial suite covers it. — **implemented-verified**: `ssrf.confirm_connect_targets` (cache-bypassing fresh resolve vs vetted set; literals skip; mapped-IPv6 normalized) wired into every page fetch (robots path deliberately skipped — fail-open would swallow it); 11 new tests incl. flip-flop/escape/unresolvable/subset/order-wobble + web-level seed/child/slow-drip with call-index pins; full suite 414 green frozen.
- [x] Exact infra patch file prepared (not applied); no image pushed. — **implemented**: `plans/013-infra-connector.patch` (limit 4Gi→5Gi, BROWSER_* knobs, rationale + Pod re-verify note). Image `chainlake-connector:013-smoke` kept local-only.
- [x] No files outside Scope are modified. — connector: `ssrf.py`, `web.py`, 2 test files only (no lock/Dockerfile changes — build proved nothing missing); gateway: zero changes; console: zero changes.

## STOP conditions

- Chromium does not launch on target CPUs and no acceptable flag set exists — stop, report, keep the route 400-gated.
- A red finding needs async jobs, new endpoints/tables, or infra-level DNS — stop, report, do not expand scope.
- No Docker daemon available — record the image step as designed-only with the exact verification commands for the maintainer.
- Any test needs live external network or a real LLM — rewrite it mocked.

## Maintenance notes

Re-run the SSRF suite whenever the validator, caps, or domain-allowlist
logic changes. Re-run the flaky-file matrix after any Gateway test
harness change — never let a new timeout hide inside the known-flaky set
without calling it out.
