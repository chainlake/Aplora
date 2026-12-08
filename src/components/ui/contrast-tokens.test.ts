import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

// Contrast ratchet for the semantic colour tokens (UI audit 2026-11-11).
// The brand blue at L 0.68 only reached ≈2.75:1 as link text, so the design
// system now carries a text/indicator-safe `--primary-strong` (L 0.52 light /
// 0.78 dark) and a fill-only `--destructive-solid`. These assertions fail if a
// future token edit drops any of them below WCAG AA.

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const css = readFileSync(join(root, 'styles/themes/chainlake.css'), 'utf-8');

function themeBlock(selector: string): string {
  const start = css.indexOf(selector);
  assert.ok(start >= 0, `missing theme block: ${selector}`);
  const open = css.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    if (css[i] === '}') {
      depth--;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error(`unterminated theme block: ${selector}`);
}

const light = themeBlock("[data-theme='chainlake'] {");
const dark = themeBlock("[data-theme='chainlake'].dark {");

function token(block: string, name: string): string {
  const match = block.match(new RegExp(`--${name}:\\s*([^;]+);`));
  assert.ok(match, `missing --${name}`);
  return match[1].trim();
}

function hue(block: string): number {
  return Number(token(block, 'brand-hue'));
}

type Rgb = [number, number, number];

/** OKLCH → linear sRGB (standard OKLab matrices). */
function oklchToLinear(L: number, C: number, hDeg: number): Rgb {
  const h = (hDeg * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ ** 3;
  const m = m_ ** 3;
  const s = s_ ** 3;
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  return [
    clamp(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    clamp(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    clamp(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)
  ];
}

function parseOklch(value: string, h: number): Rgb {
  const match = value.match(/oklch\(\s*([\d.]+)\s+([\d.]+)\s+([^)]+)\)/);
  assert.ok(match, `not an oklch colour: ${value}`);
  const hueValue = /[\d.]+/.test(match[3]) ? Number(match[3]) : h;
  return oklchToLinear(Number(match[1]), Number(match[2]), hueValue);
}

function luminance([r, g, b]: Rgb): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

const WHITE: Rgb = [1, 1, 1];

for (const [label, block] of [
  ['light', light],
  ['dark', dark]
] as const) {
  const h = hue(block);
  const bg = parseOklch(token(block, 'background'), h);
  const card = parseOklch(token(block, 'card'), h);

  it(`${label}: primary-strong text clears WCAG AA on page and card`, () => {
    const fg = parseOklch(token(block, 'primary-strong'), h);
    assert.ok(contrast(fg, bg) >= 4.5, `primary-strong on background = ${contrast(fg, bg)}`);
    assert.ok(contrast(fg, card) >= 4.5, `primary-strong on card = ${contrast(fg, card)}`);
  });

  it(`${label}: muted-foreground clears WCAG AA on page and card`, () => {
    const fg = parseOklch(token(block, 'muted-foreground'), h);
    assert.ok(contrast(fg, bg) >= 4.5, `muted-foreground on background = ${contrast(fg, bg)}`);
    assert.ok(contrast(fg, card) >= 4.5, `muted-foreground on card = ${contrast(fg, card)}`);
  });

  it(`${label}: destructive text clears WCAG AA on page and card`, () => {
    const fg = parseOklch(token(block, 'destructive'), h);
    assert.ok(contrast(fg, bg) >= 4.5, `destructive on background = ${contrast(fg, bg)}`);
    assert.ok(contrast(fg, card) >= 4.5, `destructive on card = ${contrast(fg, card)}`);
  });

  it(`${label}: white text on destructive-solid clears WCAG AA`, () => {
    const fill = parseOklch(token(block, 'destructive-solid'), h);
    assert.ok(
      contrast(WHITE, fill) >= 4.5,
      `white on destructive-solid = ${contrast(WHITE, fill)}`
    );
  });

  it(`${label}: focus ring reuses the contrast-safe brand blue`, () => {
    assert.strictEqual(token(block, 'ring'), 'var(--primary-strong)');
  });
}
