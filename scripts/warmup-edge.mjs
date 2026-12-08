#!/usr/bin/env node
/**
 * Edge-cache warmup for the Chainlake Console SPA.
 *
 * Walks the deployed bundle's __vite__mapDeps graph to find every JS/CSS chunk
 * the AI Agent (and other) pages need, then issues GETs against each so the
 * Cloudflare edge nearest the runner serves them from cache on the next real
 * visitor. This addresses the "first visitor after a deploy pays the cold
 * edge → origin round-trip" problem: the deploy ships new content-hashed
 * chunks that the edge has never seen.
 *
 * Cache headers are checked by `public/_headers` (public, max-age=31536000,
 * immutable) so a successful warmup sticks for the lifetime of that hash.
 *
 * The actual chunk-discovery / mode-filtering logic lives in
 * `scripts/warmup-core.mjs` and is shared with the Cloudflare Worker at
 * `cloudflare-worker/warmup-worker.js`. This file is just the Node CI
 * entry point: argument parsing, logging, retry, summary. The Worker
 * counterpart adds global edge coverage via cron + HTTP invocation.
 *
 * Usage:
 *   node scripts/warmup-edge.mjs [--base-url=https://...] [--mode=all|agent|essential]
 *
 * Defaults: base-url=https://app.example.com, mode=all
 *   - all       warm every chunk reachable from the shell's __vite__mapDeps
 *   - essential warm only what the AI Agent page needs (smaller blast radius)
 *   - agent     alias for essential, kept for clarity
 */

import { setTimeout as sleep } from 'node:timers/promises';
import { discoverChunks, filterByMode } from './warmup-core.mjs';

const DEFAULT_BASE = 'https://app.example.com';
const args = parseArgs(process.argv.slice(2));
const BASE_URL = (args['base-url'] ?? DEFAULT_BASE).replace(/\/$/, '');
const MODE = args.mode ?? 'all';
const TIMEOUT_MS = Number(args['timeout'] ?? 15000);
const RETRY = Number(args.retry ?? 2);

function parseArgs(argv) {
  const out = {};
  for (const a of argv) {
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq === -1) out[a.slice(2)] = true;
      else out[a.slice(2, eq)] = a.slice(eq + 1);
    }
  }
  return out;
}

const HEADERS = {
  'user-agent': 'chainlake-warmup/1.0 (+https://github.com/chainlake/chainlake-console)',
  accept: '*/*'
};

function log(level, ...args) {
  const tag = { info: '·', ok: '✓', warn: '!', err: '✗' }[level] ?? '·';
  console.log(`${tag} ${args.join(' ')}`);
}

async function fetchText(url, timeoutMs = 30000) {
  // Bounded: discovery runs before any retry loop, and an unbounded hang
  // here used to fail the whole job opaquely after 20 minutes. Split-brain
  // DNS (grey A + orange AAAA) makes this very real: Happy Eyeballs may
  // race a dead path while the good one would have answered.
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: HEADERS, signal: ctrl.signal });
    if (!r.ok) throw new Error(`fetch ${url} -> ${r.status}`);
    return r.text();
  } catch (err) {
    const reason =
      err?.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : (err.message ?? String(err));
    throw new Error(`fetch ${url} failed: ${reason}`);
  } finally {
    clearTimeout(t);
  }
}

async function timed(url, init = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const start = Date.now();
  try {
    const res = await fetch(url, { ...init, headers: { ...HEADERS, ...init.headers }, signal: ctrl.signal });
    const ttfb = Date.now() - start;
    // Drain body so the connection can be reused / not stall.
    if (res.body) {
      try { await res.arrayBuffer(); } catch { /* ignore */ }
    }
    const total = Date.now() - start;
    return { ok: res.ok, status: res.status, ttfb, total, url };
  } catch (err) {
    return { ok: false, status: 0, ttfb: 0, total: Date.now() - start, url, error: err.message ?? String(err) };
  } finally {
    clearTimeout(t);
  }
}

async function collectChunkUrls() {
  return discoverChunks({ baseUrl: BASE_URL, fetchText, log });
}

async function warmChunks(urls) {
  const summary = { ok: 0, miss: 0, failed: 0, totalMs: 0, byUrl: [] };
  for (const u of urls) {
    const abs = u.startsWith('http') ? u : `${BASE_URL}/${u}`;
    let last = null;
    for (let attempt = 0; attempt <= RETRY; attempt++) {
      last = await timed(abs);
      if (last.ok) break;
      if (attempt < RETRY) await sleep(500 * (attempt + 1));
    }
    summary.totalMs += last.total;
    if (last.ok && last.status === 200) {
      summary.ok += 1;
      log('ok', `200 ${last.ttfb}ms/${last.total}ms  ${u}`);
    } else {
      summary.failed += 1;
      log('err', `${last.status || 'ERR'} ${last.total}ms  ${u}${last.error ? ' (' + last.error + ')' : ''}`);
    }
    summary.byUrl.push({ url: u, status: last.status, ttfb: last.ttfb, total: last.total, ok: last.ok });
  }
  return summary;
}

async function main() {
  const t0 = Date.now();
  log('info', `warmup mode=${MODE} base=${BASE_URL}`);
  const all = await collectChunkUrls();
  log('ok', `discovered ${all.length} chunk URLs`);
  const targets = filterByMode(all, MODE);
  log('ok', `warming ${targets.length} chunks (mode=${MODE})`);
  if (targets.length === 0) {
    log('warn', 'no chunks to warm — check the script can reach the deployed site');
    process.exit(1);
  }
  const s = await warmChunks(targets);
  const total = Date.now() - t0;
  console.log('');
  console.log('──────── summary ────────');
  console.log(`mode:        ${MODE}`);
  console.log(`base:        ${BASE_URL}`);
  console.log(`chunks:      ${targets.length}`);
  console.log(`ok (200):    ${s.ok}`);
  console.log(`failed:      ${s.failed}`);
  console.log(`total wall:  ${total}ms`);
  console.log(`avg ttfb:    ${Math.round(s.byUrl.reduce((a, b) => a + b.ttfb, 0) / Math.max(1, s.byUrl.length))}ms`);
  console.log(`avg total:   ${Math.round(s.byUrl.reduce((a, b) => a + b.total, 0) / Math.max(1, s.byUrl.length))}ms`);
  console.log('─────────────────────────');
  process.exit(s.failed === 0 ? 0 : 2);
}

main().catch((e) => {
  log('err', e.message);
  process.exit(1);
});
