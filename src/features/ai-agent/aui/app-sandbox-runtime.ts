/**
 * Runtime injected into every sandboxed App document (see `AppSandbox`).
 *
 * Gives model-written charts a live hover readout, the same role Recharts'
 * built-in Tooltip plays in Astonish's sandbox: any element carrying a
 * `data-tip` attribute (bar, slice, point, line segment, table cell) shows
 * its text in a floating tooltip that follows the pointer.
 *
 * The script is plain DOM code with no network or parent access, so it runs
 * safely inside the opaque-origin iframe.
 */
const TOOLTIP_SCRIPT = `<script data-app-runtime>
(function () {
  var tip = document.createElement('div');
  tip.setAttribute('data-app-tooltip', '');
  tip.style.cssText = 'position:fixed;z-index:2147483647;display:none;pointer-events:none;max-width:260px;padding:6px 8px;border-radius:6px;background:rgba(17,24,39,.92);color:#fff;font:12px/1.4 system-ui,-apple-system,sans-serif;white-space:pre-line;box-shadow:0 4px 12px rgba(0,0,0,.2)';
  (document.body || document.documentElement).appendChild(tip);
  function tipOf(el) {
    while (el && el.nodeType === 1) {
      if (el.hasAttribute('data-tip')) return el;
      el = el.parentElement;
    }
    return null;
  }
  function place(x, y) {
    var pad = 12;
    var w = tip.offsetWidth, h = tip.offsetHeight;
    var left = Math.min(x + pad, window.innerWidth - w - 4);
    var top = y + pad;
    if (top + h > window.innerHeight - 4) top = y - h - pad;
    tip.style.left = Math.max(4, left) + 'px';
    tip.style.top = Math.max(4, top) + 'px';
  }
  document.addEventListener('mousemove', function (event) {
    var el = tipOf(event.target);
    if (!el) { tip.style.display = 'none'; return; }
    tip.textContent = el.getAttribute('data-tip');
    tip.style.display = 'block';
    place(event.clientX, event.clientY);
  }, true);
  document.addEventListener('mouseleave', function () { tip.style.display = 'none'; });
})();
</script>`;

/**
 * Returns the App HTML with the tooltip runtime inserted. The script goes
 * before `</body>` (or at the end when there is none) so the document's
 * doctype and quirks mode are left untouched.
 */
export function withAppSandboxRuntime(source: string): string {
  const closeBody = source.search(/<\/body\s*>/i);
  if (closeBody === -1) return source + TOOLTIP_SCRIPT;
  return source.slice(0, closeBody) + TOOLTIP_SCRIPT + source.slice(closeBody);
}
