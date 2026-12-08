/**
 * Shared warmup logic for the Chainlake Console SPA edge cache.
 *
 * This file is the single source of truth for "given a deployed Vite bundle,
 * find every JS/CSS chunk and decide which ones to warm". The two entry
 * points that consume it are:
 *
 *   - `scripts/warmup-edge.mjs`       — Node CI runner (GitHub Actions)
 *   - `cloudflare-worker/warmup-worker.js` — Cloudflare Worker (HTTP/cron)
 *
 * Historically each of those files kept its own copy of this logic, which
 * meant the `__vite__mapDeps` regex and the `ESSENTIAL` chunk whitelist
 * drifted. The first real-world consequence was a 2026-08 message-list /
 * markdown chunk split: the whitelist was not updated, so the default
 * `agent` mode silently stopped covering the new chunks. Anything that
 * touches chunk discovery or mode filtering should live here so it is
 * impossible to update one side without the other.
 *
 * Network I/O is intentionally NOT in this module: the Node runner and the
 * Worker use different `fetch` options (e.g. `cf: { cacheTtl, cacheEverything }`
 * is a Worker-only option). The caller passes a `fetchText(url)` callback
 * that performs the network call the way its runtime expects; the rest of
 * the discovery / filtering pipeline is shared.
 */

const ENTRY_SCRIPT_RE = /<script[^>]+type=["']module["'][^>]+src=["']([^"']+)["']/g;
const SHELL_REF_RE = /import\(["'](\.\/static-console-shell-[\w-]+\.js)["']\)/;
const MAP_DEPS_RE = /m\.f\s*\|\|\s*\(m\.f\s*=\s*\[([^\]]+)\]\)/g;
const ASSET_STR_RE = /["'](assets\/[\w./-]+\.(?:js|css))["']/g;

/**
 * Regex whitelist for the `agent` / `essential` curated mode. Updated here
 * once when a new AI Agent chunk shows up; no need to touch either entry
 * point. `all` mode bypasses this list entirely.
 */
const ESSENTIAL = [
  /^assets\/ai-agent-page-[\w-]+\.js$/,
  /^assets\/ai-agent-view-[\w-]+\.js$/,
  /^assets\/ai-agent-canvas-panel-[\w-]+\.js$/,
  /^assets\/ai-agent-message-list-[\w-]+\.js$/,
  /^assets\/ai-markdown-[\w-]+\.js$/,
  /^assets\/gw-chart-card-[\w-]+\.js$/,
  /^assets\/dynamic-[\w-]+\.js$/,
  /^assets\/index-[\w-]+\.js$/,
  /^assets\/index-[\w-]+\.css$/,
  /^assets\/static-console-shell-[\w-]+\.js$/
];

/** Extract `__vite__mapDeps` m.f=[...] arrays from a bundle. */
export function extractMapDeps(source) {
  const out = new Set();
  let m;
  while ((m = MAP_DEPS_RE.exec(source)) !== null) {
    for (const raw of m[1].split(',')) {
      const url = raw.trim().replace(/^["']|["']$/g, '');
      if (url) out.add(url);
    }
  }
  return out;
}

/** Extract bare `assets/...` string literals — a useful fallback when
 *  `__vite__mapDeps` has been tree-shaken out of the entry. */
export function extractAssetStrings(source) {
  const out = new Set();
  let m;
  while ((m = ASSET_STR_RE.exec(source)) !== null) {
    if (m[1]) out.add(m[1]);
  }
  return out;
}

/** Decide which chunk URLs to actually warm based on the requested mode.
 *  - `all`       warm everything that was discovered
 *  - `agent` /
 *    `essential` warm only the AI Agent chain (matches the ESSENTIAL list)
 */
export function filterByMode(urls, mode) {
  if (mode === 'agent' || mode === 'essential') {
    return urls.filter((u) => ESSENTIAL.some((re) => re.test(u)));
  }
  return urls;
}

/** Pull the entry-level module script `src` attributes out of the SPA's
 *  index.html. Returns paths (relative to the base) or absolute URLs. */
export function findEntryScripts(html) {
  return [...html.matchAll(ENTRY_SCRIPT_RE)].map((m) => m[1]);
}

/** Locate the shell chunk import inside an entry script. Vite keeps it as
 *  `import("./static-console-shell-XXXXXXXX.js")` (relative because the
 *  entry itself lives under `/assets/`). Returns the path with the
 *  leading `./` stripped, or `null` if not present. */
export function findShellReference(text) {
  const m = text.match(SHELL_REF_RE);
  return m ? m[1].replace(/^\.\//, '') : null;
}

/**
 * Walk the deployed bundle and return the list of chunk URLs reachable
 * from the shell's `__vite__mapDeps` graph.
 *
 * @param {object} opts
 * @param {string} opts.baseUrl     e.g. `https://app.example.com`
 * @param {string} [opts.log]       optional `(level, msg) => void` for progress
 * @param {(url: string) => Promise<string>} opts.fetchText
 *        network shim — caller decides headers / cf options / abort behavior.
 *        Return the body as text or throw.
 * @returns {Promise<string[]>} discovered chunk URLs (no scheme/host prefix)
 */
export async function discoverChunks({ baseUrl, fetchText, log = () => {} }) {
  const say = (level, msg) => log(level, msg);
  say('info', `fetching ${baseUrl}/ ...`);

  const html = await fetchText(`${baseUrl}/`);
  const entryScripts = findEntryScripts(html);
  if (entryScripts.length === 0) {
    say('warn', 'no module script tag found in HTML; warmup will be incomplete');
    return [];
  }
  say('ok', `entry scripts: ${entryScripts.length}`);
  for (const s of entryScripts) say('info', `  ${s}`);

  const chunks = new Set();
  for (const s of entryScripts) {
    const abs = s.startsWith('http') ? s : `${baseUrl}${s}`;
    const text = await fetchText(abs);
    for (const u of extractMapDeps(text)) chunks.add(u);
    for (const u of extractAssetStrings(text)) chunks.add(u);

    const shellFilename = findShellReference(text);
    if (shellFilename) {
      const shellAbs = `${baseUrl}/assets/${shellFilename}`;
      say('info', `shell chunk: assets/${shellFilename}`);
      const shellText = await fetchText(shellAbs);
      for (const u of extractMapDeps(shellText)) chunks.add(u);
      for (const u of extractAssetStrings(shellText)) chunks.add(u);
    }
  }
  return [...chunks];
}
