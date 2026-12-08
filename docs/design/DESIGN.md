# Chainlake Console DESIGN.md（初稿 · 待确认）

> 来源：全部规则可追溯到 `src/` 现有代码或已确认实现；找不到依据的标 **「建议，待确认」**。
> 配套勘察：`docs/design/00-ui-current-state.md`。本任务不改产品代码。

## 0. 如何使用

1. 任何 UI 改动前通读本文件。
2. 优先复用 `src/components/ui/` 现有组件与 `chainlake.css` token；新增自定义组件/新 token 需书面理由并经确认。
3. 提交前逐项过 §9 自检清单。

---

## 1. 设计原则（初稿措辞，待确认，见 §10-D1）

1. **默认隐藏技术细节**：业务用户先看到结论与操作，SQL/Trace/原始错误折叠备查。（依据：`inline-trace` 默认折叠、`sql-block` 可折叠、`tool-group.aui` 分组收起）
2. **一屏一个主操作**：每页只有一个视觉最重的 CTA（实心单色主按钮），其余降级为次/幽灵。（依据：`button.tsx` 全局单 `default` 黑白主按钮 + `PageContainer pageHeaderAction` 单操作位）
3. **操作必有反馈**：触发 → loading/骨架 → 成功 toast / 失败 error（含重试），无静默状态。（依据：`button isLoading+aria-busy`、`sonner` 53 文件、`*-skeleton` 4 套）
4. **危险操作按 blast radius 分级确认**：L1 单击 / L2 点名资源 / L3 typed 确认，一律走共享 `ConfirmDeleteDialog` 实心红按钮。（依据：AGENTS §Delete confirm + 13 个调用点）
5. **同一概念只用一个词**（术语见 §8），中英文案全量 i18n。（依据：`locales/en|zh.json` + `i18n-guard.test.ts`）
6. **浅色优先，暗色跟随**：暗色为正式支持（现有双主题全量 token），新 UI 必须同时验证暗色。（待确认 D5）

---

## 2. 视觉基础

### 2.1 颜色语义（`src/styles/themes/chainlake.css`）

| Token | 何时用 | 禁止 |
|---|---|---|
| `--primary`（品牌蓝） | 图表高亮点、品牌 tint 背景（`bg-primary/10`）、侧栏品牌族 | **禁止**用作正文/链接文字、图标、焦点环或小号白字填充（白字压在 `--primary` 上仅 ≈2.84:1，`--primary` 文字在页面上 ≈2.75:1） |
| `--primary-strong`（2026-11-11 审计新增） | 正文链接、品牌色图标、`focus ring`、2px 指示线/边框、`--sidebar-active-border` | 禁止用作大面积品牌底（仍是 `--primary` 的 tint 体系）；暗色 L 0.78 不可配白字 |
| `--primary-subtle` | 仅主按钮 fill（light 浅 tint / dark 深降，注释有对比度推导） | 禁止他用 |
| `--secondary / --muted / --accent` | 次按钮底 / 弱化底 / hover 底 | 禁止承载正文（对比度不足） |
| `--muted-foreground`（181 文件，最高频） | 辅助文字、meta、placeholder | 禁止用于 12px 以下关键信息（light L0.54 ≈5:1，卡线） |
| `--destructive` | 错误文案、invalid 焦点、危险操作的文字/描边 | 禁止用于警示性非破坏信息（用默认文案+图标）；禁止用作实心按钮底 |
| `--destructive-solid`（2026-11-11 审计新增） | 仅 `Button variant='destructive'` 的实心底（light/dark 同为 L≈0.55，白字 ≥5.4:1） | 禁止他用；暗色文字色已提亮到 L 0.68 单独承担 `text-destructive` |
| `--border / --input` | 分隔线/卡片描边/输入框描边 | 禁止用 `border-black` 等硬编码 |
| `--chart-1..5` | 图表序列（`chart.tsx` + echarts 适配；暗色已提亮，禁止直接复用 light 值到 dark canvas） | **现状违规**：echarts 内 `ECHARTS_COLORS`/`PALETTE` hex 与 token 双轨（待收敛，见审计） |
| `--sidebar(-hover/-active)` / `--rail-hover` / `--row-hover` | 导航 hover/active、Rail hover、表行 hover 同语（hover-as-hover，不是 hover-as-active）；light 三者同值，dark 允许 rail 介于基底与 tree hover 之间（`chainlake.css:222-224` 有意为之） | 禁止自创 hover 灰 |
| `--accent`（浮层行 hover） | 下拉/菜单/命令行的 hover 底：深色为前景 10% overlay，跨底面（card/popover/page）可见；浅色 0.965 solid | 禁止把 `--sidebar-hover` 用到浮层表面（dark popover L0.25 上 ΔL 仅 0.005，hover 不可见——2026-10-31 account 菜单实测） |
| 图标品牌色（如 `#D97757` Anthropic 等） | 仅第三方 logo（`provider-logo`/`ai-connections-page` 两份拷贝，**建议，待确认**：收敛为单一 `vendor-badge` 数据源） | 禁止扩散到其他装饰色 |

### 2.2 字体与字号

- 正文字体：Inter **变量字体**（`wght 100–900 + opsz`，`public/fonts/inter-var-latin.woff2` 自托管，`src/spa/fonts.css` `@font-face`；`--font-sans`，用户确认 2026-11-17 对标 opencode）。分数级字重（`text-xs`→440、`text-body`→450、导航行→450，显式 `font-medium/semibold/bold` utility 仍覆盖）；`text-xs`/`text-body` 附 `-0.04px` tracking；`body` 继承 `font-variation-settings: 'slnt' 0`（防合成斜体）；数字抖动点用 `tabular-nums`（已有：timing badge、meter breakdown、run-activity）。
- 等宽：IBM Plex Mono 自托管（400/500，`public/fonts/ibm-plex-mono-latin-*.woff2`，`--font-mono` 首位；用户确认 2026-11-17 对标 opencode），用于 SQL/代码块/哈希/Token。任务前提称 JetBrains Mono——**已决议改用 Plex Mono（D6 修订），Nerd 字形暂不需要（图标全 SVG）。**
- 字号层级：`text-body`（13px/20px，`--text-body`）为默认正文（Settings 正文/表格体/行内标题/表单标签、Trace/toolcall/thinking 行、一二级导航共用，行内标题与标签用 `font-normal`、与 12px 辅助文字以字重+颜色区分）；`text-sm`（14px）仅保留给 Agent 回复/用户输入/composer/可交互控件、表格头与告警标题；`text-xs`（12px，辅助/按钮/菜单）；**`text-dense`（11px/16px，`--text-dense`）用于徽章与极密集 meta**（表格内 meta、图例、时间戳、Trace 耗时）；**`cn()` 已注册 `text-dense`/`text-body` 为 font-size 组（`src/lib/utils.ts`，2026-11-12）：不注册时 stock tailwind-merge 会把它们误判为颜色组，`text-blue-700` 类合并进来会静默吃掉字号（Badge 实测变 16px），回归见 `src/components/cn-font-size-groups.test.ts`；**禁止任何 `text-[Npx]` 任意值**；12px 与 `xs` 同值，一律写 `text-xs`。
- 行内代码/SQL 用 `font-mono` + `bg-muted` 底（`sql-block` 现状）。
- 密度方言（D8 + 2026-11-12 修订）：菜单项/下拉选项/Tooltip/Command 文字一律 `text-xs`，图标 `size-3.5` 且禁 `mr-*`；**例外（2026-11-12 用户确认）：右上角 Account 弹窗（`user-account-menu.tsx`，header/sidebar/rail 三变体共用）菜单行用 `text-body`（13px），名称标题保持 14、邮箱/meta 保持 12**；数据表头 `text-sm + font-mono uppercase tracking-wide`（2026-11-03 确认：表头 14px 大写，通用表体 `text-xs` 12px，Settings 内容表体 `text-body` 13px）；徽章 `text-dense`（11px），AI Agent 线程内 toolcall chip 与正文行内引用仍 `text-xs`（12px）；Agent 回复正文 14px、Trace/toolcall/thinking 行 13px（`text-body`），辅助信息 12px、徽章/时间戳 11px；分组标签/面包屑 `text-xs`；`text-dense` 仅用于徽章与图表读数/时间戳类极密集 meta，不得用于分组标签。
- 内容与导航字号（D11 + 2026-11-12 更名）：默认正文 `text-body`（13px/20px 命名 token，原 `--text-nav`，非 `text-[13px]`）；Tier1 rail 标签、Tier2 树行/面板标题、settings 导航行（含移动端 chip）、header workspace 触发器名、Settings 正文/表格体、Agent Trace/toolcall/thinking 行共用；Agent 回复/用户输入/composer/标题与可交互行保持 `text-sm`（14px，D2 不变），分组标签/面包屑保持 `text-xs`。

### 2.3 间距 / 圆角 / 阴影 / 分隔线

- 间距基数 `--spacing:0.25rem`；常用 `gap-2 / p-4 / px-2.5`；顶栏 `--top-bar-height` 为 `0rem`（2026-11-18 起无 app header，见 D14；token 保留为 0 使浮层/overlay 的 `top:` 锚点与 `100dvh` 高度计算无需改动）；面板头 `--panel-header-height:2.5rem`。
- 圆角：容器（卡片/浮层）`rounded-lg`；菜单行 `rounded-sm`（比容器小一档嵌套）；空态/营销插画区 `rounded-2xl` 为唯一例外；**禁止** `rounded-[12px]` 等任意值（现状 `platform-overview-section` 等）。
- 阴影：`shadow-xs`（按钮/输入）/ `shadow-md`（浮层 + 浮动内容卡/AI 卡/polish，见 D16）/ `shadow-lg`（仅 dialog + sheet + dropdown-subcontent）；禁止 `xl` 及以上出现在浮层。内容卡/AI 卡改为**无边框 + raised 阴影**区分（对标 opencode；D16 起取代旧"白底 vs 灰底"规则，圆角仍为 `rounded-lg` 不新增 token）。
- 分隔线：`border-border` 1px；浮层内用 `bg-border/60` 发丝化；暗色为前景 7.5% alpha（禁止不透明描边色）。

### 2.4 图标

- 唯一入口 `@/components/icons.tsx`（Tabler），禁止在业务组件直引 `@tabler/icons-react`/`lucide-react`（现状 `aui/*` 直引 lucide 属违规）。
- 尺寸：按钮内图标 `size-3.5`（`button.tsx:9` 全局约束）；行内/菜单图标 `size-3.5`；区块头/空态 `size-5`；导航槽图标 Rail `size-5`。描边一律 1.5（`notification-card` 12px 状态图标 `2.5`、移动底栏 active `2`、线形图 `2` 为光学补偿记名例外）。**例外（有理由，2026-10-26 裁决）**：`src/components/assistant-ui/elements/*` 与 `src/features/ai-agent/aui/*` 允许直引 `lucide-react`——assistant-ui 官方示例与运行时元素（thread/tool/reasoning/attachment）按 lucide 命名与 24px 网格设计，fork 时保留原图标可避免语义漂移；例外范围以这两个目录为界（含 `thread-list.tsx`、`ai-agent-view.tsx` 的 aui 相关图标），其他业务组件仍必须走 `@/components/icons`。例外目录文件头需注明 `// Icon exception: assistant-ui fork, see DESIGN §2.4`。

### 2.5 亮/暗模式

- 双主题全量 token，切换 `next-themes` class 机制 + 跨应用 cookie 同步；方向：**暗色 hover/浮层是"提亮"而非"压暗"**（`--muted` 暗色为 6% 前景 overlay）。
- 新 UI 必须在亮 + 暗双检（Playwright 三视口已有 1280/768/390 项目，见 Phase C 范围）。

---

## 3. 布局规范

- **外壳**（D14，2026-11-18 起无 app header，MotherDuck 式）：PrimaryRail Tier1（顶行：左侧 collapse toggle + wordmark + search，无独立 logo 标，Collapse/Expand 两态同位；分组导航；Ask AI 行；底部单行 account：avatar + 名 + 右侧 plan pill，avatar 左对齐固定、collapse 仅名收缩）+ AppSidebar Tier2 + 主内容 + 右侧 AI 抽屉（`push-panel-shell.tsx`）。Account 弹窗向上打开，内含 profile + workspace 分区（当前/切换/全部/新建）+ Notifications 二级 flyout（快览不改变弹窗高度）+ Settings / Billing / Theme（System/Dark/Light）/ Language / Switch account / Sign out；无 command-menu/快捷键行（搜索入口为 rail 图标 + Ctrl+K + 手机抽屉）。手机端（<768px）无 rail，一律 bottom nav，More 抽屉承载 Search / Ask AI / profile / Sign out。
- **Ask AI 双入口**：rail 行 + 各页 PageContainer 工具栏按钮（同一右侧抽屉；agent 页自身不渲染，`AgentPanelTrigger` 的 workspace/agent 页 null 规则复用）。
- **AI 抽屉**：默认宽 **400px**（`MIN_WIDTH`，`chainlake.agent-rail-width` 持久化，可拖拽）。Databricks 式浮动卡：圆角，四周，header 下方顶对齐、右/下各留 8px（D16 起由 4px 改为 8px）；desktop side 模式正文**卡片层** `margin-right = panel 宽 + 8`（视口边距与两卡缝隙合一，缝隙露出页面底），app header 固定全宽永不挤压；`<1280px` overlay 无挤压（`useMediaQuery('(max-width:1279px)')`，需 400px + 正文故保留 1280）；手机 bottom sheet；metadata 侧栏 316px；手机 360px 下强制 `max-w-[100vw]`。**引用代码，不重复定义。**
- **AI 面板头**：高 36px（`h-9`）：全屏展开 → chat tab（标题点击改名、× 开始新对话）→ 新对话 → 历史 → 更多 → 关闭；无显示模式切换。**Composer 与全屏同构**：@ 提及 + 上下文菜单 + 输入框内模型选择器，底部 pinned；panel 不再顶部单独放模型选择器。
- **页面宽**：`PageContainer`（`pageTitle/pageDescription/pageHeaderAction`，禁止手组 `<Heading>`——`CLAUDE.md` 约定）；账号/设置类用 240px 内侧栏（`AccountSettingsLayout`；Org 侧栏由 224px 向 240px 收敛为 Phase 2 项，跨页切换不跳动）。
- **断点**：`≥1024 desktop`（push 布局：Rail 可展开 + Tier2/history/catalog 内联列）/ `768–1023 tablet`（Rail 仅图标 + 二级导航 overlay 浮框）/ `<768 phone`（`use-breakpoint.ts` + `MobileBottomNav` 仅 phone 挂载）。CSS 无 `--breakpoint-*`，以 hook + Tailwind `md:` 为准。右侧 AI 抽屉例外：需 400px + 正文，仍以 `≥1280` push / `<1280` overlay（`useMediaQuery('(max-width:1279px)')`）为准。
- **窄屏降级**：抽屉 overlay 化；表格横滚而非挤压（`data-table` 现状）；禁止 390 下出现横向页面滚动（除表格内部）。
- **卡片与缝隙**：内容卡 + AI 卡均为白卡（`bg-card`，**无边框 + `shadow-md`**，D16 起对标 opencode 替代旧细边框）；两卡之间的8px缝隙与右/下边距直接露出页面底 `--background`。手机 overlay 抽屉仍用 4px（edge 抽屉非浮动卡不在此列，见代码注释）。

---

## 4. 组件规范

| 组件 | 何时用 / 变体层级 | 必备状态 · 尺寸 · 禁止 |
|---|---|---|
| Button | 主操作唯一 `default`（黑白单色）；危险 `destructive` 实心红；次 `outline/secondary`；弱 `ghost`（hover 用 `accent` 跨底面，D12）；行内跳转 `link` | `default/hover/focus-visible/disabled/loading(isLoading+aria-busy)/error(aria-invalid)`；`default/sm h-7`、`lg h-10`、`icon size-9`；禁止自造第四层主按钮、禁止 `bg-primary` 当按钮底 |
| 表单 | `useAppForm + useFormFields`（TanStack Form + Zod，`docs/forms.md`）；Sheet/Dialog 内多步 | label/校验/error/禁用齐备；禁止裸 `<input>`（走 `ui/input*`）；高度：表单输入 `h-9`（`ui/input` 默认）；工具条与按钮同行时与按钮等高覆盖（仍走 `ui/*` 不丢行为，如 team 搜索 `h-7` 对 `h-7` 按钮、filter-bar `h-8`）；`SelectTrigger` 默认 `h-8`、`xs` 档 `h-7`；错误走 `aria-invalid + --focus-shadow-invalid` |
| 弹窗/抽屉 | Dialog（表单/确认）/ Sheet（右侧编辑 **与只读详情**：审计列表行点击进右侧详情抽屉，含 Changes + Details 分区、可复制 ID、prev/next 翻页；行本身 `role=button` + Enter/Space 键盘可达）/ Drawer（`vaul`，移动端）/ 删除一律 `ConfirmDeleteDialog`（L1/L2/L3 见 §1.4） | 禁止自组 `AlertDialog` 做删除确认（现状 8 文件违规）；禁止 `window.confirm`（现状 0，合规） |
| 表格 | `@tanstack/react-table`（`ui/table/data-table`）+ 分页组件；hover `bg → --row-hover` 瞬时（无过渡，`table.tsx` 注释） | loading 骨架（`data-table-skeleton`）、empty（含引导操作）、error（含重试）三态必填；表头 `text-sm mono 大写`（2026-11-03 确认，14px）、通用表体 `text-xs`（12px）、Settings 内容表体 `text-body`（13px，2026-11-12）；禁止无空态的裸表 |
| 徽标/标签 | `badge.tsx`（`text-dense` 11px）；第三方用 `vendor-badge` | 禁止 hex 背景徽标（现状 SQL 类型色 `bg-[#b5cea8]` 等违规） |
| 用量/账单 | `Progress`（h-2 单色条）+ 计量卡（13px 标题/12px 配额行/大数字）+ 计划对比卡（quota 列表 + 当前标记 + CTA）；超限执行路径返回 402，前端全局 `QuotaExceededDialog` 引导去 Billing 页（`gatewayFetch` 统一嗅探不碰各调用方错误处理） | 禁止在 CTA 里写死价格（无结算）；升级走 plan-request pending 状态机，网关 `org-billing.ts` 为唯一口径 |
| Tabs | Base UI `tabs`；二级面板 `secondary-panel-tabs` | 受控值 + 键盘导航（Base UI 自带） |
| Tooltip | Base UI；Rail/图标按钮必备 | 禁止用 tooltip 承载唯一关键信息（触屏不可见） |
| Toast/inline | `sonner` toast 用于**操作结果**反馈；表单字段错误用 inline（字段下红字），二选一不叠加 | toast 文案走 i18n，禁止裸英文/堆栈外露 |

---

## 5. 状态规范（每个数据驱动区域必填四态）

- **loading**：列表/卡片区用骨架屏（`skeleton/data-table-skeleton/dashboard-grid-skeleton/form-card-skeleton`）；按钮级用 `isLoading`（零布局偏移）；AI 流式用打字机 + `thinking-indicator`（见 §6）。
- **empty**：插画/图标 + 一句话 + **引导操作按钮**（如"新建 Dashboard"）；禁止空白页。
- **error**：发生了什么 + 怎么办（含重试按钮）；禁止向业务用户暴露原始堆栈/HTTP body（折叠"技术详情"备查——措辞待确认 D1）。
- **无权限**：明确告知缺什么权限 + 找谁（org owner），附返回入口。
- **长文本**：标题/路径截断 `truncate + tooltip`；SQL/日志横滚 + 复制按钮；表格单元格上限行（现状 `max-w-[…]` 任意值需收敛到 token/标准类）。

---

## 6. AI 对话与数据产品专属模式

- **流式输出**：逐 token 渲染 Markdown（`ai-markdown` + `@assistant-ui/react-markdown`），`thinking-indicator` 占位，禁止整屏闪烁重排。
- **工具调用/Trace**：默认折叠分组（`tool-group.aui` / `inline-trace` + `CollapsibleRoot`），标题行显示工具名 + 状态图标 + 耗时；展开后代码块等宽 + 复制。
- **引用来源**：`sources.aui` 独立区；失败/超时显示"重试" + 可折叠错误原因（Agent 失败/超时/重试三态，禁止只有 loading）。
- **图表卡**：`gw-chart-card/v2-card`（echarts），配色走 `--chart-*`（现状 hex 双轨待收敛）；卡片含标题 + 口径说明 + 下钻/查看 SQL 入口。
- **Dashboard 卡**：`dashboard-v2-renderer` 网格（`react-grid-layout`），变量条 `variable-manager` 置顶；保存走 `dashboard-save-dialog`。
- **SQL 代码块**：`sql-block`（等宽 + 复制反馈 toast + 语言标签）；方言高亮走 `dialects/`（禁止为新方言手写第二套高亮）。
- **文件上传**：`file-uploader` + `upload-queue` 进度条 + 解析状态；失败项保留重试/移除。

---

## 7. 交互与动效

- 过渡沿用现有：`transition-all` + `--animate-indeterminate-slide 1.4s ease-in-out`；加载骨架 `shimmer` 工具类（`spa/styles.css @utility shimmer*`）；行 hover 反馈一律瞬时（`app-sidebar-item`/`table` 均无过渡；`account-settings-layout` 的 `transition-colors` 为记名唯一例外）；禁止引入新动画库（`motion` 已有，按需）。
- 焦点：全站统一 `focus-visible:border-ring + ring-[2px] ring-ring/30` 紧箍（D10），invalid 切 `ring-destructive/30` 版；无边框内嵌输入的 ring 落在外层容器（`focus-within`＋内层 `ring-0`，search/rename/input-group 皆此）；记名例外：`slider` 拇指 `ring-4`（拖拽目标可视性）、`attachment` 瓦片 inset-ring 体系；所有可交互元素键盘可达。旧 6px blur 光晕（`--focus-shadow` 系 token）已随统一移除。
- 点击区：图标按钮最小 `size-9`（36px）/`min-touch-target` 工具类；表格行操作不过密。
- 快捷键：`kbar` 命令面板已存在（`use-theme-switching` 等）。新快捷键**建议**注册进 kbar 并在 tooltip 提示（**待确认，不作为硬规则**）。
- 破坏性操作：§1.4 分级；可撤销的（thread/变量）可考虑 toast-undo（**现状未实现，待确认，不作为硬规则**）。

---

## 8. 文案规范

- 语气：直接、专业、无感叹；按钮用动词（新建/保存/删除/重试/查看 SQL），禁止名词按钮。
- 错误结构：**发生了什么 + 怎么办**（例："查询超时。缩短时间范围后重试。"），技术详情折叠。
- 禁止：原始堆栈/HTTP 状态 body、裸英文、机翻腔、同一概念多词（如 Project/项目混用——以 `locales` 为准）。
- 中英混排：英文术语两侧空格（例："新建 Project"）；标点跟随语言（中文全角，代码/数字半角）。
- 术语表（以 `en.json` key 为准，待与 locales 对齐后冻结——**待确认**）。

---

## 9. UI 改动自检清单（提交前逐项是/否）

1. 是否通读 DESIGN.md 相关章节？（是/否）
2. 是否零新增 UI 依赖、无新增 CSS 变量？（新增有书面理由并已确认？）
3. 是否复用 `ui/` 现组件而非自造？（是/否；自造有理由？）
4. 是否零 hex/`rgb/hsl` 字面量、零 `*-[]` 任意色值？（`npm run lint:tokens` 自查通过；**附录 A 豁免清单内除外**，豁免须在代码注释注明理由）
5. 字号是否仅用 `xs/sm/base/lg` 等 token 类，无 `text-[11px]` 类？（是/否）
6. 删除/断开/撤销是否走 `ConfirmDeleteDialog` 对应 L1/L2/L3？（是/否）
7. 图标是否只来自 `@/components/icons`？（是/否）
8. 四态（loading/empty/error/无权限）是否齐备且含引导操作/重试？（逐项是/否）
9. 主按钮是否唯一且为 `default` 变体？（是/否）
10. 文案是否全量 i18n（en+zh 同 key，`{{var}}` 插值）且无技术黑话外露？（`test:unit` i18n-guard 通过？）
11. 焦点/键盘/最小点击区是否满足 §7？（Tab 走查通过？）
12. 亮 + 暗双主题、1280/768/390 三视口截图是否已对照参考/mockup，差异是否清零或列出待决策项？（是/否，≤3 轮）
13. `npm run build && npm run lint` 是否通过？（是/否）

---

---

## 附录 A：硬编码豁免清单（2026-10-26 确认）

以下场景允许出现在代码中，`lint:tokens` 棘轮脚本已将其排除在计数外；每处须就近注释注明豁免类别。

**A1. 第三方品牌色**：`provider-logo.tsx`、`ai-connections-page.tsx` 的 vendor 色表（`#D97757` 等）。两份拷贝为已知重复，建议收敛为单一 `vendor-badge` 数据源（审计 UI-006），收敛前豁免。
**A2. echarts 适配层**：`utils/echarts-adapter.ts`（`ECHARTS_COLORS`、`rgba()` 构造）、`dashboard/to-echarts-option.ts`（`PALETTE`、坐标轴/grid/tooltip 回退色）、`lineage/resource-node.tsx` 类型色、`ui/chart.tsx` 的 `[stroke='#ccc']`。原因：zrender 颜色解析器只认 `#hex/rgb()/hsl()`，`oklch()`/`var(--…)` 传进去会被画成黑色（`to-echarts-option.ts:14-18` 注释）。暗色已走 `readChartToken('--chart-*')` 解析为 hex 后传入；light 双轨收敛方向待用户决定（审计 UI-005），收敛前豁免。
**A3. 运行时动态值**：`org-avatar.tsx` 的 `` `oklch(0.6 0.14 ${hue})` ``（hue 来自数据，无法静态 token 化）；`header-org-switcher.tsx:191` 的 `oklch()` 任意值（同属动态计算，如可静态化则移出豁免）。
**A4. 内联 `style=` 豁免**：仅限 (a) 拖拽/动画中的动态宽高与定位（`app-sidebar` resize、`ai-agent-view` 面板宽、`attachment` 进度条 `%`、`sql-editor` 工具栏定位）；(b) 字体家族（`SQL_FONT_FAMILY` 系列：`model-form/model-detail/sql-editor`）；(c) 背景图 URL（`attachment.aui backgroundImage`）。静态颜色/间距/字号一律不得用 `style=`。
**A5. 非豁免（必须改）**：`explorer-metadata-utils.ts` 的 `bg-[#b5cea8]` 等 SQL 类型色（可静态 token 化，走 `badge` 变体）、`github-stars-button` 的 `text-[#0FBF3E]` 装饰色、`thread.aui.tsx` 的 `rgba` 阴影（可用 `--shadow-*`）、`workspace-panel.tsx` 的 `rgba(0,0,0,0)`（可用 `transparent`）。

## 10. 决策记录（2026-10-26 已确认，替代原"需确认"清单）

- **D1 设计原则措辞**：同意初稿（技术细节默认折叠+可展开）。
- **D2 小字号**：新增 `--text-dense`（11px/16px），10px→`xs`、13px→`sm`；存量不批量改，审计 UI-014 给出归并影响面。
- **D3 检测**：`rg` 脚本棘轮（`scripts/design-token-guard.mjs` + `docs/design/token-baseline.json`），warning 级——只许减不许增，新增即警告。
- **D4 Storybook**：不引入（结论见 `docs/design/ui-tooling.md`）。
- **D5 暗色**：正式支持，截图与审计覆盖暗色。
- **D6 字体**：Inter 变量字体（wght+opsz，自托管）+ IBM Plex Mono 自托管；分数级字重 440/450、-0.04px tracking、`slnt` 0 锁定、数字 `tabular-nums`（用户确认 2026-11-17 对标 opencode）。
- **D6.1 对话面板统一（2026-11-17 对标 opencode P1）**：history 弹出列表与全屏 rail 同行高/圆角（h-8 + rounded-md + 同款 rename 编辑器）；模型选择器整库可搜索（`searchable`）；tool approval 收进圆角卡片 + 标题 medium（settled receipt 不变）；panel tab 标题 530 + tracking -0.04px；模型收藏 + 最近使用（localStorage 持久化 `model-favorites.ts`，无后端，e2e 回归 star/persist/unstar）；questions dock：header（标题 + 进度 pips + 最小化）+ 原生 radio/checkbox 选项行 + 数字快捷键/Esc/mod+Enter + kbd 提示；chats 整页历史（同 rail 分组/搜索/分页逻辑，预览 + 消息数 + 运行中指示 + pin/改名/L1 删除确认；网关返回 preview/messageCount，无需迁移）；touch 目标 44px（`pointer-coarse:size-11`，send/stop/dictate/+ /模型触发器；输入框保持 16px 防 iOS 缩放）；连续同类 tool 调用收进分组行（read/query 家族，`run-activity-plan.ts` groups；跑动时展开、沉降后自动折叠；e2e 回归 group/expand/mixed）（对标 opencode dock）。
- **D7 新增 token**：除 `--text-dense` 外零新增；echarts/品牌色收敛待定（审计 UI-005/UI-006）。
- **D8 mockup**：用户将提供 `docs/design/reference/chainlake-nav-mockup.html`；Rail/抽屉以现有代码为准，mockup 仅参考。
- **D9 密度方言与层级收敛（2026-10-30 确认，相较 Supabase 审计）**：菜单/选项 `text-xs`＋图标 14px（§2.2/§2.4）；表头 `text-sm mono 大写`（2026-11-03 用户确认改为 14px）、表体 `text-xs`；徽章 `text-dense`；圆角容器 `lg`＋行 `sm` 嵌套；阴影 `xs/md/lg` 三档分界；输入高度按控件类型＋工具条对齐规则（§4）。不照搬 Supabase 数值（如按钮保持 `h-7 text-xs` 紧凑方向）与 elevation 引擎（阴影体系保留）。
- **D10 焦点统一 ring-2（2026-10-30 确认）**：全站焦点收敛到输入同款紧箍，`--focus-shadow`/`--focus-shadow-invalid`（及已无引用的 `--ring-soft`/`--destructive-soft`）同步删除。
- **D11 一二级导航 13px（2026-10-30 确认，Cloudflare＋Supabase 实测对标）**：Supabase 的 `text-sm` 经 Inter 优化 scale 实际渲染 13px（`globals.css --text-sm: 0.8125rem`），Cloudflare 导航同为 13px；本项目以命名 token `--text-nav`（13px/20px）实现，仅限导航 chrome（Tier1 标签/Tier2 行与标题/settings 行/header workspace 名），正文仍 14px（D2 不变），`text-[13px]` 任意写法仍被 UI-009 guard 禁止。
- **D12 深色 accent 为前景 overlay（2026-10-31 确认，account 菜单实测）**：dark 补 `--accent: 前景 10% overlay`（注释早有此意图但 token 缺失，回退到浅色近白 solid 致 dark 浮层 hover 反白）；`ghost` hover 同步切到 `accent`（Supabase ghost 同款；overlay 数学在侧栏底面上与旧 solid 值收敛，侧栏观感不变）。`--sidebar-hover` 禁止再用于浮层表面。
- **仍待确认（非硬规则）**：toast-undo、新快捷键进 kbar、术语表冻结措辞。
- **D13 对比度/错误面/语义修复（2026-11-11 审计确认）**：
  - 新增 `--primary-strong`（light L0.52 / dark L0.78）承担所有品牌色文字、图标、焦点环与 2px 指示线；`--primary` 退回图表/大面积 tint。理由：`--primary` 文字仅 2.75:1、白字压其填充 2.84:1，均低于 AA。
  - 新增 `--destructive-solid` 承担危险按钮实心底；`--destructive` 暗色提亮到 L0.68（卡片上 5.27:1）。理由：暗色卡片文字仅 4.42:1，且 `/60` 半透明底配白字不达 4.5:1。
  - 错误面统一走 `ui/error-state.tsx`：本地化标题/说明 + 可选重试 + 折叠「技术详情」；toast/状态文本经 `lib/user-error.ts` 过滤，禁止直接渲染 `error.message`。
  - 页面主标题改 `h1`（`ui/heading.tsx`），并新增 skip-to-content 链接（`#main-content`）。
  - `lint:tokens` 改为纯 Node 扫描（不再依赖 `rg`），并将任意字号检测从 10–13px 扩大到所有 `text-[Npx]`；缺工具不再假通过。
  - `i18n-guard` 增加短属性、`sr-only` 文本与跨行 JSX 散文检测。
- **D14 无 app header（2026-11-18 用户确认，对标 MotherDuck/opencode，mockup `docs/design/reference/shell-no-header-mockup.html`）**：删除 48px 全宽 Header；PrimaryRail 拥有顶行（brand + search 图标 + 固定右上 collapse，两态同位；collapsed 仅留 toggle，search 靠 Ctrl+K/弹窗行）、Ask AI 行（与页内按钮同开右侧抽屉，agent 页不渲染）、底部单行 account（avatar + 名 + 右侧 plan pill，Claude 式；workspace switcher 已并入弹窗，email 仅弹窗内展示）。内容卡四边 4px gutter（`pt-1`，不再顶对齐 header）；浮动卡（AI 抽屉/overlay 抽屉）`top/bottom: 4px` 与内容卡对齐，backdrop/docked 面板保持 edge-to-edge（`top: 0` 即 token 值）。Agent 页 Files/Share 按钮收进 thread 列顶部 40px 工具栏。`--top-bar-height` 保留为 `0rem`。
- **D15 kbar 懒挂载不再 remount 整树（2026-11-18）**：`KBarLazyHost` 曾在 `ready` 翻转时把 `{children}` 从 fragment 搬进 `<KBarLazy>`，React 视之为换 parent 全量 remount——首次 idle 或首次打开 palette 即清空全应用 ephemeral state（抽屉、dropdown、composer 草稿），手机 More 抽屉点 search 必现（开 kbar 请求即 remount 关抽屉）。改为 provider 以 null children 作兄弟节点挂载，子树位置永不变（`kbar-lazy-host.tsx` 注释）。
- **D16 opencode 式三段卡片与对话页对标（2026-11-19 用户确认）**：rail / 主内容卡 / 右侧面板三段式保持，但缝隙由 4px 放到 **8px**（`pt-2/pr-2/pb-2` + push 边距 `width + 8`；对标 opencode `screen.tsx` 的 8px inset/gap）；内容卡与 AI 浮动卡改 **无边框 + `shadow-md`**（对标 opencode raised 白卡；原"细边框无阴影"规则被本条取代，`rounded-lg` 与 8px 圆角量级不变故不新增 token）；Agent 页 thread 列顶部收进标题行（左 title + 右侧唯一 Files 入口，Share 移入每行 "..." 菜单，见 `agent-conversation.spec.ts`）；AI 对话内表格改 chat 方言（muted frame + 白色 raised body，13px/tabular，见 `ai-markdown.tsx`/`markdown-text.tsx` 注释）；composer 去边框 + `shadow-md`；thread 顶部 header fade + composer 顶部 fade（对标 opencode session/timeline 遮罩，见 `spa/styles.css` 注释）。rail 保持固定 200px（不跟随 opencode 可拖拽 rail）。
- **D17 AI 对话字型与表格逐像素对标 opencode（2026-11-20 用户确认）**：agent 回复正文 14px 读在 Inter variable regular **440** + 卡片墨色（light `--card-foreground`≈#161616 即 opencode text-base；dark 与 `--foreground` 同值故暗色不变），此前误用偏淡的页面墨色 `--foreground` + 400。表格：表头 530 + 顶对齐 + 无底边（此前 font-medium 500），表体 16px 紧凑行高（`leading-4`，此前 20px），圆角内收 4px（首行首/尾格补圆角），分隔线仅行底 0.5px（此前全网格 + 外框线），浅色框面改页面底色 `#FAFAFA`（即 opencode bg-layer-01）。实现见 `spa/styles.css`（`.aui-md` 作用域规则）+ `markdown-text.tsx` 注释；回归见 `e2e/agent-conversation.spec.ts`（440/530/16px/分隔线唯一性断言）。`strong` now 670 (opencode bold); composer input now 13px/440 (opencode editor parity). Markdown h2 subtitle now 15px semibold (opencode h2; was text-lg 18px). Full heading scale now matches opencode (h1 17px, h3 14px/670, h4-h6 muted 14px/530, 150 percent rhythm).
