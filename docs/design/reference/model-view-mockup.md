# Model view — 静态 mockup（Phase 1）

> 状态：待确认。确认后再落 React；mockup 仅作过渡资产，不作为长期维护代码。
> 目标：Power BI Model view 的核心交互等价——表/查询卡片、列/度量、关系线、拖拽建关系、属性面板、关系管理。
> 决策依据：2026-11-04 用户确认的 8 项默认（SLayer bundle、cross-filter 先做元数据、many-to-many 允许+警告、布局 localStorage、术语 Measure、自动发现 Phase 3、移动端只读、displayName→slayerName 映射）。

## 文件

| 文件 | 说明 |
|---|---|
| `docs/design/reference/model-view.html` | 单文件 HTML mockup；`?theme=dark` 切暗色，页面内也有主题按钮 |
| `docs/design/reference/model-view-screenshots/model-view-1280-light.png` | 1280 桌面，亮色 |
| `.../model-view-1280-dark.png` | 1280 桌面，暗色 |
| `.../model-view-768-light.png` | 768 平板，亮色 |
| `.../model-view-768-dark.png` | 768 平板，暗色 |
| `.../model-view-390-light.png` | 390 手机，亮色（只读列表降级） |
| `.../model-view-390-dark.png` | 390 手机，暗色 |
| `.../model-view-states-1280-light.png` | 1280 全页：loading / empty / error / new relationship 状态参考（亮色） |
| `.../model-view-states-1280-dark.png` | 同上，暗色 |
| `.../impl-model-canvas-1280-light.png` | 实现截图：1280 亮色（含关系属性面板） |
| `.../impl-model-canvas-1280-dark.png` | 实现截图：1280 暗色 |
| `.../impl-model-canvas-768-light.png` | 实现截图：768 亮色 |
| `.../impl-model-canvas-768-dark.png` | 实现截图：768 暗色 |
| `.../impl-model-canvas-390-light.png` | 实现截图：390 只读降级，亮色 |
| `.../impl-model-canvas-390-dark.png` | 实现截图：390 只读降级，暗色 |

## 布局

- 1280：Primary Rail 48 + Models Sidebar 248 + Canvas + Properties 320。
- 768：隐藏 Models Sidebar 与 Properties，保留 Rail + 全宽画布；工具栏可换行。
- 390：不做 React Flow 画布，降级为只读模型卡片 + Relationships 列表；编辑走后续 Sheet（本 mockup 只展示只读态）。

## 视觉与 token

- 颜色、圆角、阴影、字体全部从 `src/styles/themes/chainlake.css` 拷贝，未引入新色。
- 字号：正文 `text-sm`（14px），导航/行 `text-nav`（13px），密集 meta/徽标 `text-dense`（11px）；表头 9px 大写仅用于卡片内 section label（实现时建议用 `text-dense` + uppercase，不新增 token）。
- 主按钮沿用全局单色 primary（亮色近黑、暗色白底），不用品牌蓝做按钮底。
- 关系边：active 实线 `--primary`；inactive 虚线 `--muted-foreground`；selected 加粗。cardinality 用 `1` / `*` 文本 pill，不新增颜色。
- 画布底部状态条承载 legend + zoom，避免浮层压住表卡片。

## 覆盖的状态

主画布：
- default：三张表卡片、两条关系（active / inactive）
- selected：`orders_customers` 关系选中，属性面板显示
- hover：`orders.product_id` 行 hover，显示连接点 + “Drag to another column” tooltip
- related：`orders.customer_id`、`customers.id`、`products.id` 高亮
- active / inactive：实线 vs 虚线
- many-to-one：`*` → `1`

状态参考（页面下方 gallery）：
- loading 骨架
- empty（无模型）
- error（关系加载失败，画布仍显示表）
- New relationship 对话框

未在 mockup 中展开、实现时必须补的状态：
- 权限不足（只读/禁用连接点）
- 关系保存失败（inline error）
- 关系删除确认（`ConfirmDeleteDialog` L1）
- 关系 active 冲突（409）
- 搜索无结果
- 移动端属性 Sheet

## 需要确认的视觉点

1. 表卡片宽度 264px（1280）/ 256px（≤820）是否合适；是否需要更紧凑的 240px。
2. 工具栏图标化程度：Auto-arrange / Fit / Show inactive / Manage relationships 目前为 icon-only（带 title/aria-label）；是否保留文字。
3. 属性面板 320px 是否够用；是否需要可拖拽宽度。
4. 关系名称只在属性面板展示，不在画布线上显示（48–80px 的卡片间隙放不下名称）；是否接受。
5. 卡片内 Columns 默认展示 4–5 行 + “Show all”，而不是一次展开全部列；是否接受。
6. 390 手机只读列表是否满足第一阶段；画布编辑留到桌面。

## 实现时对应的组件

- `ModelCanvas`（React Flow + dagre，复用 `@xyflow/react` / `@dagrejs/dagre`）
- `ModelTableNode`（表卡片 + 每列 Handle）
- `RelationshipEdge`（自定义 edge + cardinality labels）
- `RelationshipDialog`（新建/编辑）
- `ManageRelationshipsDialog`（表格）
- `ModelPropertiesPanel`（桌面 aside / 移动 Sheet）
- `ModelCanvasToolbar` / `ModelCanvasStatusBar`
- 复用：`Button`、`Badge`、`Dialog`、`Sheet`、`Switch`、`Select`、`Tooltip`、`DropdownMenu`、`ScrollArea`、`ToggleGroup`、`ConfirmDeleteDialog`

## 如何查看

```bash
# 直接打开（主题默认亮色）
open docs/design/reference/model-view.html
# 暗色
open 'docs/design/reference/model-view.html?theme=dark'
```

截图由 Playwright 以 1280×800 / 768×1024 / 390×844 生成；实现后按同一视口 + 亮暗复跑并附在完成报告。
