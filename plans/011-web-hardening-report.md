# Plan 011: Web-ingestion hardening, verification, and final report

> **Executor instructions**: Runs last, after Plans 008–010 merge (or against
> their combined branches — state the base in the execution review). This
> plan adds adversarial coverage and produces the task's final report
> (§13 item 12). It changes tests and docs only, unless a red finding
> forces a minimal source fix in the owning repo (record it explicitly).
>
> **Drift check**: per-repo — state the base commits in the execution review.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MED — adversarial tests may surface real holes; fixing them is in scope but minimal.
- **Depends on**: Plans 008, 009, 010
- **Category**: correctness
- **Planned at**: 2026-11-05

## Why this matters

The task's §8 (SSRF/isolation) and §13 (13-item test list) demand proof,
not just features. This batch runs the adversarial matrix, fills the
remaining coverage (JS-heavy pages, refresh/change detection, RAG
retrieval, end-to-end Agent runs), and writes the final report that
distinguishes implemented-and-verified from designed-only.

## Current state and conventions

- Plan 008 ships SSRF unit coverage; Plan 009 ships tool/contract tests;
  Plan 010 ships UI e2e. This plan is the adversarial + end-to-end layer
  on top, following each repo's existing test idioms (`bun:test`
  colocated, connector `pytest`, Playwright route-mocked e2e).
- No live external network in tests — same rule as every prior plan.

## Scope

**In scope**:
- Connector `Dockerfile` `EXTRAS` default must include `web` (else production
  images lack scrapling and `/web/fetch` fails loud) — one-line build-arg
  change, verified by image-content check or documented manual step.
- SSRF adversarial suite (Plan 008 extension): DNS-rebinding simulation
  (fake resolver flipping mid-redirect-chain), redirect-hop escape,
  metadata-endpoint-by-hostname, subdomain allowlist edge cases
  (`evil-example.com` vs `example.com`), slow-loris budget behavior.
- Org-isolation matrix additions (Gateway): web routes join the existing
  tenant-isolation classification.
- Change-detection/refresh tests: same-bytes idempotency, changed-bytes
  new-row, deleted-page handling per the Plan 009 contract.
- RAG retrieval test: scraped markdown retrievable via existing search.
- Agent tool-calling e2e with mocked connector (mock-LLM pattern).
- Final report doc (`docs/` of the owning repo or the plans folder —
  decide at execution): the §13 12-item list, per-item
  implemented-verified / implemented-unverified / designed-only.
- Minimal source fixes for red findings (record file + reason).

**Out of scope**:
- New features, new tools, browser-engine work
- Infra changes beyond what red findings require

## Steps

### Step 1: Adversarial SSRF + isolation suites

Extend the Plan 008 suites; add Gateway tenant-matrix cases for web routes.

**Verify**: new tests pass; no regressions in the owning suites.

### Step 2: Lifecycle + RAG + Agent e2e

Refresh idempotency/change/deletion; scraped prose searchable; Agent
end-to-end run with mocked LLM + mocked connector fetch.

**Verify**: e2e green on 1280/768/390.

### Step 3: Final report

Write the report; triage every §13 test item (1–13) and every "final
report" bullet (1–12) as implemented-and-verified /
implemented-but-unverified / designed-only. No unverified claims.

**Verify**: report exists; every claim traces to a test run or is
explicitly marked manual/unverified.

## Test plan

Same as the Steps above; plus a full re-run of each repo's canonical
gate at the end.

## Done criteria

- [ ] SSRF adversarial matrix green.
- [ ] Org-isolation coverage includes web routes.
- [ ] Refresh/RAG/Agent e2e green.
- [ ] Final report written with honest per-item status.
- [ ] No files outside Scope are modified.

## STOP conditions

- A red finding requires a design-level change (e.g. async crawl jobs,
  browser engine) — stop, report it as designed-only with the evidence,
  do not silently expand scope.

## Maintenance notes

Re-run the adversarial suites whenever the SSRF validator, fetch caps,
or domain-allowlist logic changes.
