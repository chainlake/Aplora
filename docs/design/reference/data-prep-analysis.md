# Data prep — 设计解析（待确认）

> 用法：用户纠正本解析后，再确认 mockup；确认前不写 `src/` 代码、不新增 token/依赖。
> 参考演示：`docs/design/demo/reference-analysis-demo.md`。落地流程见 `docs/design/reference-workflow.md`。

## 0. 输入

- 参考图：无外部参考图；以我方 Knowledge 列表页 + Models 列表/详情页为 incumbent 视觉依据（Operate 面，不做新视觉世界）。
- 用户一句话目标（Plan 005 原文）：“Users need to inspect, prepare, validate, and publish tabular files without writing one-off SQL in chat. The UI must make it obvious which data is still a private upload, which result is only a preview, and which published dataset is visible to the whole Workspace.”
- 解析日期 / 解析人（Agent）：2026-11-05 / console-005

## 1. 布局结构（自外向内）

| 区域 | 位置/占比 | 对应我方结构 |
|---|---|---|
| 外壳 | 全页 | Header 3rem + Primary Rail + Tier2 AppSidebar + 主内容 +（本页不常驻 AI 抽屉） |
| 页头 | 主内容顶部 | `PageContainer pageTitle/pageDescription/pageHeaderAction`，主操作唯一：`New preparation`（`default` 单色主按钮） |
| 列表页主体 | 主内容，左右分栏 1280：左 320 / 右自适应；768 以下上下堆叠 | 左：`Card` 数据集列表（数据集名 + current version + rows + updated）；右：选中数据集详情（版本历史表 + purge 入口） |
| 工作流页主体 | 主内容三段式，1280：左源 300 / 中编辑自适应 / 右预览 420；768：源→编辑→预览上下堆叠；390：同 768 单列 | Step 1 Sources（Knowledge 表格多选 + sheet 选择 + 私有徽标）→ Step 2 Transform（SQL textarea + profile 摘要）→ Step 3 Preview & Publish（预览表 + warnings + publish panel） |
| purge 确认 | 浮层 | 共享 `ConfirmDeleteDialog`（不自组 AlertDialog） |

- 栅格/分栏：列表页沿用 models-listing 的单列表格模式；工作流页是新三段，但全部由 `Card` + `data-table` + 表单原语拼装，不新增布局 token。
- 与我方外壳的冲突点：无。新增路由挂在 `/w/:orgId` 子树下，与 knowledge/models 同级。

## 2. 尺寸与间距估计（px，1280 基准）

| 元素 | 估计值 | 我方对应 token/现状值 | 偏差 |
|---|---|---|---|
| 顶栏 | 48 | `--top-bar-height:3rem` ✔ | 无 |
| 主内容 padding | 16–24 | `p-4 / p-6`（knowledge-page 现状） | 无 |
| 卡片圆角 | 8 | `rounded-lg`（`--radius:0.5rem`） ✔ | 无 |
| 菜单行/表行 hover | 瞬时底色 | `--row-hover` / `--sidebar-hover` 同值 ✔ | 无 |
| SQL 编辑区最小高 | ~180 | `h-9` 输入高度系 + textarea 自适应（不新增 token） | 无 |
| 预览表 | 横滚而非挤压 | `data-table` 现状（窄屏表格横滚） ✔ | 无 |

## 3. 字号层级

| 参考层级 | 估计 px | 映射到我方 |
|---|---|---|
| 页标题/描述 | 16 / 14 | `text-base` / `text-sm`（PageContainer 现状） |
| 表头 | 14 大写 | `text-sm font-mono uppercase`（D8/D9 确认：数据表头统一 14px 大写） |
| 表体/表单 | 12 | `text-xs` |
| 徽标/密集 meta（Private / Workspace / version） | 11 | `text-dense`（徽标唯一 11px 位，D2） |
| SQL/列名行内 code | 12 | `font-mono text-xs`（D8 例外：行内引用 code 用 12px） |

- 映射不上的：无。`text-[10/11/13px]` 一律不用。

## 4. 颜色 → token 映射

| 场景 | 我方 token | 状态 |
|---|---|---|
| 页面底 / 卡面 | `--background` oklch(0.988 0 0) / `--card` oklch(1 0 0) | ✔ 直接映射（mockup 内联拷贝值，仅 docs 资产） |
| 正文 / 辅助 | `--foreground` / `--muted-foreground` oklch(0.54 0.009 95) | ✔ |
| 主按钮 | 全局 `default` 黑白单色（亮 `zinc-950`，暗 `#fff` 反转），**不用 `--primary` 做按钮底** | ✔ |
| 链接/焦点环 | `--primary` oklch(0.68 0.158 / hue 243)，focus `ring-ring/30` | ✔ |
| 行 hover | `--row-hover` oklch(0.9702 0 0) | ✔ |
| 错误/危险确认 | `--destructive` oklch(0.55 0.22 27)，按钮 `variant='destructive'` 实心红，不覆写样式 | ✔ |
| Private vs Workspace 徽标 | `badge` 变体 + `border-border`，不用 hex 底 | ✔ |
| SQL 预览底 | `bg-muted` + `font-mono`（`sql-block` 现状） | ✔ |

## 5. 可见状态 enumerating（每个交互元素）

| 元素 | default | hover | focus | active | disabled | loading | error | empty |
|---|---|---|---|---|---|---|---|---|
| 数据集列表 | 行 + current 徽标 | `--row-hover` | 行可聚焦 Enter 打开 | 选中行 `--sidebar-accent` tint | — | 骨架 `data-table-skeleton` | 行内 error + 重试 | 空态卡片 + New preparation |
| 源选择 | checkbox 行 + Private 徽标 | 行 hover | checkbox 焦点环 | 选中计数 | 非 table kind 不可选 | 上传列表骨架 | 加载失败 + 重试 | 无可用表空态 + 去 Knowledge 上传 |
| SQL 编辑 | textarea + Validate&Preview 按钮 | 按钮 hover | 焦点紧箍 | — | 无源/空 SQL 禁用预览 | 预览中按钮 `isLoading+aria-busy` | 预览 error 卡（发生了什么+怎么办+重试），草稿保留 | — |
| 预览结果 | `data-table` 前 25 行 + truncated 提示 + warnings 列表 | 行 hover | 表格键盘可达 | — | — | 表骨架 | 预览失败 error 卡，草稿不丢 | 0 行 + warnings 说明 |
| 发布 | Publish panel（输出名 + Workspace 可见声明 + 发布按钮） | — | — | — | 未预览成功/名为空禁用 | publishing `isLoading` | 发布失败 error + 重试，不建 ready 版本 | — |
| 版本历史 | 版本表 + 当前版本徽标 + purge 按钮 | — | — | — | 被模型引用版本禁用 purge 并注明 409 | purge 中 dialog `loading` | dialog 内 error（保持打开），含 409 引用冲突 | 单版本 |
| purge 确认 | `ConfirmDeleteDialog` | — | typed 输入焦点 | — | 未键入 exact 文本禁用 | `loadingLabel` | dialog 内 error | — |

- 参考图中缺失的状态：purge 的 409 引用冲突、preview 失败保留草稿、stale/expired confirmation——按 DESIGN §5 四态 + Plan 005 test plan 补齐。

## 6. 推测的交互细节

- 源勾选即生成 sourceRef（`upload_N` / `upload_N_sheet_M`），SQL 中用 sourceRef.id 作表名；置信度高（Gateway 契约 + Plan 004 工具约束）。
- Preview 先调 `POST /api/datasets/preview`，成功才允许 Publish；Publish 用**完全相同的 sources + SQL** + 新 `Idempotency-Key` 调 `POST /api/datasets`；置信度高。
- Publish 成功后 `invalidateQueries(dataPrepKeys.all + modelKeys.all)`（新数据集可建模）；置信度高（沿 knowledge/models 的 `invalidateQueries` 模式）。
- 列表搜索 `?q=` 放 URL（沿用 models-listing `?q=&source=` 可分享模式）；置信度中，需确认。
- 移动端 390：三段上下堆叠，预览表横滚，页面本身不横滚；置信度高（DESIGN §3 Narrow）。
- 低置信度项：入口放一级导航 vs knowledge 子页；purge 整库是否 requireText（见 Q2）。

## 7. 与 Chainlake 设计语言的冲突点

| # | 冲突 | DESIGN 条目 | 建议 |
|---|---|---|---|
| 1 | 三段工作流是否是“新视觉模式” | §2–§4：Operate 面精度优先，允许新组合但须复用 `ui/*` | A 遵守我方：全部 `Card/Table/Tabs/Button/Input/Select/Tooltip/Sonner` 拼装，无自定义组件 |
| 2 | SQL 编辑器是否要 Monaco | §6 文件上传/SQL 现状是手写 textarea + 方言目录 | A：沿用手写 textarea + `sql-block` 预览，不引入编辑器库 |
| 3 | 状态色 | §2.1 禁 hex/任意色 | A：warnings 用默认文案+图标，error 用 `--destructive`，徽标走 `badge` 变体 |

## 8. 需要用户决定的问题（编号，供勾选）

- [ ] Q1：入口与路由：A（推荐）一级导航新增 `Data prep`（`/w/:orgId/data-prep` + `/w/:orgId/data-prep/:datasetId`），与 Knowledge/Models 平级；B 放 Knowledge 子页签。选 A 则改 `use-workspace-routes` + `nav-config` + `static-console-shell` 三处注册文件。
- [ ] Q2：purge 分级：A（推荐）整库删除 L2 + `requireText={dataset name}`（对标 project 删除），版本删除 L2 单击且 description 点名 `name vN`；B 整库 L3 typed（对标 org 删除）。 burning 点：dataset 是 workspace 内命名资源而非 workspace 本体，L3 过重。
- [ ] Q3：列表过滤状态是否放 URL（`?q=` 可分享，沿 models-listing）：A（推荐）放；B 本地 state。

## 9. 落地预估

- 复用组件：`PageContainer, Card, Button, Input, Select, Tabs, Table/data-table(+skeleton), Badge, Tooltip, Sonner, ConfirmDeleteDialog, sql-block`。
- 需新增：无自定义组件；无 token；无依赖。新增仅 `src/features/data-prep/` + 3 处路由/导航注册 + `locales/dataPrep` 键 + 1 个 e2e spec。
- 预估工作量：M（analysis+mockup 已做；实现约 models-listing 量级）。
- 风险：Gateway 需跑 Plan 002–004 分支（main 尚无 `/api/datasets`）；e2e 需 Gateway+Connector fixture；暗色/390 按 §7 降级记录。
