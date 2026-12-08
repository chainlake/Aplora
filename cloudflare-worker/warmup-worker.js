/**
 * Cloudflare Worker that warms the edge cache for the Chainlake Console SPA.
 *
 * Why this exists: GH Action runners all sit in US data centers, so a
 * single-region warmup only touches CF edges near the runner. Workers run
 * on whichever CF edge handles the request, so an HTTP invocation from
 * wherever this Worker happens to run lands on and warms that edge.
 *
 * One trigger:
 *   - HTTP: any GET to <worker-url>/ (the deploy pipeline POSTs to it
 *     right after every deploy — see your warmup workflow)
 *
 * There used to also be a cron trigger (every minute, dispatched globally
 * by CF, to warm more edges over time than a single deploy-time request
 * could reach). Removed: cron ran full chunk discovery on every tick
 * whenever nothing was cached, which is real CPU work and repeatedly blew
 * the plan's per-invocation CPU budget (see git history on this file for
 * the incident). Fixing that properly (either upgrading the Workers plan,
 * or teaching this Worker to page through the target list a subrequest
 * batch at a time) was judged not worth the cost/complexity for this
 * project's current traffic: the entire point of edge warmup is avoiding
 * a slow *first* load per edge per deploy, which is a self-healing,
 * one-time-per-region cost, not an ongoing problem — and cron running
 * every minute forever is disproportionate to that. A single HTTP
 * invocation right after deploy still warms whatever edge the GH runner
 * lands on, so this Worker still does something instead of nothing; if
 * multi-region coverage becomes worth the cost later, cron (or a
 * multi-region CI runner) is the way back in.
 *
 * The chunk-discovery / mode-filtering logic is shared with
 * `scripts/warmup-edge.mjs` via `scripts/warmup-core.mjs` — change it
 * once, both consumers pick it up. The only thing this file owns is the
 * Worker-specific `fetch` shim (which adds `cf: { cacheTtl,
 * cacheEverything }` to every request) and the HTTP trigger surface.
 *
 * Cloudflare Workers cap the number of subrequests a single invocation
 * may issue (50 on the free plan, 1000 on paid — see
 * https://developers.cloudflare.com/workers/wrangler/configuration/#limits).
 * If the discovered chunk list is larger than that cap, `warmTargets`
 * below will start failing partway through with "Too many subrequests by
 * single Worker invocation" for whatever's left — a deliberately accepted
 * limitation, not a bug: the chunks that don't get warmed this way still
 * get warmed the normal way, by real visitors' first requests.
 *
 * Env / wrangler vars:
 *   BASE_URL     default https://app.example.com
 *   WARMUP_MODE  'all' (default) | 'agent' | 'essential'
 */

import { discoverChunks, filterByMode } from '../scripts/warmup-core.mjs';

const DEFAULT_BASE = 'https://app.example.com';

const HEADERS = {
  'user-agent': 'chainlake-warmup-worker/1.0 (+https://github.com/chainlake/chainlake-console)',
  accept: '*/*'
};

// Cloudflare-cached fetch: every request goes through CF's edge cache,
// and we tell the cache to keep the response for a year (matches the
// `public/_headers` rule on the bundle: max-age=31536000, immutable).
const CACHE_INIT = { cf: { cacheTtl: 31536000, cacheEverything: true } };

function log(...args) {
  console.log(`[warmup] ${args.join(' ')}`);
}

function pick(url, env, name, fallback) {
  return env[name] || url.searchParams.get(name.toLowerCase()) || fallback;
}

/** Worker-side network shim used by `discoverChunks`. Adds the cf cache
 *  options to every request — both for reading the HTML/entry/shell and
 *  for the warmup GETs (those use the same init via `timed`). */
async function fetchText(url) {
  const r = await fetch(url, { headers: HEADERS, ...CACHE_INIT });
  if (!r.ok) throw new Error(`fetch ${url} -> ${r.status}`);
  return r.text();
}

async function timed(url) {
  const start = Date.now();
  try {
    const res = await fetch(url, { headers: HEADERS, ...CACHE_INIT });
    if (res.body) {
      try {
        await res.arrayBuffer();
      } catch {
        /* ignore */
      }
    }
    return { ok: res.ok, status: res.status, ttfb: 0, total: Date.now() - start, url };
  } catch (err) {
    return { ok: false, status: 0, ttfb: 0, total: Date.now() - start, url, error: err.message };
  }
}

// Discovery is the CPU-heavy part (fetch HTML + entry + shell chunk, scan
// the full text for chunk references). On free-tier Workers it can exceed
// the 10ms CPU budget, so it must run only once per deploy — the HTTP
// trigger — and its result is cached into KV for cron ticks to consume.
async function doWarmup(base, mode) {
  const t0 = Date.now();
  log(`mode=${mode} base=${base}`);
  const all = await discoverChunks({ baseUrl: base, fetchText });
  log(`discovered ${all.length} chunk URLs`);
  const targets = filterByMode(all, mode);
  return warmTargets(base, targets, mode, t0, all.length);
}

async function warmTargets(base, targets, mode, t0, discoveredCount) {
  log(`warming ${targets.length} chunks`);
  let ok = 0;
  let failed = 0;
  for (const u of targets) {
    const abs = u.startsWith('http') ? u : `${base}/${u}`;
    const r = await timed(abs);
    if (r.ok && r.status === 200) {
      ok++;
      log(`200 ${r.total}ms  ${u}`);
    } else {
      failed++;
      log(`${r.status || 'ERR'} ${r.total}ms  ${u}${r.error ? ' (' + r.error + ')' : ''}`);
    }
  }
  const summary = {
    mode,
    base,
    discovered: discoveredCount,
    warmed: targets.length,
    ok,
    failed,
    wall_ms: Date.now() - t0,
    edge: requestEdgeHint()
  };
  log(`done ok=${ok} failed=${failed} wall=${summary.wall_ms}ms`);
  return summary;
}

// Best-effort hint at which edge this Worker is running on. CF exposes
// the colo via request.cf.colo (Workers) or the cf ray header -- this
// function doesn't currently plumb `request` through to read it, so it's
// always ''. Left as a no-op rather than wired up: the only remaining
// caller (the HTTP fetch handler) does have a `request` available, so
// implementing this for real is possible, but that's a separate,
// unrequested feature addition, not part of this cleanup.
function requestEdgeHint() {
  return '';
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const base = pick(url, env, 'BASE_URL', DEFAULT_BASE);
    const mode = pick(url, env, 'WARMUP_MODE', 'all');
    try {
      const summary = await doWarmup(base, mode);
      return new Response(JSON.stringify(summary, null, 2), {
        status: summary.failed === 0 ? 200 : 207,
        headers: { 'content-type': 'application/json; charset=utf-8' }
      });
    } catch (err) {
      log(`ERROR ${err.message}`);
      return new Response(JSON.stringify({ error: err.message }, null, 2), {
        status: 502,
        headers: { 'content-type': 'application/json; charset=utf-8' }
      });
    }
  }
};
