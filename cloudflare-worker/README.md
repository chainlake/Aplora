# Cloudflare Worker — edge warmup

This Worker is the **cross-network** counterpart to the GH Action
`warmup-edge` workflow. GH runners all sit in US data centers, so the
script-based warmup only touches CF edges near the runner — anyone routed
to an Asia or Oceania edge still pays the cold-TTFB cost on the first
visit after deploy. A Worker runs on whichever CF edge handles the
request, so an HTTP invocation from wherever the deploy pipeline runs
still warms that one edge — a small, additive benefit on top of the
script-based warmup, not a substitute for it.

## Files

- `warmup-worker.js` — the Worker source. Wraps the shared
  `../scripts/warmup-core.mjs` with a Worker-side `fetch` shim (which
  adds `cf: { cacheTtl, cacheEverything }` to every request) and the HTTP
  trigger surface. The HTML → entry script → `__vite__mapDeps` discovery
  walk lives in the shared module so it can't drift away from the GH
  Action counterpart.
- `wrangler.toml` — deployment config: name, vars.

## No cron trigger (removed)

This Worker used to also run on a `*/1 * * * *` cron, on the theory that
CF dispatching the scheduled handler across its global POPs over a few
ticks would warm every edge, not just the one the deploy pipeline happens
to land on. Removed after it caused two separate, recurring production
issues, both stemming from the same root cause (this Worker running on
Cloudflare's free plan, which has small per-invocation limits):

1. **`exceededCpu`, every tick, for as long as the deploy pipeline's
   `WARMUP_WORKER_URL` repo variable was unset.** Discovery (fetch HTML +
   entry + shell chunk, regex-scan each) is real CPU work; cron's fallback
   path re-ran it from scratch on every tick when nothing was cached in
   KV, which blew the free plan's CPU budget on essentially every
   invocation. The `try/catch`-based fix attempted at the time didn't
   help — a CPU-budget kill isn't a catchable JS exception.
2. **"Too many subrequests by single Worker invocation."** Even with the
   KV cache correctly populated, warming a chunk list larger than the
   free plan's 50-subrequests-per-invocation cap fails partway through
   every time it's attempted (this project's chunk count is currently
   ~59, so this reliably tripped).

Both are one-line-explainable Cloudflare Workers free-plan limits, not
bugs in the warmup logic itself. Fixing them properly means either
upgrading the Workers plan (higher CPU budget and subrequest cap) or
teaching this Worker to page through the target list a batch at a time
across multiple invocations — judged not worth the cost/complexity given
this project's current traffic: edge warmup exists to avoid a slow
*first* load per edge per deploy, which is a self-healing, one-time-per-
region cost, not an ongoing problem, so running a job every single minute
forever to chase it was disproportionate to the actual value. If
multi-region coverage becomes worth the cost later (meaningfully more
real traffic, spread across more regions), reintroducing cron (ideally
alongside a plan upgrade, so it doesn't reintroduce issue #1) or adding
batched paging (for issue #2) is the way back in — search the git history
on this file for the cron-removal commit for the reasoning in full.

## Deploy

You need `wrangler` on your local box (or use the CF dashboard paste
flow). One-time:

```bash
cd cloudflare-worker
npm i -g wrangler        # if you don't have it
wrangler login            # OAuth against the chainlake CF account
wrangler deploy
```

After deploy, CF will print the worker URL — something like
`https://chainlake-warmup.<your-subdomain>.workers.dev`.

The `wrangler.toml` already sets:

- `BASE_URL = https://app.example.com`  (redeploy the Worker after changing)
- `WARMUP_MODE = all` (warms every chunk reachable from the shell's
  `__vite__mapDeps`. The list is derived from the live bundle, so it
  picks up new chunks automatically — no hand-maintained filename
  whitelist to keep in sync. Set to `agent` or `essential` to narrow
  the warmup to just the AI Agent chain, which also sidesteps the
  50-subrequest cap mentioned above if that becomes a problem again
  before a plan upgrade happens.)

Override either in the CF dashboard under
**Workers & Pages → chainlake-warmup → Settings → Variables**.

## How it helps

| Trigger | Effect | Coverage |
| --- | --- | --- |
| `wrangler deploy` itself | the deploy invocation lands on whichever CF edge handles the upload request — warms that one edge | 1 edge |
| `curl https://chainlake-warmup.<sub>.workers.dev/` (the deploy pipeline's POST-deploy step) | the curl's source IP routes to its nearest edge; that edge gets warmed | the edge(s) near the CI runner |

This is a modest addition on top of the script-based warmup
(`scripts/warmup-edge.mjs`, which does the same discovery + warm from the
GH runner directly) — mainly useful because the Worker's `cf: {
cacheEverything: true }` fetch option interacts with CF's cache slightly
differently than a plain script-side request. It is not a substitute for
real multi-region coverage; see the "No cron trigger" section above for
why that tradeoff was made.

## CI integration

The deploy pipeline POSTs to the Worker after the script warmup (see the
"Trigger Cloudflare Worker warmup" step in your warmup workflow), gated on:

```yaml
env:
  WARMUP_WORKER_URL: ${{ vars.WARMUP_WORKER_URL }}   # https://<your-worker>.<sub>.workers.dev
```

`WARMUP_WORKER_URL` is set as a repository variable (Settings → Secrets
and variables → Actions → **Variables** tab, not Secrets — the endpoint
is intentionally public, it does no auth). Without it, that step is
silently skipped and this Worker never gets invoked at all.

## Test the deployed Worker

```bash
curl https://chainlake-warmup.<sub>.workers.dev/
# or with mode override
curl 'https://chainlake-warmup.<sub>.workers.dev/?mode=all'
```

You should see a JSON response like:

```json
{
  "mode": "all",
  "base": "https://app.example.com",
  "discovered": 59,
  "warmed": 59,
  "ok": 50,
  "failed": 9,
  "wall_ms": 2638,
  "edge": ""
}
```

(`warmed` matches `discovered` because the default mode is `all` — every
discovered chunk is a warm *target*, whether or not the attempt to warm
it actually succeeds. `ok` + `failed` should equal `warmed`; on the free
plan, once the chunk count exceeds 50, expect `failed` > 0 with each
failure's log line reading "Too many subrequests by single Worker
invocation" — see "No cron trigger" above. With `mode=agent` the whole
list is smaller and this shouldn't come up.)

(`edge` is currently always empty — this Worker doesn't read
`request.cf.colo` today, see the comment on `requestEdgeHint()` in
`warmup-worker.js` if you want to wire that up.)
