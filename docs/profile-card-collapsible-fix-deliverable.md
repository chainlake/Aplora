# Profile 卡片四问题修复交付说明

## 1. 修复内容

| # | 问题 | 根因 | 修复 |
|---|------|------|------|
| 1 | Username 仍显示 | `useClerkUserSettings()` 读取 `clerk.userSettings`，但该路径在 Clerk 运行时不返回 `UserSettingsResource`（存在 `clerk.__unstable__environment.userSettings` 上） | 新增共享 hook `useClerkEnvironmentUserSettings()` 读取 `__unstable__environment.userSettings`；`usernameEnabled` 默认改为 `false`；`connected-accounts-card.tsx` 的 `socialProviderStrategies` 同步修正 |
| 2 | 头像重复 | 摘要行不受 `editing` 控制，与编辑区同时渲染 `AvatarUploader` | 摘要行包 `{!editing ? (...) : null}`，与编辑区互斥 |
| 3 | Upload/Remove/提示文字堆叠 | 编辑控件为单列垂直布局 | 改为两行：第一行按钮水平排列，第二行 hint；Remove 常态红色 |
| 4 | 无展开动画 | 旧实现依赖 tw-animate-css 的 Radix 版 keyframes，Base UI 的 `useCollapsiblePanel.getAnimationType()` 检测不到非零 `animation-duration`，判定为 `none` | 改为 CSS transition 方案（见下） |

## 2. Collapsible 展开动画调试过程

### 2.1 Base UI 动画机制（源码核实）

`node_modules/@base-ui/react/collapsible/panel/useCollapsiblePanel.mjs`：

- `getAnimationType()` 读取 computed style：`animation-duration` 非零 → `css-animation`；`transition-duration` 非零 → `css-transition`；否则 `none`。
- **打开时**（`open && transitionStatus === 'starting'`）：测量 `scrollHeight/scrollWidth`，经 `CollapsiblePanel.mjs` 内联注入 `--collapsible-panel-height: <px>` CSS 变量；同时挂载 `data-starting-style`。
- **关闭时**：先测量并注入像素尺寸，再挂载 `data-ending-style`，动效结束后才 `setMounted(false)` 卸载。
- `shouldRender = keepMounted || hiddenUntilFound || mounted || open`，无需 `keepMounted`。

### 2.2 失败路径一：keyframe 方案不生效

最初的 patch 依赖 `@keyframes collapsible-down/up` + `data-closed:animate-*` 类。但 Base UI 的闭合状态属性是 `data-starting-style`/`data-ending-style`（非 Radix 的 `data-state`），且 `getAnimationType()` 需要 computed 非零 duration 才会真正进入动画模式。keyframes 只在 Radix 语义下生效，Base UI 下被判定为 `none`，折叠为 snap。

### 2.3 失败路径二：任务提示词 transition 方案有缺陷

内联 `style={{ height: 'var(--collapsible-panel-height)' }}` 的优先级高于 CSS 属性选择器 `[data-starting-style] { height: 0 }`，动画起点/终点不会归零，高度直接 snap 到内容高度。

### 2.4 失败路径三：CSS 写进了死文件（最终根因之一）

`src/styles/globals.css` **从未被任何文件 import**（全工作区搜索 `globals.css` 引用为 0 匹配）。真正生效的样式入口是 `src/spa/main.tsx` → `src/spa/styles.css`（Tailwind v4 入口）。修在 globals.css 的规则从不进入构建产物（`dist/assets/*.css` 中搜索 `collapsible-content` 为 -1）。

### 2.5 最终方案（已生效）

**`src/spa/styles.css`** 末尾追加（与既有 `[data-slot='resizable-handle']` 纯 CSS 规则同风格）：

```css
[data-slot='collapsible-content'] {
  overflow: hidden;
  height: var(--collapsible-panel-height);
  transition: height 200ms ease-out;
}

[data-slot='collapsible-content'][data-starting-style],
[data-slot='collapsible-content'][data-ending-style] {
  height: 0;
}
```

原理：
- `height: var(--collapsible-panel-height)` 提供测量像素值（Base UI 打开时注入）。
- `[data-starting-style]`/`[data-ending-style]` 属性选择器特异性 (0,2,0) 高于 (0,1,0)，将高度归零，给 transition 提供真实起点/终点。
- `transition-duration` 非零 → `getAnimationType()` 返回 `css-transition` 模式，Base UI 完整走测量→过渡→卸载流程。
- `data-slot='collapsible-content'` 仅命中 Collapsible 包装组件，`accordion.tsx` 用独立的 `data-slot='accordion-content'`，互不影响。

**`src/components/ui/collapsible.tsx`**：移除 `data-closed:animate-collapsible-up data-open:animate-collapsible-down overflow-hidden` 与 `cn('h-(--collapsible-panel-height)')` 内层 div，`<Panel data-slot='collapsible-content' className={className}>` 直接包 `<div>{children}</div>`。

### 2.6 产物验证

`npm run build` 成功后，`dist/assets/index-*.css` 中确认：
- `[data-slot=collapsible-content]` 存在
- `--collapsible-panel-height` 存在
- 旧的 `data-starting-style\:h-0`（Tailwind utility）不再依赖

## 3. `explorer-table-metadata-panel.tsx` DDL 折叠观察报告

- 该文件（309 行）使用 `<CollapsibleTrigger asChild>`，但 Base UI 的 `Collapsible.Trigger` **没有 `asChild` prop**（基于 `useRenderElement`，元素替换用 `render` prop）。tsc 报 `TS2322: Property 'asChild' does not exist on type ...`，属既有错误，不在本次修复范围。
- 折叠逻辑：`open={ddlCollapsed}`（初始 `false`），配合 `{!ddlCollapsed && truncatedDdl && ...}` 在折叠态额外显示 100 字符摘要行；`onOpenChange={setDdlCollapsed}` 直接写 Base UI 的 open 布尔值，`ddlCollapsed` 语义实际为 "isOpen/展开态"，命名易误导但逻辑自洽。
- CollapsibleContent 折叠时 BASE UI 判定 `shouldRender=false` 直接不渲染；收起动画只作用于完整 DDL 区，摘要行在面板外独立显示，视觉无冲突。
- 因复用 `CollapsibleContent`（`data-slot='collapsible-content'`），本次 transition 方案对该处同时生效。
- 建议（不在本次范围）：改为 `<CollapsibleTrigger render={<button .../>}>` 或直接给 Trigger 传 className 消除 tsc 错误。

## 4. 非目标确认

未改动 `EmailAddressesCard`/`PasswordCard`/`SessionsCard`/`DangerZoneCard`/`OrgInfoCard` 逻辑；未引入新动画库。

## 5. 验证结果

- `npm run build`：成功。
- `npm run lint`：0 errors / 48 warnings（与基线持平，无新增）。
- `npx tsc --noEmit`：62 errors 全为既有无关文件（`explorer-table-metadata-panel` asChild、`members-card`、`workspace-card`、`profile-card` 294 行 `setPrimary` 等，均不在本次改动区域）。

## 6. 待运行时验证（需真实 Clerk 会话）

- `useClerkEnvironmentUserSettings()` 的 `console.log` 输出 —— 确认 `__unstable__environment.userSettings` 真实返回结构（`usernameEnabled`、`socialProviderStrategies`）。
- 展开/收起动画平滑（200ms height transition）。
- 前后对比截图/视频。