# UI 现状勘察（只读，2026-10-26）

> 范围：`src/` 静态勘察 + 子代理并行扫描。未改动任何产品代码。截图相关项因无浏览器登录态未执行，见 §8。

## 1. 样式体系

| 项 | 事实（文件依据） |
|---|---|
| CSS 入口 | `src/spa/main.tsx` → `src/spa/styles.css`：`@import 'tailwindcss'` + `tw-animate-css` + `react-grid-layout/css` + `react-resizable/css` + `fonts.css` + `../styles/theme.css` |
| 主题 | 唯一主题 `src/styles/themes/chainlake.css`（`[data-theme='chainlake']` + `.dark` + `@theme inline` Tailwind 桥接）；`src/styles/theme.css` 只做转发 + `--header-height/--top-bar-height/--panel-header-height/--animate-indeterminate-slide` |
| Tailwind | v4 CSS-first，无 `tailwind.config.*`（`components.json: tailwind.config=""`）；`postcss.config.js` 仅 `@tailwindcss/postcss`；`@custom-variant dark (&:is(.dark *))`（class 暗色，非 media） |
| 暗色机制 | `next-themes`（`static-console-app.tsx: <ThemeProvider attribute='class'>`）+ `ActiveThemeProvider`（`data-theme` + `active_theme` cookie）+ `CrossAppThemeSync`（`chainlake-theme` cookie 双向同步，1s 轮询）；预渲染脚本在 `index.html`（localStorage/媒体查询预加 `.dark`）；`DEFAULT_THEME='chainlake'`（`components/themes/theme.config.ts`） |
| 字体 | `index.html` 从 Google Fonts 加载 **Inter 400/500/600/700**；`--font-sans` 首选 Inter（`chainlake.css:98-101,235-238`）。**注意**：`src/spa/fonts.css` 注释称"Geist/JetBrains Mono 已移除，全用系统栈"——与 `chainlake.css` 和 `index.html` 矛盾，属过期注释。`--font-mono` 为系统等宽栈（`ui-monospace…`），**代码中无 JetBrains Mono 实际加载**（任务前提称 JetBrains Mono 为代码字体，与现状不符，待确认） |
| 图标 | 唯一注册表 `src/components/icons.tsx`（`@tabler/icons-react`，约 100 图标，AGENTS 要求业务组件只从此导入）。违规：`ai-agent/aui/*`、`assistant-ui/elements/*`、`ai-agent-view.tsx` 直接 `import {…} from 'lucide-react'` |
| 动效库 | `tw-animate-css@1.4`、`tailwindcss-animate@1.0.7`、`motion@11.18.2` |

## 2. Token 清单与使用频率

全部定义于 `chainlake.css`。频率 = 含该类的 `.tsx/.ts` 文件数（`rg -l`，`src/` 下，2026-10-26 实测）：

| Token | 值（light） | 语义 | 频率 |
|---|---|---|---|
| `--background` / `bg-background` | `oklch(0.988 0 0)` ≈ #FBFBFB | 页面底 | 高（基座） |
| `--card` / `bg-card` | `oklch(1 0 0)` 纯白 | 卡片/弹窗面 | 56 文件 |
| `--primary` / `bg-primary`,`text-primary` | `oklch(0.68 0.158 / hue 243)` | 品牌蓝（ring/链接/图表高亮；**注意**默认 `Button` 并未用它，见 §3） | 33 / 34 文件 |
| `--primary-subtle` | light `0.78 0.12` / dark `0.56 0.148` | 主按钮填充（light）/ 暗色主按钮基座 | 低（`button.tsx` 内） |
| `--secondary` / `bg-secondary` | light `0.965` 浅灰 / dark `0.2662` 深灰 | 次按钮/徽标填充 | 4 文件（低频） |
| `--muted` / `bg-muted`，`text-muted-foreground` | `0.965`；前景 `0.54`（light）/`0.756`（dark） | 弱化背景 + 辅助文字 | 86 / **181 文件**（最高频文本 token） |
| `--accent` / `hover:bg-accent` | `0.965` | hover/选中背景 | 36 文件 |
| `--destructive` / `bg-destructive`,`text-destructive` | light `0.55 0.22 27` / dark `0.6368 0.2078 25.33` | 危险操作/错误 | 38 / 63 文件 |
| `--border` / `border-border` | `0.93 0.006 95`（light）/ 前景 7.5% alpha（dark） | 分隔/描边 | 76 文件 |
| `--input` | `0.7621`（light）/ 前景 13.5% alpha（dark） | 输入框描边（暗色 `outline` 按钮复用） | 中 |
| `--ring` / `--ring-soft` / `--focus-shadow` | primary / 20% alpha / `0 0 6px 1px` | 焦点光环；`button.tsx:9` 全局 `focus-visible` 约束 | 高（基座） |
| `--chart-1..5` | 橙/紫/黄系（light L 0.56–0.88；dark 整体提亮至 L 0.64–0.78） | 图表色板 | `chart.tsx` + echarts 适配层（注：echarts 内另有硬编码 hex，见 §6） |
| `--sidebar*` 系列 | `sidebar`=page 同值；`hover 0.9702`；`active 0.93+品牌 tint`；`active-border=primary` | 导航树 hover/active；active 为品牌 tint 底 + 深色字 + 左品牌边 | `bg-sidebar` 31 / `text-sidebar*` 20 文件 |
| `--rail-hover` | light `=sidebar-hover`；dark `0.21` | Primary Rail hover（与树 hover 同语） | 低（rail 内） |
| `--row-hover` | `=sidebar-hover`（dark 必须重定义，注释说明继承陷阱） | 表格行 hover | 低 |
| `--radius` | `0.5rem` → sm `-4px` / md `-2px` / lg `=var` / xl `+4px`；`button.tsx` 用 `rounded-md` | 圆角刻度 | `rounded-*` 188 文件 |
| `--shadow-2xs..2xl` | light 0.05–0.1 alpha；dark md 以上加码（0.25–0.6，注释说明黑阴影在暗底不可见） | 海拔 | `shadow-*` 77 文件 |
| `--spacing` | `0.25rem`；`--header-height: calc(spacing*12+1px)`；`--top-bar-height: 3rem` | 间距基数/顶栏高 | 基座 |
| z-index | **无 `--z-*` token** | `header z-30`、`sidebar fixed z-[25]`、`ContentSidebarToggle z-10` 均为内联 | — |
| 断点 | **无 `--breakpoint-*`** | `hooks/use-breakpoint.ts`：`DESKTOP_MIN_WIDTH=1280`、`TABLET_MIN_WIDTH=768`；Playwright 三视口 1280/768/390 与之对齐 | — |

字号：`text-xs` 126 文件 / `text-sm` 143 文件为主力；另有 **319 处** `text-[11px]/[13px]/[10px]` 任意值（最大的一致性缺口，见 §6）。`gap-2` 116 文件。

## 3. 组件清单

### 3.1 基础组件（`src/components/ui/` 约 50 文件，shadcn `base-nova` 风格，全部包 `@base-ui/react`——不是 Radix）

`accordion / alert-dialog / avatar / button / checkbox / collapsible / context-menu / dialog / dropdown-menu(menu) / menubar / navigation-menu / popover / preview-card(hover-card) / progress / radio-group / scroll-area / select / separator / sheet(dialog) / slider / switch / tabs / toggle(-group) / tooltip` 均 wraps 对应 Base UI primitive；`command` wraps `cmdk`；`drawer` wraps `vaul`；`sonner` wraps `sonner`；`chart` wraps `recharts`；`sidebar` 为自定义（`merge-props + use-render`）；`field/input*/textarea/label/table/modal/alert/badge/card/skeleton/spinner/kanban/pagination/resizable` 为手写/cva。

**Button 真相（`ui/button.tsx`，与"primary=品牌蓝"直觉相反）：**
- `default` = **黑白单色主按钮**（`bg-zinc-950 text-white … dark:bg-white dark:text-zinc-950`），注释明确"Deliberately NOT derived from --primary"；裸 `<Button/>` 全走此样式。
- `destructive` = `bg-destructive` 实心红（深色 `destructive/60`）；`outline`（`bg-background` + 暗色 `bg-input/30`）；`secondary`；`ghost`（`hover:bg-sidebar-hover`）；`link`（`text-primary` 唯一用品牌色的变体）。
- 尺寸：`default` 与 `sm` **完全相同**（`h-7 px-2.5`，28px；注释记载 2026-08-25 由 h-8 改小）；`lg h-10`；`icon size-9`。`isLoading` 有零布局偏移实现（grid 叠加 + `Spinner` + `aria-busy`）。

### 3.2 业务组件

| 域 | 位置 | 技术 |
|---|---|---|
| 聊天 | `features/ai-agent/components/ai-agent-view.tsx, agent-panel*.tsx, ai-markdown.tsx, sql-block.tsx, mention/*, workspace/*`；`features/ai-agent/aui/*` | `@assistant-ui/react`（`AssistantRuntimeProvider/useAui/useAuiState`）+ `@assistant-ui/ai-sdk` 双 runtime |
| Trace | `inline-trace*.tsx`（`useAuiState` + 自定义 `CollapsibleRoot`）、`ai-agent-trace-panel.tsx`（Base UI `Collapsible` + `CodeBlock`） | assistant-ui + Base UI |
| Canvas/图表 | `echart-view.tsx, chart-editor.tsx, gw-chart-card.tsx, dashboard-patch-card.tsx`；`dashboard/v2-card.tsx, dashboard-v2-renderer/editor.tsx` | `echarts + echarts-for-react`；网格 `react-grid-layout`；数据 `@tanstack/react-query` |
| SQL 编辑器 | `features/sql-editor/components/sql-editor.tsx`（**手写 `<textarea>` + 自研补全，非 Monaco/CodeMirror**）+ 方言目录 `dialects/`（pg/mysql/ch/snowflake/bigquery/mssql/oracle/sqlite） | 自定义 |
| Dashboard | `features/dashboards/components/dashboard-detail.tsx`（`ResponsiveReactGridLayout`）+ `dashboard-tree-sidebar.tsx`（dnd）+ `variable-manager` + `*-skeleton` | react-grid-layout + dnd-kit |
| Rail/侧栏 | `layout/primary-rail.tsx`（Tier1）+ `layout/app-sidebar.tsx`（Tier2，按 `getSidebarMode()` 切 chat/sql/dashboards/models/org/home）+ `sidebar-panel.tsx` + `push-panel-shell.tsx`（纯自定义可拖拽 `<aside>`）+ `content-sidebar-toggle.tsx` + `mobile-bottom-nav.tsx` | 自定义 + Base UI Tooltip |
| 设置/组织/知识/血缘 | `features/{settings,organizations,projects,knowledge,models,lineage,…}` | 血缘图 `xyflow/react + dagre`；表单 `TanStack Form + Zod`（`docs/forms.md`）；表格 `@tanstack/react-table` |

### 3.3 删除确认（AGENTS 已固化，执行基本一致）

共享 `confirm-delete-dialog.tsx`（Base UI `AlertDialog` + `Button variant='destructive'` 实心红 + 可选 `requireText`）。L1（无 requireText）：thread 删除、dashboard 删除等 13 个调用点；L2（含资源名，project 删除 `requireText={name}`）：`projects/pages/project-settings-page.tsx:178`、`settings/sections/projects-card.tsx:385`；L3（org 名 / `DELETE`）：`organization-danger-zone-card.tsx`、`account-deletion-card.tsx`。
偏离：`connected-accounts-card`（断开）、`team-members-table`（移除成员）、`sessions-card`（撤销）、`passkey/mfa-totp` 等**自组 `AlertDialog`**（约 8 文件），未走共享组件（属 L1 本可用共享组件的场景）。

## 4. 页面与布局骨架

路由（`spa/static-console-shell.tsx` `RoutesInner`，`react-router-dom`，全 `lazyRoute`）：
`/organizations[/new]` · `/projects/new` · `/p/:projectId/{overview,agent,sql-editor,dashboards[/:id],knowledge[/:fileId],models[/new,/:id],settings,charts/:chartId}` · `/organizations/:orgId/{projects,team/*,usage/*,logs,billing,general,security,sso,ai-settings,audit*,documents}` · `/account/{me,tokens,security,connected-accounts,audit}`（240px 内侧栏）· `/notifications`。

外壳：`Header`（`--top-bar-height:3rem` + `z-30`）+ `PrimaryRail`（Tier1 图标轨）+ `AppSidebar`（Tier2）+ `AgentPanelInset` + `MobileBottomNav`（phone 才挂载）。已确认约定：
- AI 抽屉：`agent-panel.tsx: MIN_WIDTH=400`，`useAgentPanel({defaultWidth:400})`，`chainlake.agent-rail-width` 持久化；`<1280px`（`max-width:1279px` 媒体查询）overlay `z-50`，`≥1280px` push 挤压（`push-panel-shell.tsx` 注释确认 400px / metadata 316px 在 360px 手机上溢出，故 `max-w-[100vw]`）。
- **任务前提中的 `chainlake-nav-mockup.html` 在仓库中不存在**（`glob **/*mockup*` + `find -iname '*mockup*'` 均为空）。Rail/抽屉规范只能以 `primary-rail.tsx` / `agent-panel.tsx` / `push-panel-shell.tsx` 代码为准。

## 5. 状态/反馈/文案现状抽样

- 加载：`skeleton.tsx`、`form-card-skeleton.tsx`、`dashboard-grid-skeleton.tsx`、`data-table-skeleton.tsx` 存在（18 文件引用 `Skeleton`）；按钮级 `isLoading + Spinner + aria-busy`（`button.tsx`，仅 3 文件直接用 `Spinner`）。
- 提示：`sonner`（53 文件）+ `toast`（60 文件）；`Tooltip`（Base UI）广泛用于 rail/树。
- 空态/错误：`error-boundary.tsx` 存在；各列表页自写 empty（未统一模板，待审计细化）。
- i18n：`src/locales/en.json + zh.json`，`i18n-guard.test.ts` 强制（禁 CJK/禁裸英文/禁 ICU）——文案规范已有测试护栏。

## 6. 反模式初步统计（`src/` 实测）

| 模式 | 数量 | 主要分布 |
|---|---|---|
| hex 字面量 `#[0-9a-fA-F]` | 90 token / 18 文件 | `echarts-adapter.ts:14行`（`ECHARTS_COLORS #5470c6…`）、`resource-node.tsx:10行`（类型色）、`to-echarts-option.ts:7行`（`PALETTE #3a8ef5…`）、`explorer-metadata-utils.ts:5行`（`bg-[#b5cea8]` 等 SQL 类型色）、`ai-connections-page.tsx` + `provider-logo.tsx:各5行`（同一品牌色表两份拷贝 `#D97757…`）、`github-stars-button:2行` |
| `oklch(` | 136 处 | 104 处在 `chainlake.css`（token 定义，合法）；其余零散：`spa/styles.css:12`（shimmer 阴影）、`org-avatar.tsx`（运行时 `hue` 插值 + inline style）、`header-org-switcher.tsx:191`（`border-[oklch…]` 任意值） |
| `rgb()/hsl()` | 16 处 | `echarts-adapter.ts:5`（`rgba()` 构造）、`workspace-panel.tsx:2`（`rgba(0,0,0,0)`）、`sidebar.tsx:1`、`thread.aui.tsx:1`（`rgba` 阴影） |
| 内联 `style=` | 65 处 | `sql-editor.tsx:6`、`model-form.tsx:4`（`SQL_FONT_FAMILY`）、`app-sidebar.tsx:4`（top/拖拽宽）、`ai-agent-view.tsx:3`（面板宽）等——多为**动态宽/ font 家族**，是否豁免需规则明确 |
| Tailwind 任意值 `*-[]` | **543 处** | `explorer-table-metadata-panel:29`、`workspace-panel:25`、`data-sources-dialog:24`、`sql-editor-sidebar:22`；其中 `text-[10/11/13px]` **319 处**（非 token 字号重灾区） |
| `window.confirm` | 0 真实调用（仅注释提及） | 合规 |
| 自组 `AlertDialog`（未走共享删除框） | 约 8 文件 | `connected-accounts-card`、`team-members-table`、`sessions-card`、`passkey/mfa-totp-card`、`variable-manager`、`dedup-dialog`、`data-sources-dialog` |

## 7. 工程现状（检测/截图/Storybook）

- Lint：`oxlint`（`.oxlintrc.json`，无颜色/样式/Tailwind 规则）+ `oxfmt`；**无 ESLint/Stylelint**，无 `lint:css` 脚本。
- Playwright：`playwright.config.ts` 三项目 `chromium-1280/768/390`（与断点对齐），`webServer: npm run dev`，`screenshot: only-on-failure`；`e2e/` 19 spec，多为 `page.screenshot()` 手工截图（`e2e/screenshots/*.png` 已入库），**无 `toHaveScreenshot` 视觉回归断言**；登录经 `e2e/helpers/zitadel-auth.ts` OIDC stub（无测试账号时降级）。
- Storybook：**不存在**（无 `.storybook/`、无依赖）。

## 8. 环境限制与人工复核项

- 本任务在只读勘察环境执行：**未运行浏览器**，未做亮/暗、窄屏、hover/focus 实际渲染验证。所有"视觉表现"类结论以代码注释/类名为据。
- 需人工在界面复核：暗色真实对比度、抽屉拖拽/1280 降级、空/错/无权限各状态、焦点光环可见性、窄屏 390 溢出。
