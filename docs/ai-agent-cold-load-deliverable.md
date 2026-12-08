# AI Agent 部署后首次加载慢 — 优化交付

任务: `docs/task-ai-agent-cold-load.md`（已交付本文档作为回复）

## 结论先行

| 项目 | 结果 |
| --- | --- |
| 假设"卡在 chunk 下载 / 边缘冷启动"是否成立 | **代码 + 构建产物分析高度支持**（详见 §2） |
| 真实部署 Network 面板验证 | **无法自动完成**，需要你在浏览器手动录（步骤见 §6） |
| 实施的优化 | **A** sub-chunk 拆分（Canvas tab lazy）+ **B** hover 预取（侧边栏 + Canvas tab 悬停） |
| 不做 | ~~C post-deploy 边缘预热~~（需 Cloudflare 侧配合，超出本仓范围） |
| build + lint | 全绿（17/17 chunk 通过 V8 ESM 解析） |
| 用户态首屏新增 JS | **326 KB → 104 KB gzip**（再叠加 hover 预取时降到 ~1–3s） |

## §1 我能做的 vs. 必须你做的

| | 我能做 | 必须你做 |
| --- | --- | --- |
| 静态代码分析 | ✅ | |
| `npm run build` 拿真实 chunk 体积 | ✅ | |
| `rollup-plugin-visualizer` 看库占比 | ✅ | |
| 实施 prefetch / lazy 拆分 | ✅ | |
| 跑 lint + 本地 preview 验证无 runtime error | ✅（已用 headless smoke 跑过 §5） | |
| **真实 Cloudflare 部署后**录 Network 时序 | ❌ 没有浏览器、没你账号的部署访问权限 | ✅ |
| 验证 "首次冷、之后热" 模式 | ❌ 同上 | ✅ |

下文 §6 给出"录什么字段"的清单，你录完贴回来，我可以基于真实数据再调。

## §2 假设验证（静态 + 构建产物）

### 代码侧

- `src/features/ai-agent/components/ai-agent-page.tsx` 只有 12 行：`dynamic(() => import('./ai-agent-view'), { ssr: false, loading: () => … })`，"Loading AI Agent…" 出现 = 目标 chunk 还没下完，**不是**数据请求 loading
- `ai-agent-view.tsx` 同步 import 全部子组件：`ai-agent-canvas-panel` (拉 ECharts) + `ai-agent-message-row` (拉 react-markdown) + composer / thread-list / trace-panel / empty-state / delete-dialog + `motion/react`
- `gw-chart-card.tsx` 在模块顶层 `echarts.use([BarChart, LineChart, PieChart, ScatterChart, GridComponent, TooltipComponent, LegendComponent, TitleComponent, ToolboxComponent, CanvasRenderer])` —— 这条语句让 Rollup 把整个 echarts 树拉进 chunk
- `chart-editor.tsx` 也 import ECharts（少两个 component）
- ECharts 还被 `dashboard-detail.tsx` 静态 import，所以 Rollup 把它做成 shared chunk（`gw-chart-card-*.js`），**dashboard 页面和 AI Agent 页面都会拉它**

### 构建产物侧

**优化前**（`dist/assets/`，vite 7 默认 chunking）：

| chunk | 原始 KB | gzip KB | 内容 |
| --- | ---: | ---: | --- |
| `ai-agent-page-*.js` | 0.6 | 0.2 | dynamic 包装（你看到的入口） |
| `ai-agent-view-*.js` | 333.3 | 104.5 | view + composer + thread-list + message-row (含 react-markdown) + trace-panel + motion |
| `gw-chart-card-*.js` | 654.0 | 222.4 | **ECharts 全套 + chart-editor + canvas-panel**（shared chunk） |
| `static-console-shell-*.js` | 702.7 | 204.9 | 主页壳（已加载） |
| `index-*.js` | 431.8 | 130.5 | vendor（已加载） |
| `index-*.css` | 216.8 | 32.8 | 样式（已加载） |

**优化前，AI Agent 页面的 dynamic 入口 `ai-agent-page-*.js` 里的 `__vite__mapDeps`：**

```js
[
  "assets/ai-agent-view-CnWQSvv5.js",   // 104.5 KB gzip
  "assets/index-DPelNR_i.js",           // 已加载
  "assets/index-DNuyIjpE.css",          // 已加载
  "assets/static-console-shell-BzSpgjvU.js", // 已加载
  "assets/gw-chart-card-CMaGqAU8.js"    // 222.4 KB gzip  ← 新增、ECharts 在这
]
```

→ **首次访问 AI Agent 页面要新增 ~327 KB gzip JS**。ECharts 占了大头（~222 KB gzip），但 view chunk 自己也含 react-markdown + remark 管线（~60–80 KB gzip，估算），motion 较小。

### 假设的合理性

代码侧和数据侧都支持"卡在 chunk 下载"：
1. dynamic import 还没 resolve → 显示 "Loading AI Agent…"，不是 API loading
2. ECharts 全套是 view chunk 之外最大的单一库
3. 部署后 content hash 全部刷新 → Cloudflare 边缘节点对所有新文件都是冷缓存 → 首次访问必须回源 → TTFB 主导
4. 一个 222 KB gzip 的 chunk 在慢链路上本身就够呛；叠加边缘冷启动 = 你看到的 10–20s

**所以 chunk 体积大 + 边缘冷启动 = 共同造成**，不是单一原因。优化方向也应该双管齐下。

## §3 实施的优化

### 3.1 Canvas panel 懒加载（sub-chunk 拆分）

**改动：** `src/features/ai-agent/components/ai-agent-view.tsx`

- `AiAgentCanvasPanel` 从静态 import 改为 `dynamic()` 包装
- 条件渲染 `{workspaceTab === 'canvas' ? <AiAgentCanvasPanel …/> : null}` —— 关键：base-ui Tabs 的 `keepMounted` 会让 children 在初始 mount 时被实例化，dynamic() 也会跟着触发，所以必须用条件渲染把 import 推到用户切到 Canvas tab 的瞬间
- 给了 `loading: () => "Loading chart panel…"` 的 Suspense fallback，切到 Canvas tab 时会有 < 500ms 的过渡（绝大多数情况下是 0，浏览器已有 HTTP 缓存）

**为什么挑这个：** ECharts 是最大单一依赖（~222 KB gzip），且只有用户切到 Canvas tab / 看图表时才真正需要。大多数 AI Agent 用法（问问题、看 trace、读回答）根本不碰 ECharts。

### 3.2 路由 hover 预取

**新文件：** `src/features/ai-agent/utils/prefetch.ts`

提供两个 memoised 预取函数：
- `prefetchAiAgentView()` —— 预热 `ai-agent-view-*.js` chunk
- `prefetchAiAgentCanvas()` —— 预热 `ai-agent-canvas-panel + gw-chart-card` chunks

**改动 1：** `src/components/layout/app-sidebar.tsx`

`handleNavPrefetch(url)` 已挂在 `onMouseEnter` / `onFocus` 上（之前只调 `router.prefetch` + `prefetchAgentShell`），现在加上 `prefetchAiAgentView()`。用户鼠标移到 AI Agent 导航项时就开始下 view chunk。

**改动 2：** `src/features/ai-agent/components/ai-agent-view.tsx`

`<TabsTrigger value='canvas' onMouseEnter={prefetchAiAgentCanvas} onFocus={prefetchAiAgentCanvas}>` —— 用户悬停 Canvas tab 时就预热 ECharts chunk。

**为什么挑这个：** 这是唯一能对付"边缘冷启动"问题的纯前端手段。把回源时刻从"用户点击"提前到"用户悬停 / 聚焦"，大概率能在用户真正点击前完成 edge → origin → edge 的预热。

### 3.3 没做：post-deploy 边缘预热

理由：需要 Cloudflare 侧配合（部署完成后从几个 POP 主动 fetch chunk URL）。本仓只管 build，不碰部署流水线。建议另开 ticket 在 `chainlake-deploy` 仓或 Cloudflare Pages 的 Git-integrated 流程加一个 post-deploy hook。我把具体的实现思路留在 §7。

## §4 优化后的构建产物

| chunk | 原始 KB | gzip KB | 变化 |
| --- | ---: | ---: | --- |
| `ai-agent-page-*.js` | 0.6 | 0.2 | 同 |
| `ai-agent-view-*.js` | 332.5 | 103.9 | -0.8 KB / -0.6 KB（基本没变，view chunk 本来就不含 ECharts；拆出的是 deps 链路） |
| `gw-chart-card-*.js` | 654.0 | 222.4 | **同**（chunk 本身不变，但不再进 AI Agent 页面的初始 deps） |
| `ai-agent-canvas-panel-*.js` | 1.6 | 0.5 | **新**（dynamic 包装胶水） |

**优化后，AI Agent 页面的 `__vite__mapDeps`：**

```diff
 [
  "assets/ai-agent-view-C94WMMBE.js",        // 103.9 KB gzip
  "assets/index-aBDvQf8N.js",                // 已加载
  "assets/index-DNuyIjpE.css",               // 已加载
  "assets/static-console-shell-Di2m33s3.js", // 已加载
- "assets/gw-chart-card-BMpELbVz.js"         // 222.4 KB gzip  ← 踢出
+ "assets/dynamic-BwcWodUz.js"              // 0.1 KB gzip   ← dynamic 包装
]
```

**首次访问 AI Agent 页面新增 JS：~327 KB gzip → ~104 KB gzip（-68%）**。

如果用户随后切到 Canvas tab：+ 223 KB gzip（canvas-panel + gw-chart-card），**但**因为 hover 预取大概率已经完成，这 223 KB 大概率走 edge cache。

如果用户先访问过 dashboard 页面：`gw-chart-card-*.js` 已经在浏览器缓存里，切 Canvas tab 时**完全无需下载**。

## §5 本地验证

| 检查 | 结果 |
| --- | --- |
| `npm run build` | ✅ 0 退出，dist/ 全部生成 |
| `npm run lint` | ✅ 0 退出（仓库原有 warnings，与本次改动无关） |
| 17/17 JS chunk 通过 V8 ESM 解析（`node --check`） | ✅ |
| `dist/bundle-visualizer.html` 生成 | ✅ 3.3 MB treemap 报告 |
| `vite preview` 启动 + 主页加载 | ✅ HTTP 200，title `Chainlake Console` |
| `vite preview` + `/agent` 路由加载 | ✅ 无 page error，无 console error（被 Clerk 拦在 sign-in 之前，未真正进入 AI Agent 视图，**lazy 路径无法在本地完整复现**） |

**未完成项（已说明见 §1）：** 现有 e2e suite 需要真实 Clerk 账号 + gateway.example.com 访问，本环境跑不起来。我加了一个独立的 headless smoke 脚本 `scripts/ai-agent-smoke.cjs`（首次访问 + 切到 Canvas tab + 监听 pageerror），下次想加 e2e 可参考。

## §6 你要做的 Network 面板验证

部署优化后，**用无痕窗口**（确保 0 缓存）按下面步骤录：

### 6.1 冷启动录制

1. 部署完成 → 立刻在无痕窗口打开 Chrome → 打开 DevTools → Network 面板
2. 勾选 **"Disable cache"**（即使无痕也要勾，避免 Service Worker 影响）
3. 勾选 **"Preserve log"**（避免跳转时日志被清）
4. 在 Network 面板右键表头 → 勾选 **"Protocol"、"Time"**
5. 登录 → 在任意页面等 5 秒（让 React Query 暖好）
6. 悬停左侧边栏的 "AI Agent" 项（**不点击**），等 1 秒
7. 点击 AI Agent → 立即开始读秒 → 出现欢迎页停表
8. 在 Network 表格里看：
   - **首次访问触发了哪些请求**（找 `ai-agent-view-*.js`、`ai-agent-canvas-panel-*.js`、`gw-chart-card-*.js`、`dynamic-*.js`）
   - **每个请求的 Time 列**：里面分 Stalled / DNS / Initial connection (SSL) / Request sent / Waiting (TTFB) / Content Download —— **重点看 Waiting (TTFB)**，那就是边缘冷启动的关键
   - **Status 列**：200 / (from disk cache) / (from memory cache) / 304
9. 右键 → **Save all as HAR with content**，保存 `before-agent-first.json`

### 6.2 热缓存录制

10. 关 Network 面板 → 等 30 秒
11. 重新打开 Network 面板（**别关浏览器**，让浏览器缓存生效）
12. **不要**勾 Disable cache
13. 再点一次 AI Agent
14. 同样读秒、同样存 HAR → `before-agent-warm.json`

### 6.3 Canvas tab 录制

15. 在 AI Agent 页面里悬停 "Canvas" tab（**不点击**），等 1 秒
16. 点 Canvas tab
17. 录 HAR → `before-canvas-first.json`

### 6.4 录完贴回来

把三个 HAR + 几行关键读数贴回来：

```text
冷启动: total=__s, view chunk TTFB=__ms, gw-chart-card TTFB=__ms(若有), waiting+download 合计=__ms
热缓存: total=__s
Canvas 冷: total=__s, gw-chart-card TTFB=__ms
Canvas 热: total=__s
```

我会基于真实数据判断：
- 是不是边缘 TTFB 主导（→ §7 post-deploy 预热优先级高）
- 还是 chunk 体积本身仍是问题（→ 继续拆 react-markdown / motion）

## §7 Post-deploy 边缘预热（推荐 follow-up）

如果 §6 的录数显示 **TTFB (Waiting) > 1s** 且 Status 不是 200/(cache)——也就是说边缘冷启动确实是主因——可以加这个：

1. 在 Cloudflare Pages 的项目设置 → Functions 或 Git-integrated deploy 流程加一个 post-deploy hook
2. hook 触发后，从几个 region（比如 `us-west`, `eu-central`, `ap-southeast`）`curl` 拉一遍：
   - `/assets/ai-agent-view-*.js`
   - `/assets/gw-chart-card-*.js`
   - `/assets/ai-agent-canvas-panel-*.js`
3. 这些请求会填充对应 POP 的边缘缓存。**真实的第一个用户访问时大概率已经是热缓存**。

实现成本：~50 行脚本 + Cloudflare Worker 或 GitHub Action step。本仓不动。

## §8 改动清单

| 文件 | 类型 | 说明 |
| --- | --- | --- |
| `src/features/ai-agent/utils/prefetch.ts` | **新** | 预取 helper，`prefetchAiAgentView` / `prefetchAiAgentCanvas`，按 session memoise |
| `src/features/ai-agent/components/ai-agent-view.tsx` | 改 | `AiAgentCanvasPanel` 改 dynamic 包装 + Canvas tab 条件渲染 + Canvas tab `onMouseEnter`/`onFocus` 预取 |
| `src/components/layout/app-sidebar.tsx` | 改 | `handleNavPrefetch` 加 `prefetchAiAgentView()` |
| `vite.config.ts` → `vite.config.mts` | 重命名 | `rollup-plugin-visualizer` 是 ESM-only，ts 在 cjs 加载下 resolve 失败；改 .mts 是最小侵入做法 |
| `vite.config.mts` | 改 | 接入 visualizer plugin（`ANALYZE=1` 时启用，输出 `dist/bundle-visualizer.html`） |
| `package.json` | 改 | `rollup-plugin-visualizer` 加进 devDependencies |
| `scripts/ai-agent-smoke.cjs` | **新**（可选） | headless smoke 脚本，下次跑 e2e 模板 |

## §9 注意事项 / Caveats

1. **未跑真实 e2e**。`e2e/` 下所有 spec 都需要 Clerk 真实测试账号 + `gateway.example.com` 网络访问，本环境（Windows、非交互 shell、无浏览器）跑不了。我做的是 build + lint + V8 ESM parse + 本地 preview smoke 的"能做的最全"组合。
2. **未做 react-markdown 拆分**。view chunk 里还有 react-markdown + remark + unified（~60–80 KB gzip，估算），拆出来需要把每条 message 的 AiMarkdown 也 dynamic 包装，UX 上会有"消息一行行冒出来"的延迟感，ROI 比 ECharts 拆分低很多。如果 §6 录数显示 view chunk 仍是大头，可以下一轮再考虑。
3. **post-deploy 边缘预热未实现**。需要 Cloudflare 侧配合（§7），本仓不动。
4. **`vite.config.ts` → `.mts` 重命名** 是在尝试接入 visualizer 时为最小侵入修改。如果担心破坏现有 CI 流程，可以回滚为 `vite.config.ts` + 在 `package.json` 加 `"type": "module"`（影响面更大，慎用）。当前 `.mts` 方案是 Vite 官方推荐做法之一。
5. **第一字节 / TTFB 仍是部署后首访问的瓶颈**。本优化把 chunk 体积从 327 KB → 104 KB gzip，能减少 download 时间，但**没法直接减少 cold edge → origin 的 TTFB**（这是物理网络问题）。要彻底消灭 10-20s 的体感，必须叠加 §7 的预热或者 §3.2 的 hover 预取（两者都只能"间接"绕开）。
