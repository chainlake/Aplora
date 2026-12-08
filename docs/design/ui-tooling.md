# UI 工具：检测方案与 Storybook 评估（2026-10-26 确认）

## 1. 硬编码样式检测：`lint:tokens` 棘轮（warning 级）

- 脚本：`scripts/design-token-guard.mjs`（`rg` 正则扫描 `src/`，豁免见 `DESIGN.md` 附录 A）。
- 运行：`npm run lint:tokens`（恒 exit 0，只告警）；`--strict` 仅供将来 CI 门禁讨论用，本任务不引入门禁。
- 基线：`docs/design/token-baseline.json`。规则：**只许减不许增**——任一指标高于基线即 WARN，
  减少后由人工确认并 `--update-baseline` 重建基线。

| 指标 | 含义 | 基线 (2026-10-26) |
|---|---|---|
| M1 `hex_ts` | 非豁免 `.ts/.tsx` 中的 hex 色值数 | 8 |
| M2 `small_text` | `text-[10/11/12/13px]` 出现数 | 330 |
| M3 `color_fn_ts` | 非豁免 `.ts/.tsx` 中的 `oklch(/rgb(/hsl(` 数 | 0 |
| I1（信息） | 含 `style=` 的 `.tsx` 文件数 | 40 |
| I2（信息） | `window.confirm` 文件数（注释除外应为 0） | 1（含注释，实际 0 调用） |

现状数字与明细：M1 的 8 处 = `explorer-metadata-utils.ts` SQL 类型色 5 + `github-stars-button.tsx` 装饰色 2 + 1（见审计 UI-007）；
M2 Top 10 见脚本输出（`explorer-table-metadata-panel` 22 居首）。

为什么不用 Stylelint/ESLint 插件：
Tailwind v4 为 CSS-first（无配置文件），`*-[]` 任意值是合法语法，Stylelint 规则对此价值低；
`oxlint` 无样式规则；自研 `rg` 脚本零依赖、可解释、与附录 A 豁免同源。结论：维持此方案（D3 已确认）。

## 2. Storybook 评估：聚焦式采用（D4 修订，2026-11-18）

- 原结论（为约 50 个 Base UI 薄封装逐个写 stories，维护成本 > 收益）仍然成立，
  因此**不为 `ui/*` 薄封装逐个建 stories**。改为聚焦式 Storybook：只覆盖跨页复用的
  生产级模式与组件（`src/**/*.stories.tsx`，6 个 story 文件，25 个 stories），全部使用真实生产组件 +
  真实 token + 真实 en/zh 文案（stories 全部走 `t()` 真实 key，i18n-guard 通过）：
  Dropdown/嵌套 Submenu（含 Theme/Language radio 模式，即 account 弹窗的同款交互契约）、
  Dialog（含 ConfirmDeleteDialog L1/L2/L3 三档）、Button 全变体、Tabs、Badge/PlanBadge、
  DataTable（filled/empty/loading skeleton/error/compact）。
- 运行时强依赖组件（Account 弹窗需 auth+org+router、AI Composer 需 assistant-ui runtime、
  echarts 图表卡）不在 Storybook 内 mock：由 Playwright（新增 `e2e/account-popup.spec.ts`
  + `shell-smoke` 三视口截图）与 Tavero 扫描覆盖，理由记于
  `docs/ui-ux-audit/final-verification-report.md`。
- 已验证：`npm run storybook`（6006）开发、`npm run build-storybook` 构建通过、
  抽样 stories 在 light/dark 下真实渲染截图（`scripts/tavero-harness/verify-stories.mjs`，
  零 pageerror）。
- 死亡组件不建 stories：勘察发现 `OrgSwitcher`/`NavMain` 已无任何生产引用
  （headerless shell 后被 rail 弹窗取代），未为其建 story。
