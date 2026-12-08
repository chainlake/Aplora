# Web Ingestion Final Report (Plans 008–011)

Date: 2026-11-06. Scope: read-only Agent-driven web ingestion with
Knowledge / Data Prep routing. No `web_search`, no external search APIs,
no crawler infrastructure, no browser engine, no DAX/model changes.

## 1. Final architecture

```text
Agent ──tool──▶ Gateway /api/web/* ──internal──▶ Connector /web/fetch
  │                    │                        (Scrapling Selector parse,
  │                    │                         httpx transport, SSRF guard)
  │                    ▼
  │              ingest (inspect-first, hash-gated)
  │               ├── markdown ──▶ agent_uploads(kind=document, source=web_ingest)
  │               │                    └─▶ existing pipeline: chunking ─▶ bge-m3 ─▶ pgvector RAG
  │               └── tables ──▶ agent_uploads(kind=table, CSV bytes, source=web_ingest)
  │                                    └─▶ existing buildTableSheets ─▶ Plan 002/004 preview/publish
  │                                    └─▶ registered datasets (Plan 002 catalog, org-visible)
  ▼
  list_web_sources / get_web_ingestion_status (read-only, owner-scoped)
  refresh_web_source (same sha → same row; changed sha → new version row)
```

One web resource → multiple derived assets: prose goes Knowledge,
each table goes Data Prep staging, both traceable via `origin_url` on
the upload rows. Nothing auto-publishes; nothing auto-models.

## 2. Changed files (merged SHAs at §12)

- Connector (`0261c00` + `aabb40e`): `files/web.py`, `files/ssrf.py`
  (new), `main.py` (`POST /web/fetch` + `WebFetchRequest`),
  `pyproject.toml` (`web` extra: `scrapling==0.5.1`, httpx→runtime),
  `uv.lock`, `Dockerfile` (`EXTRAS` += `web`),
  `tests/test_files_web_fetch.py`, `tests/test_files_ssrf.py`.
- Gateway (`732159a` + `01ce365`): `api/web-ingestion.ts`
  (`/api/web/fetch|ingest|sources|refresh`), `agents/tools.ts`
  (5 tools), `agents/profiles.ts` (untrusted-content rule),
  `api/agent-files.ts` (`origin_url` column use, `web_ingest` source,
  `createWebUploadFromBytes`), `api/knowledge.ts` (source passthrough),
  `migrations/0062_web_ingest_origin_url.sql` + pg rollup,
  `api/index.ts` (4-line dispatch), tests + tenant matrix entry.
- Console (`6eb96397`): `knowledge/api/{web-source.ts,service.ts,queries.ts,types.ts}`,
  list badge + detail attribution rows, `?fileId=` preselect in Data Prep
  workspace, 4 locale keys en+zh, `e2e/knowledge-web-source.spec.ts`.

## 3. New/changed APIs

- `POST /web/fetch` (connector, internal): `{url, mode, max_pages≤20,
  max_depth≤2, allowed_domains, include/exclude_patterns,
  wait_for_selector, extract, include_links, include_tables}` →
  `{url, final_url, title, fetch_mode, markdown, tables[{columns, rows,
  row_count}], links[], warnings[], pages_fetched, pages_failed}`.
  Stable error codes: `fetch_failed, blocked_robots, blocked_ssrf,
  unsupported_mode, budget_exceeded`.
- `POST /api/web/fetch|ingest`, `GET /api/web/sources`,
  `POST /api/web/refresh` (gateway, MFA-gated mutating routes,
  owner-scoped reads, tenant-matrix classified).

## 4. New Agent tools

`scrape_url`, `crawl_website`, `list_web_sources`, `refresh_web_source`,
`get_web_ingestion_status` (scrape/crawl/refresh = substantive;
list/status = navigation). Strict zod schemas reject buckets/keys/URIs;
audit summaries carry IDs only.

## 5. DB schema + migrations

- `agent_uploads.origin_url TEXT NULL` (`0062_web_ingest_origin_url.sql`
  + pg rollup). No new tables, no new indexes (rides
  `idx_agent_uploads_org_user`), no new timestamp column (`created_at`
  is the fetch time).

## 6. MinIO layout

No new buckets/prefixes. Scraped bytes reuse `agent-uploads/{org}/
{sub}/{uuid}/{name}` originals; derived parquet keeps
`derived/w_<hex>/datasets/…`; connector scraped nothing persists
(stateless, like `/files/parse`).

## 7. Scrapling deployment

Baked into the connector image via the `web` extra (same CI build → push flow). Verified `scrapling==0.5.1` (deps only
`cssselect/orjson/tld/w3lib`); its `Fetcher` is unusable without the
browser `fetchers` extra, so transport is `httpx` (streaming caps) and
extraction is Scrapling's `Selector` tree + bounded renderers — static
parsing fully works, browsers remain out of scope. `DOCLING_ENABLED`
unchanged; tables never touch docling (unchanged precedent).

## 8. Knowledge / Data Prep routing

Knowledge: markdown uploads flow through the unchanged
chunk→embed→pgvector pipeline (content-hash dedup free). Data Prep:
CSV table uploads flow through unchanged `buildTableSheets` +
Plan 002 `resolveSources` + Plan 004 tools + Console workspace.
`?fileId=` deep-links a staged table into Data Prep.

## 9. Security and tenant isolation

SSRF guard (`files/ssrf.py`): http(s) only, no credentials in URL,
private/loopback/link-local/multicast + metadata endpoints blocked
(literal + resolved IPs, redirect hops re-validated, DNS TTL cache with
documented rebinding residual), port allowlist, body/timeout budgets,
robots.txt honored, disallowed pages recorded not fetched.
Gateway: actor org from auth context (never client-supplied),
owner-scoped reads, permission re-checks on every read/publish,
Idempotency-Key publish path untouched, MFA on mutating routes,
audit summaries stripped of scraped content. Prompt + tool guidance mark
scraped content untrusted (no prompt-injection via pages, no
permission bypass).

## 10. Test results

- Connector: full `pytest tests/` → **351 passed** (frozen lock,
  py3.12): 208 baseline + 90 Plan 008 + 53 adversarial.
- Gateway: changed-file suites green; `bun test --isolate` →
  ~1158 passed with 8–14 failures confined to untouched LLM-streaming/
  provider suites (~5 s timeouts), reproduced on pristine base
  (`928ddd5`) in this environment — pre-existing flakes, unrelated.
  `tsc`: 13 pre-existing TS2591 only.
- Console: `test:unit` 150 passed, `lint`/`tokens` clean, `tsc` parity
  with `main`, new e2e 3/3 on 1280/768/390 (+404-degradation case),
  1280-light screenshots self-checked.

## 11. Open issues

1. `Dockerfile` builds the image but was not built here (network-heavy);
   verify at deploy that the published image serves `/web/fetch`.
2. Rebind-residual: DNS TTL cache narrows but does not close rebinding;
   accepted risk, documented in code.
3. Dynamic (`DynamicFetcher`) / stealth pages: explicitly 400 —
   needs a browser-engine decision + infra (separate plan).
4. Full-suite LLM-streaming flakes pre-date this work (base exhibits them).

## 12. Scaling notes

Crawl locally instead of paginating forever: `max_pages≤20`,
45 s connector budget < 55 s gateway timeout; per-domain politeness via
robots + per-page timeouts. If larger crawls are ever needed, add a
Gateway job table + sweeper (the documented pattern) — do not stretch
timeouts. Per-org quotas and browser-pool limits belong to that future
plan, not this one.

## 13. Task §8 test-list disposition (§13 report requirement)

| # | Test | Status |
|---|---|---|
| 1 | 普通静态文章 | ✅ verified (mocked transports) |
| 2 | JS 动态网页 | designed-only (deferred; dynamic mode 400s — §11.3) |
| 3 | 含 HTML 表格 | ✅ verified (mocked) |
| 4 | 混合正文+表格双 Plane | ✅ verified (dual-asset path) |
| 5 | 多页面 Crawl | ✅ verified (mocked, caps enforced) |
| 6 | 重复 URL | ✅ verified (canonicalization/dedupe) |
| 7 | 内容变化后 Refresh | ✅ verified (hash-gated, history kept) |
| 8 | 抓取失败重试 | designed-only (per-page failures recorded + budgets enforced; no retry loop — single attempt per page) |
| 9 | SSRF 测试 | ✅ verified (adversarial matrix incl. rebinding sim) |
| 10 | 组织隔离测试 | ✅ verified (matrix + cross-org cases) |
| 11 | Knowledge RAG 检索 | ✅ verified (mocked embed, real query path) |
| 12 | Data Prep Preview/Publish | ✅ verified (mocked materialize + resolveSources) |
| 13 | Agent Tool Calling E2E | ✅ verified (LLM-free mocked chain, audit clean) |

Legend: ✅ = implemented + verified in this delivery (mocked external
edges, zero live network/LLM). No item is claimed beyond what the
referenced suites assert.
