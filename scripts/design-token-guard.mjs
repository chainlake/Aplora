#!/usr/bin/env node
/**
 * design-token-guard.mjs — 硬编码样式棘轮检测（warning 级，不阻断）。
 *
 * 用法：
 *   npm run lint:tokens                    # 与基线对比，只许减不许增
 *   node scripts/design-token-guard.mjs --update-baseline   # 重建基线（需人工确认）
 *
 * 原理：递归扫描 src/ 的 TS/TSX 源码，统计硬编码颜色、任意字号与颜色函数
 * 出现次数；豁免清单见 DESIGN.md 附录 A。
 * 退出码：恒为 0（warning 级）；--strict 下新增才非零（CI 门禁另议，本任务不引入）。
 *
 * 2026-11-11：不再依赖 ripgrep。旧实现通过 `rg` 子进程计数，机器上没有 rg 时
 * 每个调用都静默返回 0，守卫会“假通过”（UI 审计中实际有 11 处任意字号却报 0）。
 * 现在用纯 Node 扫描，缺任何外部工具都不影响结果。
 */
import { readFileSync, readdirSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');
const BASELINE_PATH = join(ROOT, 'docs/design/token-baseline.json');
const STRICT = process.argv.includes('--strict');
const UPDATE = process.argv.includes('--update-baseline');

/** @param {string} dir @param {string[]} exts @returns {string[]} */
function walk(dir, exts) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      out.push(...walk(p, exts));
    } else if (exts.some((e) => name.endsWith(e))) {
      out.push(p);
    }
  }
  return out;
}

const relPath = (abs) => relative(ROOT, abs).replaceAll('\\', '/');

/**
 * Count regex matches across matching files, skipping exempt suffixes.
 * Returns `{ total, perFile }` — same shape the old rg-based helper had.
 * @param {string} pattern
 * @param {string[]} exts
 * @param {string[]} excludeFiles
 */
function countPattern(pattern, exts, excludeFiles = []) {
  const re = new RegExp(pattern, 'g');
  let total = 0;
  /** @type {Record<string, number>} */
  const perFile = {};
  for (const file of walk(SRC, exts)) {
    const rel = relPath(file);
    if (excludeFiles.some((e) => rel.endsWith(e))) continue;
    const code = readFileSync(file, 'utf8');
    const matches = code.match(re);
    const n = matches ? matches.length : 0;
    if (n > 0) {
      total += n;
      perFile[rel] = n;
    }
  }
  return { total, perFile };
}

/** @param {string} pattern @param {string[]} exts */
function countFiles(pattern, exts) {
  const re = new RegExp(pattern);
  return walk(SRC, exts).filter((file) => re.test(readFileSync(file, 'utf8'))).length;
}

// 豁免（DESIGN.md 附录 A；路径以后缀匹配）
const EXEMPT_M1 = [
  // A2 echarts 适配层（zrender 只认 hex/rgb）
  'features/ai-agent/utils/echarts-adapter.ts',
  'features/ai-agent/dashboard/to-echarts-option.ts',
  'features/lineage/components/resource-node.tsx',
  'features/lineage/components/lineage-graph.tsx',
  // A1 第三方品牌色（收敛前豁免）
  'features/ai-agent/aui/provider-logo.tsx',
  'features/settings/sections/ai/ai-connections-page.tsx',
  // 注释内 hex（非渲染）：chainlake.css/spa/styles.css 注释、test 注释等
  'styles/themes/chainlake.css',
  'spa/styles.css',
  'spa/static-console-app.tsx',
  'lib/auth/auth-context.tsx',
  'components/data-sources/data-sources-dialog.tsx',
  'features/settings/sections/team-members-table.tsx',
  'components/ui/table.tsx',
  'components/assistant-ui/elements/thread.aui.tsx',
  // A1 第三方品牌色单源（UI-006）：与被替换的两处同等豁免
  'components/provider-brand-colors.ts',
  // A1 第三方品牌色：数据源画廊的厂商 logo（simple-icons 数据 + 手绘补齐项）
  'components/data-sources/vendor-logo-data.ts',
  // 结构断言测试：断言文本本身含模式字面量，不渲染
  'components/decorative-color-tokens.test.ts',
  'components/provider-brand-colors.test.ts',
  'components/layout/plan-badge-tokens.test.ts',
  'features/ai-agent/components/shadow-tokens.test.ts',
  'features/ai-agent/components/trace-provider.test.ts',
  'features/ai-agent/dashboard/chart-palette-tokens.test.ts',
  'features/sql-editor/utils/type-color-tokens.test.ts',
  'features/organizations/components/delete-dialog-usage.test.ts'
];
const EXEMPT_M3 = [
  'styles/themes/chainlake.css', // token 定义本身
  'spa/styles.css',              // shimmer 阴影 + 注释
  'features/ai-agent/utils/echarts-adapter.ts',
  'features/settings/sections/team-members-table.tsx',
  'features/ai-agent/dashboard/to-echarts-option.ts',
  'components/ui/table.tsx',
  'components/org-avatar.tsx',   // A3 运行时动态 hue
  'components/layout/header-org-switcher.tsx', // A3 动态 oklch 任意值
  'components/ui/sidebar.tsx',
  'components/assistant-ui/elements/thread.aui.tsx',
  'features/ai-agent/components/workspace/workspace-panel.tsx',
  // 结构断言测试：断言文本本身含模式字面量，不渲染
  'components/decorative-color-tokens.test.ts',
  'components/layout/plan-badge-tokens.test.ts',
  'features/ai-agent/components/shadow-tokens.test.ts',
  'features/ai-agent/components/trace-provider.test.ts',
  'features/ai-agent/dashboard/chart-palette-tokens.test.ts',
  'features/sql-editor/utils/type-color-tokens.test.ts',
  'features/organizations/components/delete-dialog-usage.test.ts',
  'components/provider-brand-colors.test.ts'
];

const HEX = '#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\\b';
// Any arbitrary text size, not just 10-13px: the guard's job is "no px type
// scales outside the token set", so 9px/15px/18px must be caught too.
const SMALL_TEXT = 'text-\\[\\d+px\\]';
const COLOR_FN = '(?:oklch|rgba?|hsla?)\\(';

const metrics = {
  M1_hex_ts: countPattern(HEX, ['.ts', '.tsx'], EXEMPT_M1),
  M2_small_text: countPattern(SMALL_TEXT, ['.tsx', '.ts'], []),
  M3_color_fn_ts: countPattern(COLOR_FN, ['.ts', '.tsx'], EXEMPT_M3)
};

const info = {
  I1_inline_style_files: countFiles('style=', ['.tsx']),
  I2_window_confirm_files: countFiles('window\\.confirm', ['.tsx', '.ts'])
};

const current = {
  M1_hex_ts: metrics.M1_hex_ts.total,
  M2_small_text: metrics.M2_small_text.total,
  M3_color_fn_ts: metrics.M3_color_fn_ts.total
};

if (UPDATE) {
  writeFileSync(
    BASELINE_PATH,
    JSON.stringify({ updated: new Date().toISOString().slice(0, 10), ...current }, null, 2) + '\n'
  );
  console.log(`baseline updated → ${BASELINE_PATH}`, current);
  process.exit(0);
}

let baseline = null;
if (existsSync(BASELINE_PATH)) baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));

console.log('--- design-token-guard (warning level, ratchet: only-decrease) ---');
let increased = false;
for (const [k, v] of Object.entries(current)) {
  const b = baseline?.[k];
  const flag =
    b === undefined
      ? '(no baseline)'
      : v > b
        ? '⚠ INCREASED'
        : v === b
          ? '(= baseline)'
          : '(decreased ✔)';
  if (b !== undefined && v > b) increased = true;
  console.log(`${k}: current=${v} baseline=${b ?? '?'} ${flag}`);
}
console.log(
  `info: inline-style files=${info.I1_inline_style_files}, window.confirm files=${info.I2_window_confirm_files} (informational)`
);
// Top offenders for M2（归并优先级）
const top = Object.entries(metrics.M2_small_text.perFile)
  .sort((a, b) => b[1] - a[1])
  .slice(0, 10);
if (top.length) {
  console.log('M2 top files:');
  for (const [f, n] of top) console.log(`  ${n}  ${f}`);
}
if (increased) {
  console.log(
    'WARN: new hardcoded-style occurrences vs baseline. Reduce or move files into DESIGN 附录 A exemptions (with reason + confirmation).'
  );
  if (STRICT) process.exit(1);
}
process.exit(0);
