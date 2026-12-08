# UI 合规审计报告（只读，2026-10-26）

> 对照 `docs/design/DESIGN.md` 初稿（含 2026-10-26 决策）。未改动任何产品代码。
> 严重级别定义见 `docs/design/prompts/design-review.md`（S1 阻断 / S2 明显偏离 / S3 细节 / S4 建议）。
> 工作量：S <0.5d，M 0.5–2d，L >2d。凡"需渲染验证"项均未在浏览器中执行（环境限制），已标注。

## 1. 汇总

| 类别 | 数量 |
|---|---|
| S2 明显偏离 | 7 项（UI-001～UI-007，其中 UI-005/UI-006 收敛方向待用户定，不动手） |
| S3 细节不一致 | 8 项（UI-008～UI-015） |
| S4 建议/已裁决例外（非违规） | 3 项（UI-016～UI-018） |
| 需人工界面复核 | 6 项（§5） |

## 2. 明细

| ID | S | 位置 | 现象 | 规范条目 | 建议 | 工作量 | 产品决策? |
|---|---|---|---|---|---|---|---|
| UI-001 | S2 | `connected-accounts-card.tsx`、`team-members-table.tsx`、`sessions-card.tsx`、`passkey/mfa-totp-card.tsx` 等约 8 文件 | 自组 `AlertDialog` 做删除/断开/移除确认，未走共享 `ConfirmDeleteDialog` | DESIGN §4、AGENTS L1–L3 | 逐个迁移到共享组件（L1 无 requireText） | M | 否 |
| UI-002 | S2 | `explorer-metadata-utils.ts:5` | SQL 类型色 `bg-[#b5cea8]` 等 5 处（附录 A 明确非豁免） | §2.1、附录 A5 | 收敛为 `badge` 变体/token | S | 否 |
| UI-003 | S2 | `github-stars-button.tsx` | 装饰色 `text-[#0FBF3E]`、`text-[#8534F3]`（附录 A5 非豁免） | §2.1 | 改 token 或去色 | S | 否 |
| UI-004 | S2 | `header-org-switcher.tsx:191` | `border-[oklch…]/bg-[oklch…]/text-[oklch…]` 任意值（暂列 A3 豁免） | §2.1 | 如为静态值则移出豁免改为 token | S | 是（确认是否动态） |
| UI-005 | S2 | `to-echarts-option.ts:25`、`echarts-adapter.ts:27` vs `--chart-*` | 图表配色双轨（light 下）：token 为暖灰调橙/紫/浅黄/浅紫/赭（L 0.56–0.88），`PALETTE` 为高饱和蓝/绿/橙/紫/黄/品红 6 色，`ECHARTS_COLORS` 为 echarts 默认 5 色；dark 已部分统一（`readChartToken('--chart-*')`）。light 用哪套待定 | §2.1、§6 | **不动**，等用户定收敛方向（用户补充要求①） | L | **是** |
| UI-006 | S2 | `provider-logo.tsx` + `ai-connections-page.tsx` | 同一 vendor 品牌色表两份拷贝（`#D97757` 等各 5 处，附录 A1 豁免中） | §2.1 | 收敛为单一 `vendor-badge` 数据源 | S | 否 |
| UI-007 | S2 | `thread.aui.tsx:1110`、`sidebar.tsx:463`、`workspace-panel.tsx:820/822` | `rgba()` 阴影/透明（附录 A5 非豁免，可用 `--shadow-*`/`transparent`） | §2.3 | 替换为 token | S | 否 |
| UI-008 | S3 | `button.tsx` 变体 `default` vs `sm` | `default` 与 `sm` 定义完全相同（`h-7 px-2.5`，注释有意为之防大改） | §4（记录，用户补充要求③） | 保留现状（避免大改），审计留痕；新代码统一用 `default` | — | 否 |
| UI-009 | S3 | `src/` 150 处 `text-[13px]`（43 文件） | D2 已决：归并到 `text-sm`（14px，+1px） | §2.2、D2 | 新代码禁；存量分诊（Top：`explorer-table-metadata-panel`、`data-sources-dialog`） | M | 否 |
| UI-010 | S3 | `src/` 110 处 `text-[11px]`（35 文件） | D2 已决：改用 `text-dense`（11px/16px）。Top：`workspace-panel` 14、`platform-overview-section` 9、`metric-query-form` 7 | §2.2、D2 | 新代码用 `text-dense`；存量分诊 | M | 否 |
| UI-011 | S3 | `src/` 59 处 `text-[10px]`（32 文件） | D2 已决：归并到 `text-xs`（12px，+2px，需渲染确认是否挤压） | §2.2、D2 | 新代码禁；存量分诊，先改高频文件并截图验证 | M | 否 |
| UI-012 | S3 | `src/` 11 处 `text-[12px]`（6 文件） | 与 `xs` 同值，改写 `text-xs` | §2.2 | 机械替换 | S | 否 |
| UI-013 | S3 | `platform-overview-section.tsx` 等 `rounded-[12px]`、`max-w-[…]` 任意值（M2 外，543 处 `*-[]` 总量的一部分） | 非字号任意值：布局类可保留，色值/圆角类收敛 | §2.3 | 分诊：色值圆角类改 token，布局类保留 | M | 否 |
| UI-014 | S3 | D2 归并影响面汇总 | 10px→xs（59处/32文件）、13px→sm（150处/43文件）、11px→dense（110处/35文件）、12px→xs（11处/6文件）；合计 330（= M2 基线）。最大文件见 `lint:tokens` Top 10 | §2.2 | 按 UI-009～012 分诊，存量不批量改 | M（总量） | 否 |
| UI-015 | S3 | `model-form.tsx` 等 `fontFamily: SQL_FONT_FAMILY` 内联（附录 A4 豁免） | 豁免成立但建议：抽为共享 `ui/code` 类或 CSS 工具类，减少 4+3 处重复 | §4 | 可选收敛 | S | 否 |
| UI-016 | — | `assistant-ui/elements/*`、`ai-agent/aui/*` 直引 `lucide-react`（9 文件） | **已裁决为例外**（DESIGN §2.4，assistant-ui fork 语义，目录为界 + 文件头注记）。待补文件头注记 | §2.4 | 补注记，不算违规（用户补充要求④） | S | 否 |
| UI-017 | — | `Button default` 黑白单色（非品牌蓝） | 符合规范（`button.tsx:20` 有意为之），但与"主按钮=品牌色"直觉冲突，新人易误用 `bg-primary` 自造 CTA。规范已明令禁止 | §2.1/§4 | 文档已覆盖，无需改码 | — | 否 |
| UI-018 | — | toast-undo、"快捷键进 kbar" | 保持**待确认**，不写成硬规则（用户补充要求⑤）；`kbar` 仅 `use-theme-switching` 注册 | §7 | 不行动 | — | 是（日后定） |

## 3. 违规最集中的文件 Top 10（`*-[]` + 小字号 + style= 综合，`rg` 实测）

1. `explorer-table-metadata-panel.tsx`（29 任意值 + M2 22）
2. `workspace-panel.tsx`（25 + M2 21 + `rgba` 2）
3. `data-sources-dialog.tsx`（24 + M2 20）
4. `sql-editor-sidebar.tsx`（22 + M2 19）
5. `knowledge-table.tsx`（16 + M2 16）
6. `knowledge-drawer.tsx`（13 + M2 5）
7. `ai-connections-page.tsx`（13 + M2 13 + 品牌色 5）
8. `thread.aui.tsx`（13 + `rgba` 阴影）
9. `platform-overview-section.tsx`（12 + `rounded-[12px]`）
10. `metric-query-form.tsx` / `attachment.aui.tsx`（各 11）

## 4. 图表配色双轨对照（UI-005，用户补充要求①，不收敛只记录）

| 轨道 | light 值 | 特点 |
|---|---|---|
| `--chart-1..5`（token） | 橙 42.99 / 紫蓝 290.41 / 浅黄 93.13 / 浅紫 298.18 / 赭 42.06（L 0.56–0.88，低饱和） | 与暖灰主题同语，dark 已整体提亮 |
| `PALETTE`（dashboard） | `#3a8ef5` 蓝 / `#22a06b` 绿 / `#f07040` 橙 / `#9b5de5` 紫 / `#f5b83d` 黄 / `#ec4899` 品红 | 6 色高饱和，色相覆盖广 |
| `ECHARTS_COLORS`（adapter） | echarts 默认 `#5470c6/#91cc75/#fac858/#ee6666/#73c0de` | 通用但与主题无关 |
| dark | `readChartToken('--chart-*')` 解析后传入 + hex 回退 | 已统一走 token |

收敛选项（待用户定）：A 全走 `--chart-*`（主题一致，色相区分度低）；B 全走 `PALETTE`（区分度高，需补 dark 版并 token 化）；
C 保持现状（light 双轨、dark token）。

## 5. 需人工界面复核（未验证清单）

1. 暗色真实对比度（`--muted-foreground` L0.756 在 card 上是否达标）。
2. 抽屉拖拽 + 1279px 断点 overlay/push 切换。
3. 各列表 empty/error/无权限态的实际渲染（代码有骨架/边界，无截图）。
4. 焦点光环在深色及高对比下的可见性。
5. 390px 窄屏：表格横滚 vs 页面横滚；`max-w-[100vw]` 生效。
6. D2 归并后 10px→xs 的挤压情况（`knowledge-table` 等密集表）。

## 6. 统计一致性

- M1=8（§2：UI-002 计 5 + UI-003 计 2 + UI-004 计 1 = 8 ✔）。
- M2=330（§2：150+110+59+11 = 330 ✔）。
- `style=` 40 文件 / 65 处；`window.confirm` 0 真实调用；自组 `AlertDialog` 约 8 文件；`e2e/screenshots/` 24 张 PNG 为现有截图资产。
