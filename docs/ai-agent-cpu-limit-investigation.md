# AI Agent CPU 超限问题排查记录

**状态**：已过时（supserseded）——网关已迁移出 Cloudflare Workers，部署在自有 K8s 集群，不再受 Workers CPU 计费模型约束。本文保留为历史记录：第 1–3 节为 Workers 时期的排查原样归档；第 4 节起为 K8s 现状下的结论更新。

**影响范围**：`chainlake-gateway`（AI Agent 流式对话链路）
**当前结论**：无 per-request CPU 上限；`reasoning_effort` 默认值已恢复为 `'high'`（`model-factory.ts`）； thinking 中断的"静默消失"类症状不再以 Workers 强制终止为原因，控制台侧已补上中断提示 + 重试入口。

---

## TL;DR（K8s 现状）

- **旧现象**（Workers 时期）：复杂多轮请求偶发 `Worker exceeded CPU time limit`，SSE 被平台强制终止，前端静默回到初始态（详见下方第 1–3 节归档）。
- **旧根因**（仅 Workers 成立）：CF Workers Free 计划 10ms/invocation 的请求级累计 CPU 账本 + `reasoning_effort: 'high'` 下每轮数百个 `reasoning_content` chunk 的事件循环开销。
- **现状**：网关跑在 K8s 容器里，没有"单请求 CPU 时间账本"这种东西——上述整套推理链不再适用。`DEFAULT_REASONING_EFFORT` 已改回 `'high'`（但它上面那行 `Keep at 'low'` 的注释是 stale 的，见待办）。
- **残留与转移**：O(N²) 序列化、历史无截断属于真实技术债，在 K8s 下只是常数项开销，不再致命；thinking 中断的排查方向从"平台掐断"转为网络抖动 / Pod 重启驱逐 / OOM / 上游错误；控制台已加中断提示条 + Retry，不再静默。

---

## 1. 问题现象（Workers 时期归档）

开启 Trace 面板的实时 Thinking 展示（流式渲染模型的 `reasoning_content`）之后，观察到：

- 简单问题、少量工具调用的请求正常
- 复杂的多表关联分析、需要多轮工具调用（`list_tables` / `get_table_schema` / `run_select_query` / `render_chart` 等）的请求，有一定概率在 Thinking 生成到一半时**突然中断**——内容说到一半（甚至一个逗号处）戛然而止，Trace 面板停止更新，发送按钮从"运行中"状态直接跳回初始态，**没有任何错误提示**。

用户视角：像是 Agent 自己放弃回答，且完全无法判断发生了什么。

## 2. 根因排查过程（Workers 时期归档，按时间顺序）

### 2.1 排除网络/AI Gateway 超时假设

最初怀疑是 Cloudflare AI Gateway 对上游模型请求的超时限制。通过 Cloudflare Worker 真实错误日志核实，发现记录中带有明确的 `"outcome": "exceededCpu"` 字段，以及一条独立的 `"message": "Worker exceeded CPU time limit."` 异常记录，`cpuTimeMs: 2534`，`wallTimeMs: 56226`。

**结论**：不是网络超时，也不是未捕获的 JS 异常——是 Cloudflare 平台对 Worker 执行的**强制终止**（Error 1102: Worker exceeded resource limits）。这种平台级终止无法被应用层的 `try/catch` 拦截，这正是前端"静默消失、无错误提示"现象的结构性原因。

### 2.2 确认 CPU 消耗来自实时 Thinking 处理链路本身

对比"关闭 Thinking 展示" vs "开启 Thinking 展示"两种场景下的 Cloudflare Worker Metrics（CPU Time / Wall Time / Memory / Request Duration），确认：

- 模型的思考过程发生在**上游 DeepSeek 服务器**，属于网络等待，不计入 Worker 自身的 CPU 时间。
- 真正消耗 CPU 的，是 Worker 自己为了**把上游流式返回的 `reasoning_content` chunk 逐个接收、解析、重新打包成 SSE 事件、转发给前端**所做的处理工作。这条处理链路是开启实时 Thinking 展示后新增的，此前不存在。

### 2.3 第一轮缓解措施（Workers 时期已上线，迁移后已回退）

1. 默认 `reasoning_effort` 从 `high` 降到 `low`（DeepSeek 支持 `low` / `high` / `max` 三档）——减少单轮产出的 chunk 总量。
2. 后端对上游 SSE delta 的处理从"逐 chunk 立即处理"改为"30-50ms 时间窗口内合并批处理"——减少处理批次数。

这两项使触发概率明显下降，但没有从根本上解释"为什么会需要几百上千毫秒甚至更久才撞线"。

### 2.4 排查 O(N²) 序列化假设

**假设**：ReAct 多轮工具调用场景下，DeepSeek 要求每一步的 `reasoning_content` 必须原样回传进下一轮请求（否则影响推理连贯性）。如果处理这个不断增长的历史时，是"每轮全量重新序列化"而非"增量处理"，单轮处理成本会随轮次呈非线性（可能是平方级）增长。

**排查发现**：

- 确认网关代码中的 `reasoningAwareFetch`，以及 LangChain 内部的 `convertMessagesToCompletionsMessageParams`，确实存在**每轮对整个历史消息体做完整 `JSON.parse` / `JSON.stringify`** 的模式，历史体积随轮次增长，属于真实的 O(N²) 序列化开销——**这是一项真实存在的技术债，但后续证实不是本次 CPU 超限事故的主因**。
- 用真实场景数据打点测量（Node.js 基准 + 后续在真实 CF Workers 环境中打点），确认这部分同步序列化操作本身耗时极小（生产量级场景下单轮 < 2ms），远不足以解释观测到的整体 CPU 消耗。
- 附带确认：`AIMessageChunk.concat()`（LangChain 内部逐 chunk 累积状态的实现）每次调用是 O(常数)，不是本次问题的来源；ReAct 循环内层 `history` 数组没有截断/驱逐机制，是可能的后续优化点，但同样不是本次主因。

### 2.5 CF Workers 高精度计时限制

在真实 CF Workers 生产环境中直接打点测量时发现：`performance.now()` 在 CF Workers 里的实际精度被限制在 1ms（Cloudflare 为防范 Spectre 类侧信道攻击对高精度计时器做的安全限制），导致所有亚毫秒级操作的计时差值被截断为 0。这意味着无法在生产环境里直接测出"单个 SSE chunk 的精确处理耗时"，但间接证明了：**所有同步操作本身都在 1ms 以内**，问题不在同步计算量本身。

### 2.6 定位 chunk 数量与 `reasoning_effort` 的强相关性（关键证据）

在真实 CF Workers 环境中采集的诊断数据（结构化 `diag` SSE 事件，记录每轮的 body 体积、`chunks_count` 等）显示：

| 轮次 | `chunks_count` | body 体积 | 结果 |
|------|----------------|-----------|------|
| 1 | 72 | 5.6 KB | 正常 |
| 2 | 67 | 6.6 KB | 正常 |
| 3 | 158 | 8.0 KB | 正常 |
| 4 | 755 | 18.1 KB | 正常（body 体积不大，但 chunk 数量骤增） |
| 5 | — | — | CPU 超限中断 |

第 4 轮的 chunk 数量是第 3 轮的近 5 倍，body 体积却只涨了一倍多——说明这一步 DeepSeek 在 `reasoning_effort: 'high'` 下产出了大量细碎的 thinking token，body 体积（即 O(N²) 序列化的输入规模）并不是驱动 chunk 数量暴涨的因素。

### 2.7 关键认知修正：两次"撞线时的 cpuTimeMs"看似矛盾，实为账本累积规模不同

排查过程中一度出现一个疑点：早期记录的撞线 CPU 时间为 `2534ms`，远超 Cloudflare 官方文档标注的 Free 计划 10ms 上限；而后续一次可控 A/B 测试中，撞线时 CF Workers Metrics 记录的 CPU Time 峰值仅约 `11.32ms`，与文档数值高度吻合。

**澄清**：CF Workers 的 CPU 时间是**整个请求生命周期内单调累积计费**的（从收到请求到响应结束/终止，所有轮次、所有 chunk 处理的 CPU 消耗累加在同一账本里，超过上限即被终止）。

- 早期 `2534ms` 那次记录，发生在**工具调用次数尚无代码层面硬限制、默认思考强度也更高**的阶段，会话可能经历了远超后期典型场景的轮次和 chunk 总量，账本被喂得更饱，才在更晚的时间点撞线。
- 后期 `11.32ms` 那次，是在**工具调用配额已经生效（实质类调用上限 15-18 次）+ `reasoning_effort` 临时调至 `high` 做 A/B 对照**的场景下发生的，账本还没来得及累积到很高量级就已撞线，数值因此与官方文档标注的 10ms 上限高度接近。

两次数值差异不代表平台行为不一致或存在未解释的隐藏机制，而是两次会话的"账本被喂养规模"本质不同，这符合"CPU 时间在请求生命周期内单调累积"这一从排查最初就确认的模型。

---

## 3. 根因结论（Workers 时期归档）

**CF Workers 的 CPU 时间限制（Free 计划 10ms/invocation）是在整个请求生命周期内累积计费的。开启实时 Thinking 展示后，`reasoning_content` 通过 SSE 逐 chunk 流式传输，每个 chunk 在 CF Workers 的 V8 隔离环境中即便同步处理体本身极小（<1ms），也会产生事件循环调度层面的 CPU 开销；`reasoning_effort: 'high'` 会使单轮产出的 chunk 数量骤增（观测到可达 700+ 个/轮），多轮累积后总 CPU 消耗超过 10ms 上限，触发平台强制终止。**

O(N²) 序列化模式确认存在（详见 2.4），是真实的技术债，但生产典型负载下贡献的 CPU 时间在 2ms 量级以内，不是本次事故的主因，留作后续优化项。

---

## 4. K8s 现状：以上结论哪些还成立，哪些作废

网关已通过 Docker 镜像部署到自有 K8s 集群（见内部 GitOps 清单），`wrangler.jsonc` / Workers 运行时不再是 serving 路径。逐条更新：

- **作废**："10ms CPU 账本 → 平台强制终止 → 前端静默"整条因果链。K8s 容器没有按请求累积的 CPU 时间账本，第 3 节的根因结论**仅对 Workers 部署成立**，现已失效。
- **已回退**：`reasoning_effort` 锁定 `low` 的缓解措施已解除，`model-factory.ts` 的 `DEFAULT_REASONING_EFFORT` 回到 `'high'`。注意它上面的注释还写着 `Keep at 'low'`，是 stale 的（见待办）。
- **仍然成立**：O(N²) 序列化（`reasoningAwareFetch` 全量 parse/stringify）、ReAct 内层 `history` 无截断、chunk 批处理窗口——在 K8s 下它们只是常数项开销，不再致命，但依然是真实的技术债；chunk 合并窗口同时减少了 SSE 事件量，对前端渲染也是好事，保留。
- **症状归因转移**：如果现在还看到"话说一半断了"，排查方向是网络抖动 / Pod 重启驱逐 / 容器 OOM / 上游模型错误，而不是"平台掐断"。控制台侧已加中断提示条 + Retry（`AssistantInterruptedNotice`，`thread.aui.tsx`），不再静默——这是独立于后端的改进，无论哪种中断原因都适用。
- **新的权衡**：`reasoning_effort` 的选择从"稳定性约束"变成"成本/延迟 vs 回答质量"的权衡（thinking token 按量计费 + 拉长首字时间），以及各模型自身的强度档位差异（注意 `model-factory.ts` 注释里提到的各家 variant 命名不统一问题）。

## 5. 待办（K8s 现状）

- [ ] 修正 `model-factory.ts` 里 `DEFAULT_REASONING_EFFORT` 上方的 stale 注释（还写着 `Keep at 'low'`，实际值已是 `'high'`）。
- [ ] 确认 K8s 侧 gateway Deployment 的 resource limits（重点是 memory）：长 thinking + 大结果集场景下，内存才是新的硬边界；如有 OOMKilled 案例，复用本文的 diag 思路打点定位。
- [ ] O(N²) 序列化技术债（`reasoningAwareFetch` 每轮全量 parse/stringify）建议在后续迭代中改为增量注入；ReAct 内层 `history` 引入截断/驱逐（外层已有 `.slice(-12)` 及字符预算）。
- [ ] 观察 `reasoning_effort: 'high'` 回归后的线上表现：复杂分析场景的回答完整率、thinking token 成本、TTFT 变化；按需在模型级别做强度分档（简单问答 low、深度分析 high），而不是全局一刀切。

---

## 附录：关键代码位置（K8s 现状）

| 内容 | 位置 |
|------|------|
| ReAct 循环主逻辑、Delta 批处理、工具调用配额 | `chainlake-gateway/src/agents/agent-loop-ai-sdk.ts`（旧 LangChain 路径已退役，`service.ts` 只剩编排/持久化） |
| `DEFAULT_REASONING_EFFORT` 配置（含待修的 stale 注释） | `chainlake-gateway/src/agents/model-factory.ts` |
| `thinking_json` 持久化、历史读出 | `chainlake-gateway/src/agents/service.ts`（`persistAssistantReply`）、`src/api/agent.ts`（`getAgentThread`） |
| 中断提示条 + Retry 入口 | console `src/components/assistant-ui/elements/thread.aui.tsx`（`AssistantInterruptedNotice`） |
| `AGENT_DIAG` 诊断开关 | 环境变量门控，代码保留（排查时可随时开启） |
