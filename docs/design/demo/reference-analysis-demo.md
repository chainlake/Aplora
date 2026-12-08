# 《设计解析》演示：Agent 空态页

> 对象：`e2e/screenshots/supa-header-agent-light.png`（1280×800，浅色，AI Agent 无对话空态）。
> 目的：演示模板用法。由 Agent 读图填写，未经实现者核对，仅示例。

## 0. 输入

- 参考图：`e2e/screenshots/supa-header-agent-light.png`
- 用户一句话目标（假设）："把这个空态作为 Agent 首页标准（含面包屑+问候+输入框）"
- 解析日期：2026-10-26

## 1. 布局结构

| 区域 | 位置/占比 | 对应我方结构 |
|---|---|---|
| 顶栏面包屑 | 顶部通栏，高约 48px | `Header` + `agent-header-breadcrumbs.tsx` ✔（Org / Admin / Thread 三段 + FREE 徽标） |
| Primary Rail | 左侧窄轨约 48px，7 图标 + 底部设置 | `primary-rail.tsx` ✔ |
| Tier2 会话栏 | 左侧第二栏约 240px（New chat + 搜索 + Older 列表） | 会话侧栏（`thread-list.tsx` + `ai-agent-view` 历史区）✔ |
| 主内容 | 剩余宽度，居中问候 + 输入框（最大宽约 640px） | 空态居中布局 ✔ |
| 右侧 AI 抽屉 | 本图未出现（空态无抽屉） | `agent-panel.tsx`（400px，空态不挂载）✔合理 |

## 2. 尺寸与间距估计

| 元素 | 估计值 | 我方对应 | 偏差 |
|---|---|---|---|
| 顶栏高 | 48px | `--top-bar-height:3rem` ✔ | 0 |
| Rail 宽 | ~48px | `PRIMARY_RAIL_*_WIDTH`（以代码为准） | 待核对 |
| 会话栏宽 | ~240px | 历史区宽度（`ai-agent-view` 内） | 待核对 |
| 问候字号 | ~28px semibold | 无直接 token（`text-2xl/3xl` 二选一） | 需决策 Q1 |
| 输入框 | 圆角 ~12px，大面积 | `rounded-xl` + `border-border` ✔ | 0 |

## 3. 字号层级

| 参考层级 | 估计 | 映射 |
|---|---|---|
| Good morning 问候 | ~28px | `text-2xl`(24) 或 `text-3xl`(30)，建议 `text-2xl font-semibold`（Q1） |
| 输入框 placeholder | 14px | `text-sm` ✔ |
| 会话列表项 | 13–14px | `text-sm`（D2：13px→sm）✔ |
| Older 分组头 | 11–12px | `text-dense`（11px）或 `text-xs`（Q2） |
| FREE 徽标 | 10–11px | `text-dense` ✔（徽标类密集信息） |

## 4. 颜色 → token 映射

| 参考颜色 | 场景 | 我方 token | 状态 |
|---|---|---|---|
| #FBFBFB 页面底 | 主背景 | `--background` ✔ | ✔ |
| 纯白 | 输入框/卡片 | `--card` ✔ | ✔ |
| 灰字 meta | placeholder/分组头 | `--muted-foreground` ✔ | ✔ |
| 浅灰行 hover | 当前选中会话行 | `--sidebar-active`（含品牌 tint）或 `--sidebar-accent` | ≈ 需决策 Q3：选中态用 tint 版还是中性版 |
| 黑色发送按钮 | 右下 ↑ 按钮 | `Button default`（`bg-zinc-950`）✔ | ✔ |
| 绿 E 头像 / FREE 描边徽标 | org avatar / 徽标 | `org-avatar` 动态 hue / `badge outline` | ✔（avatar 属 A3 豁免） |

## 5. 状态

图中仅见 default。缺失（按 DESIGN 默认规则补）：输入框 focus（`--focus-shadow`）、
发送中 loading（`isLoading`）、会话列表 empty（"暂无会话" + 新建按钮）、
加载失败 error（含重试）。

## 6. 推测交互（置信度）

- 发送按钮输入为空时禁用（高）；`@` 提及 مدل（高，`mention-picker` 存在）；
- `+` 附件上传走 `upload-queue`（中）；面包屑 thread 下拉切会话（中）。

## 7. 冲突点

| # | 冲突 | DESIGN | 建议 |
|---|---|---|---|
| 1 | 问候 28px 无 token | §2.2 | A：用 `text-2xl`（24px）遵守我方；B：跟随 28px 需新 token（D7 不允许）→ 选 A |
| 2 | 选中行是否品牌 tint | §2.1 | 按 `--sidebar-active`（tint+左线）统一；如产品要中性，Q3 决策 |

## 8. 需决策

- [ ] Q1：问候用 `text-2xl` 还是 `text-3xl`？
- [ ] Q2：分组头 `text-dense` 还是 `text-xs`？
- [ ] Q3：选中会话行 tint 版还是中性版？

## 9. 落地预估

- 复用：`PageContainer`、`Button`、`Input`、`Skeleton`、`ConfirmDeleteDialog`（删除会话 L1）。
- 新增：无（token/组件均覆盖）。
- 工作量：S（空态已存在，本次为规范对齐）。
