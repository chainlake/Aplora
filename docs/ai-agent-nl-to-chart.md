# Chainlake AI Agent：自然语言到图表的完整实现

> 深入分析 chainlake-console + chainlake-gateway 的 AI Agent 架构，详解从用户输入自然语言到 Recharts 图表渲染的全过程。

---

## 目录

1. [架构总览](#1-架构总览)
2. [前端组件树与状态管理](#2-前端组件树与状态管理)
3. [后端 Agent 编排引擎](#3-后端-agent-编排引擎)
4. [7 个 Agent 工具详解](#4-7-个-agent-工具详解)
5. [自定义流式传输协议](#5-自定义流式传输协议)
6. [SQL 安全守卫（Guardrails）](#6-sql-安全守卫guardrails)
7. [Chart 资产生命周期](#7-chart-资产生命周期)
8. [完整端到端流程](#8-完整端到端流程)
9. [D1 数据库模型](#9-d1-数据库模型)
10. [API 端点速查](#10-api-端点速查)

---

## 1. 架构总览

```mermaid
graph TB
    subgraph "chainlake-console (Frontend)"
        A[User Input] --> B[AiAgentComposer]
        B --> C[AiAgentView]
        C --> D[Stream Consumer]
        D --> E[AiAgentMessageRow]
        E --> F[AiMarkdown]
        E --> G[AiChartCard]
        D --> H[AiAgentTracePanel]
        D --> I[AiAgentCanvasPanel]
    end

    subgraph "Cloudflare Workers (Backend)"
        J[Gateway API] --> K[agent/identity]
        K --> L[handleAgentStream]
        L --> M[streamAgentReply]
        M --> N[LangChain Agent]
        N --> O{Tools}
        O --> P[list_databases]
        O --> Q[list_tables]
        O --> R[get_table_schema]
        O --> S[get_table_sample]
        O --> T[run_select_query]
        O --> U[render_chart]
        O --> V[get_current_time]
        P --> W[ClickHouse HTTP]
        Q --> W
        R --> W
        S --> W
        T --> W
        U --> W
    end

    subgraph "Storage"
        X[(D1: threads/messages)]
        Y[(D1: queries/charts/tool_calls)]
        Z[(D1: agent_model_invocations)]
    end

    subgraph "AI Gateway"
        AA[Cloudflare AI Gateway]
        AB[DeepSeek / OpenAI]
    end

    D <-->|"POST /api/ai-chat/stream (NDJSON)"| L
    N <-->|"LangChain ChatModel"| AA
    AA --> AB
    L --> X
    L --> Y
    L --> Z

    style A fill:#e1f5fe
    style N fill:#fff3e0
    style W fill:#e8f5e9
    style AB fill:#fce4ec
```

### 核心技术栈

| 层 | 技术 | 版本 |
|----|------|------|
| **前端框架** | React | 19 |
| **状态管理** | TanStack React Query + Zustand | v5 / v5 |
| **流式读取** | ReadableStream `getReader()` (NDJSON) | — |
| **图表渲染** | Recharts | v2 |
| **Markdown 渲染** | react-markdown + remark-gfm | — |
| **后端运行时** | Cloudflare Workers | — |
| **AI 框架** | LangChain v1 (`createAgent`) | ^1 |
| **AI 模型** | ChatDeepSeek / ChatOpenAI | — |
| **AI 网关** | Cloudflare AI Gateway (BYOK) | — |
| **元数据库** | Cloudflare D1 (SQLite) | — |
| **分析数据库** | ClickHouse (HTTP 协议) | — |

---

## 2. 前端组件树与状态管理

### 2.1 双入口设计

AI Agent 有**两个独立的交互入口**：

| 入口 | 路由 | 触发方式 | 能力 |
|------|------|---------|------|
| **完整工作区** | `/p/:projectId/agent` | 侧边栏导航 | 流式对话 + 工具调用追踪 + 图表画布 |
| **侧滑面板** | 任意页面 | Header 按钮 / 编程式 `openWithContext()` | 流式对话（简化版，无工具/图表展示） |

### 2.2 完整工作区组件结构

```mermaid
graph TD
    A[AI Agent 路由] --> B[AiAgentPage]
    B --> C[AiAgentViewPage]
    C --> D{状态判断}
    D -->|无 Thread| E[AiAgentEmptyState]
    D -->|有 Thread| F[Chat Workspace]

    E --> E1[问候语]
    E --> E2[AiAgentComposer 内联]
    E --> E3[Prompt Gallery]

    F --> F1[消息列表 scrollable]
    F1 --> F11[AiAgentMessageRow]
    F11 --> F111[AiMarkdown]
    F11 --> F112[AiAgentMessageRowToolCalls]
    F --> F2[AiAgentComposer 底部固定]
    F --> F3[Workspace Tabs 右侧面板]

    F3 --> F31[Trace Tab]
    F31 --> F311[AiAgentTracePanel]
    F311 --> F3111[TraceRow 每个工具调用]

    F3 --> F32[Canvas Tab]
    F32 --> F321[AiAgentCanvasPanel]
    F321 --> F3211[AiChartCard 每个图表]
    F3211 --> F32111[Recharts 渲染]

    style E fill:#fff3e0
    style F fill:#e3f2fd
    style F32 fill:#e8f5e9
```

### 2.3 状态管理架构

```mermaid
graph LR
    subgraph "TanStack Query (Server State)"
        Q1[agentThreadsQueryOptions]
        Q2[agentThreadQueryOptions]
        Q3[agentToolCallsQueryOptions]
        Q4[agentSessionUsageQueryOptions]
        Q5[agentStatusQueryOptions]
        Q6[agentModelsQueryOptions]
    end

    subgraph "Local React State (ai-agent-view.tsx)"
        L1["threads: AgentThread[]"]
        L2["activeThreadId: string | null"]
        L3["isStreaming: boolean"]
        L4["draft: string"]
        L5["model: string"]
        L6["workspaceTab: trace/canvas"]
    end

    subgraph "Zustand (UI State)"
        Z1["usePushPanelStore"]
        Z1a["activePushPanel: ai_agent | null"]
        Z1b["panelContent: InfobarContent"]
    end

    Q1 --> L1
    Q2 --> L2
    Q3 -->|poll 1.5s during stream| L3
    L3 --> Q3

    Z1a -->|controls slide-out panel| G[AgentPanel]
```

### 2.4 上下文感知的侧滑面板

侧滑面板 (`agent-panel.tsx`) 支持从 Catalog、Explorer、Dashboard 等页面注入上下文：

```typescript
// 各页面调用
openWithContext({
  kind: 'catalog',
  label: 'Catalog table orders.customers',
  refs: ['orders.customers']
});

// 注入到 prompt:
// "[Page context: Catalog table orders.customers] 分析这个表的用户分布"
```

---

## 3. 后端 Agent 编排引擎

### 3.1 入口与认证

```
Cloudflare Worker fetch handler
  → 解析 JWT (Clerk RS256 或 Console HMAC-SHA256)
  → 验证 org_id + user_id
  → route() 分发
  → POST /api/ai-chat/stream → handleAgentStream()
```

### 3.2 Agent 初始化

```mermaid
sequenceDiagram
    participant C as Console
    participant G as Gateway (Worker)
    participant D1 as D1 Database
    participant AG as Cloudflare AI Gateway
    participant LLM as DeepSeek / OpenAI

    C->>G: POST /api/ai-chat/stream
    G->>G: 验证身份 (JWT)
    G->>D1: 查询 agent_threads (验证线程所有权)
    G->>D1: INSERT agent_messages (role='user')
    G->>D1: 查询 ai_shared_models + ai_org_model_settings
    Note over G,D1: resolveGatewayAgentModel()
    G->>G: classifyAgentRequest(message)
    Note over G: smalltalk / capabilities / analysis
    G->>G: createModel(provider)
    Note over G: ChatDeepSeek / ChatOpenAI<br/>temperature=0, maxRetries=0<br/>BYOK: token in cf-aig-authorization
    G->>G: createAgentTools(observer)
    Note over G: 7 tools with Zod schemas
    G->>G: createAgent({ model, tools, systemPrompt })
    Note over G: LangChain ReAct agent<br/>recursionLimit=64
    G-->>C: SSE: { type: 'status', status: 'Inspecting data context…' }
```

### 3.3 请求分类

`classifyAgentRequest()` 将用户输入分为三类：

| 模式 | 触发条件 | 处理方式 | Token 消耗 |
|------|---------|---------|-----------|
| **smalltalk** | 问候/感谢 (中英文) | 直接返回预置回复，无 LLM 调用 | 0 |
| **capabilities** | "help", "你能做什么" 等 | `model.invoke()` 单次调用，无工具 | ~300 |
| **analysis** | 其他所有输入 | 完整 ReAct agent + 7 个工具 | 变化 |

### 3.4 模型选择 (`resolveGatewayAgentModel()`)

```mermaid
graph TD
    A[查询 D1: ai_shared_models<br/>WHERE enabled=1] --> B{org 层有默认模型？}
    B -->|是| C[使用 org 默认模型]
    B -->|否| D{平台有默认模型？}
    D -->|是| E[使用平台默认模型]
    D -->|否| F[使用第一个可用模型]
    C --> G[返回 GatewayAgentModel]
    E --> G
    F --> G
    G --> H{provider 类型？}
    H -->|deepseek| I["ChatDeepSeek via gateway.ai.cloudflare.com/.../deepseek"]
    H -->|openai| J["ChatDeepSeek via gateway.ai.cloudflare.com/.../openai"]
    H -->|custom-*| K["ChatOpenAI via gateway.ai.cloudflare.com/.../custom-provider/v1"]
    H -->|opencode-go| L["ChatOpenAI via gateway.ai.cloudflare.com/.../opencode-go/zen/go/v1"]

    style C fill:#e8f5e9
    style E fill:#fff3e0
    style F fill:#ffebee
```

关键配置：
- **temperature: 0** — 确定性输出
- **maxRetries: 0** — 不在 LangChain 层做 HTTP 重试
- **BYOK 模式**: 用户 API key 放在 `cf-aig-authorization` header，Cloudflare AI Gateway 自动转发给上游 provider

### 3.5 System Prompt

文件: `src/agents/profiles.ts`，核心指令：

```
你是 Chainlake 的通用数据分析 Agent。不绑定特定行业（电信、金融、销售等）。

规则：
1. 做出事实性断言前，先检查元数据并执行只读查询
2. 引用你使用的 SQL，区分观察结果和假设
3. 需要可视化时，必须调用 render_chart 工具
4. 不能在用户可见文本中写 DSML/XML/伪工具调用标记
5. 回答使用纯文本和 Markdown。禁止用 emoji 作为列表符号或标题
6. 不使用相同参数重复调用工具。最多 12 次工具调用（含 1 次错误重试）
7. 如果数据和工具无法回答，明确说明这一点而非继续探测
```

---

## 4. 7 个 Agent 工具详解

### 4.1 工具包装器 (`createTool`)

每个工具调用经过统一的审计管道：

```mermaid
sequenceDiagram
    participant A as LangChain Agent
    participant T as createTool Wrapper
    participant D1 as D1 Database
    participant CH as ClickHouse
    participant C as Console (SSE)

    A->>T: 调用工具(name, args)
    T->>C: SSE: { type: 'tool-call', tool, args }
    T->>D1: INSERT tool_calls (status='running')
    alt tool 是 run_select_query 或 render_chart
        T->>D1: INSERT queries (status='running')
    end
    T->>CH: 执行实际逻辑
    CH-->>T: 返回结果
    alt SQL 工具
        T->>D1: UPDATE queries (status='success', result_schema, result_sample)
    end
    alt render_chart 成功
        T->>D1: INSERT charts (config_json = 完整 ChartSpec)
    end
    T->>D1: UPDATE tool_calls (status='success', summary, duration)
    T->>C: SSE: { type: 'tool-complete', tool, result }
    alt render_chart
        T->>C: SSE: { type: 'chart-data', chartSpec }
    end
```

### 4.2 工具列表与 Zod Schema

| # | 工具名 | 用途 | 参数 Schema | 查询限制 |
|---|--------|------|------------|---------|
| 1 | `list_databases` | 列出所有分析数据库 | `z.object({})` | `WHERE name NOT IN ('information_schema', ...)` |
| 2 | `list_tables` | 列出数据库的表和视图 | `{ database: z.string() }` | 单引号转义防注入 |
| 3 | `get_table_schema` | 查看表结构、列注释 | `{ database: z.string(), table: z.string() }` | 标识符正则校验 `^[A-Za-z_]...` |
| 4 | `get_table_sample` | 读取最多 10 行样本数据 | `{ database: z.string(), table: z.string() }` | `LIMIT 10` + 标识符校验 |
| 5 | `run_select_query` | 执行只读 SELECT 查询 | `{ sql: z.string() }` | `governedReadOnlySql(sql, 100, ...)` |
| 6 | `render_chart` | 执行查询并返回图表规格 | `{ sql, chartType, title?, xAxis, yAxis }` | `governedReadOnlySql(sql, 500, ...)` |
| 7 | `get_current_time` | 获取当前 UTC 时间 | `z.object({})` | 纯 JS，无 SQL |

### 4.3 `render_chart` 工具详解

```typescript
// Zod Schema
z.object({
  sql: z.string(),
  chartType: z.enum(['bar', 'line', 'area', 'pie', 'donut', 'scatter']),
  title: z.string().optional(),
  xAxis: z.string(),
  yAxis: z.union([z.string(), z.array(z.string())])
})

// 执行流程:
// 1. governedReadOnlySql(sql, 500, 'chainlake_chart_query')
//    → 包装成: SELECT * FROM ({sql}) AS chainlake_chart_query LIMIT 500
//              SETTINGS max_execution_time=30, max_bytes_to_read=1073741824
// 2. ClickHouse 执行
// 3. 提取结果 columns + rows
// 4. INSERT INTO charts (chart_type, config_json, title, source='ai_agent_session')
// 5. 返回 ChartSpec + chartId + queryId
```

---

## 5. 自定义流式传输协议

### 5.1 协议对比

| 特性 | 标准 SSE | Chainlake NDJSON-over-HTTP |
|------|---------|--------------------------|
| **请求方法** | GET only (EventSource) | **POST** (支持 JSON body) |
| **取消支持** | `EventSource.close()` | **AbortController** + `reader.cancel()` |
| **帧格式** | `event:\ndata:\n\n` | `data: {JSON}\n\n` |
| **解析方式** | 浏览器 `EventSource` API | **ReadableStream.getReader()** 手动解析 |
| **进度事件** | 无 | `tool-call`, `tool-complete`, `chart-data`, `text-delta` |

### 5.2 事件类型定义

```typescript
type AgentStreamDelta =
  | { type: 'status'; status: string }                         // 状态更新
  | { type: 'tool-call'; tool: string; args: Record<string, unknown> }  // 工具调用开始
  | { type: 'tool-complete'; tool: string; result: unknown }   // 工具调用完成
  | { type: 'chart-data'; chartSpec: AgentChartSpec }          // 图表规格
  | { type: 'text-delta'; text: string }                       // 文本 token
  | { type: 'usage'; usage: { inputTokens; outputTokens; totalTokens } }  // Token 用量
  | { type: 'done' }                                           // 流结束
  | { type: 'error'; error: string; retryable: boolean };      // 错误
```

### 5.3 前端流解析实现

```typescript
// src/features/ai-agent/utils/api.ts
async function* streamAgentMessage(projectId, threadId, prompt, messages, model, signal) {
  const response = await gatewayFetch('/api/ai-chat/stream', {
    method: 'POST',
    body: JSON.stringify({ threadId, message: prompt, messages, modelId: model, projectId }),
    signal,  // AbortController signal
  });

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const chunks = buffer.split('\n\n');
    buffer = chunks.pop() || '';  // 最后不完整 chunk 保留

    for (const chunk of chunks) {
      const lines = chunk.split('\n');
      const dataLines = lines
        .filter(l => l.startsWith('data: '))
        .map(l => l.slice(6));

      if (dataLines.length > 0) {
        const delta = JSON.parse(dataLines.join('\n')) as AgentStreamDelta;
        if (delta.type === 'done') return;
        yield delta;
      }
    }
  }
}
```

### 5.4 流事件时序

```mermaid
sequenceDiagram
    participant U as User
    participant C as Console
    participant G as Gateway
    participant A as LangChain Agent
    participant D as ClickHouse

    U->>C: "Show bar chart of daily sales"
    C->>G: POST /api/ai-chat/stream

    G-->>C: SSE: { status: 'Inspecting data context…' }

    Note over A: Agent decides what to do

    A->>G: 调用 list_tables("analytics")
    G-->>C: SSE: { tool-call: { tool: 'list_tables', args: { database: 'analytics' } } }
    G->>D: SELECT name FROM system.tables WHERE database='analytics'
    D-->>G: [{ name: 'sales' }, { name: 'customers' }]
    G-->>C: SSE: { tool-complete: { tool: 'list_tables', result: [...] } }

    A->>G: 调用 get_table_schema("analytics", "sales")
    G-->>C: SSE: { tool-call: { tool: 'get_table_schema', ... } }
    G->>D: DESCRIBE TABLE analytics.sales
    D-->>G: [{ name: 'date', type: 'Date' }, { name: 'revenue', type: 'Float64' }]
    G-->>C: SSE: { tool-complete: { tool: 'get_table_schema', result: [...] } }

    A->>G: 调用 run_select_query("SELECT date, sum(revenue) FROM sales GROUP BY date ORDER BY date")
    G-->>C: SSE: { tool-call: { tool: 'run_select_query', args: { sql: '...' } } }
    G->>D: governedReadOnlySql(sql, 100, 'chainlake_agent_query')
    D-->>G: [{ date: '2026-01-01', revenue: 1234 }, ...]
    G-->>C: SSE: { tool-complete: { tool: 'run_select_query', result: [...] } }

    A->>G: 调用 render_chart(sql, bar, "Daily Sales", date, revenue)
    G-->>C: SSE: { tool-call: { tool: 'render_chart', args: { ... } } }
    G->>D: governedReadOnlySql(sql, 500, 'chainlake_chart_query')
    D-->>G: [{ date: '2026-01-01', revenue: 1234 }, ...]
    G->>G: INSERT INTO charts (chart_type='bar', config_json=...)
    G-->>C: SSE: { tool-complete: { tool: 'render_chart', result: { chartId: 'ch_001', ... } } }
    G-->>C: SSE: { chart-data: { chartSpec: { ... } } }

    Note over A: Agent 生成最终回复

    G-->>C: SSE: { text-delta: { text: "Here's the daily sales chart...\n\n..." } }
    G-->>C: SSE: { usage: { inputTokens: 3420, outputTokens: 890, totalTokens: 4310 } }
    G-->>C: SSE: { done: null }

    Note over C: Recharts 渲染图表
```

---

## 6. SQL 安全守卫（Guardrails）

### 6.1 双层防线

```mermaid
flowchart TD
    A[LLM 生成的 SQL] --> B{Layer 1: readOnlySql}
    B --> C[trim + 去尾部 semicolon]
    C --> D{以 SELECT 或 WITH 开头？}
    D -->|否| E
    D -->|是| F{包含 semicolon？}
    F -->|是| E
    F -->|否| G
    G --> H{Layer 2: governedReadOnlySql}
    H --> I[追加 ClickHouse SETTINGS]
    I --> J
    J --> K

    E["❌ 拒绝执行"]
    G["包装: SELECT * FROM (subquery) AS alias LIMIT maxRows"]
    J["SETTINGS: max_execution_time=30s, max_bytes_to_read=1GB"]
    K["✅ 安全 SQL，送 ClickHouse 执行"]

    style E fill:#ffcdd2
    style K fill:#c8e6c9
```

### 6.2 标识符防护

```typescript
// 表名/列名用作 SQL 标识符时
function identifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error('Invalid ClickHouse identifier.');
  }
  return `\`${value}\``;  // 反引号包裹
}
// DESCRIBE TABLE `analytics`.`sales`

// 字符串值用作 WHERE 条件时
// SELECT ... WHERE database = 'analytics'    (单引号转义: replace(/'/g, "''"))
```

### 6.3 资源配置限制

| 参数 | Agent 查询 | Chart 查询 | 说明 |
|------|----------|-----------|------|
| `maxRows` | 100 | 500 | LIMIT 行数 |
| `maxExecutionTime` | 30s | 30s | ClickHouse `max_execution_time` |
| `maxBytes` | 1 GB | 1 GB | ClickHouse `max_bytes_to_read` |

---

## 7. Chart 资产生命周期

```mermaid
stateDiagram-v2
    [*] --> Created: render_chart 工具调用
    Created --> Stored: INSERT INTO charts<br/>(chart_type, config_json, title)
    Stored --> Rendered: Console 收到 chart-data SSE
    Rendered --> CanvasTab: 显示在 Canvas Workspace Tab
    CanvasTab --> Saved: 用户点击 "Save" → POST /api/charts/:id/save_to_dashboard
    Saved --> DashboardTile: INSERT INTO dashboard_charts<br/>+ dashboard_chart_assets
    DashboardTile --> Refreshed: 用户点击 "Refresh" → 重新查询
    Saved --> Referenced: 其他 Dashboard 引用
    Referenced --> [*]

    Created --> Failed: SQL 执行失败 / 校验失败
    Failed --> [*]
```

### ChartSpec 数据结构

```typescript
interface AgentChartSpec {
  id?: string;               // chart UUID (DB 分配)
  queryId?: string;          // 关联的 query UUID
  chartType: string;         // 'bar' | 'line' | 'area' | 'pie' | 'donut' | 'scatter'
  title?: string;            // 图表标题
  columns?: Array<{ name: string; type: string }>;  // ClickHouse 返回的列元数据
  rows?: Record<string, unknown>[];                  // ClickHouse 返回的数据行
  xAxis: string;             // X 轴列名
  yAxis: string | string[];  // Y 轴列名（可以是多个）
  colorScheme?: string;      // 'default' | 'ocean' | 'sunset' | 'forest'
  sourceSql?: string;        // 生成此图表的 SQL
  refreshedAt?: string;      // ISO 时间戳
}
```

### Chart 到 Dashboard 的存储

```mermaid
graph LR
    subgraph "D1 Tables"
        A[charts]
        B[queries]
        C[dashboard_charts]
        D[dashboard_chart_assets]
        E[dashboards]
    end

    A -->|query_id| B
    C -->|dashboard_id| E
    D -->|chart_id| A
    D -->|dashboard_chart_id| C

    style A fill:#e3f2fd
    style C fill:#fff3e0
```

---

## 8. 完整端到端流程

```mermaid
sequenceDiagram
    actor User
    participant Console as Console (React)
    participant GW as Gateway (Worker)
    participant D1 as D1 (SQLite)
    participant AG as AI Gateway
    participant LLM as LLM (DeepSeek)
    participant CH as ClickHouse

    User->>Console: 输入: "Show bar chart of daily sales for last week"

    rect rgb(240, 248, 255)
        Note over Console: 前端处理
        Console->>Console: AiAgentComposer 捕获输入
        Console->>Console: handleSendMessage(draft)
        Console->>Console: 乐观创建线程 + 用户消息
        Console->>GW: POST /api/ai-chat/stream<br/>{threadId, message, messages[], modelId, projectId}
    end

    rect rgb(255, 243, 224)
        Note over GW: 后端处理
        GW->>D1: SELECT agent_threads WHERE id=?
        GW->>D1: INSERT agent_messages (role='user')
        GW->>D1: resolveGatewayAgentModel() → DeepSeek
        GW->>GW: classifyAgentRequest() → 'analysis'
        GW->>GW: createModel() → ChatDeepSeek via AG
        GW->>GW: createAgentTools() → 7 tools
        GW->>GW: createAgent({ model, tools, systemPrompt })
    end

    GW-->>Console: SSE: { status: 'Inspecting data context…' }

    rect rgb(232, 245, 233)
        Note over GW,CH: Agent ReAct Loop
        GW->>AG: Agent 决策
        AG->>LLM: ChatDeepSeek.invoke([system, user, ...history])
        LLM-->>AG: { tool_calls: [{ name: 'list_tables', args: { database: 'analytics' } }] }
        AG-->>GW: 调用 list_tables

        GW-->>Console: SSE: { tool-call: { tool: 'list_tables' } }
        GW->>D1: INSERT tool_calls (status='running')
        GW->>CH: SELECT name FROM system.tables WHERE database='analytics'
        CH-->>GW: [{ name: 'sales' }, { name: 'customers' }]
        GW->>D1: UPDATE tool_calls (status='success')
        GW-->>Console: SSE: { tool-complete: { tool: 'list_tables', result: [...] } }
    end

    rect rgb(232, 245, 233)
        Note over GW,CH: Agent 检查 schema + 样本 + 查询
        GW->>AG: 继续 ReAct
        AG->>LLM: Agent 状态 + 工具结果
        LLM-->>AG: 调用 get_table_schema

        GW->>CH: DESCRIBE TABLE `analytics`.`sales`
        CH-->>GW: [{ name: 'date', type: 'Date' }, { name: 'revenue', type: 'Float64' }]
        GW-->>Console: SSE: { tool-call → tool-complete }

        AG->>LLM: Agent 状态 + schema
        LLM-->>AG: 调用 run_select_query

        GW->>CH: governedReadOnlySql("SELECT date, sum(revenue) ...", 100)
        CH-->>GW: [{ date: '...', revenue: 1234 }, ...]
        GW->>D1: INSERT queries + UPDATE (schema + sample)
        GW-->>Console: SSE: { tool-call → tool-complete }
    end

    rect rgb(252, 228, 236)
        Note over GW: Chart 生成
        AG->>LLM: Agent 状态 + 查询结果
        LLM-->>AG: 调用 render_chart

        GW->>CH: governedReadOnlySql("SELECT date, sum(revenue) ...", 500)
        CH-->>GW: [{ date: '...', revenue: 1234 }, ...]
        GW->>D1: INSERT charts (chart_type='bar', config_json=ChartSpec)
        GW-->>Console: SSE: { tool-complete: { chartId: 'ch_001', ... } }
        GW-->>Console: SSE: { chart-data: { chartSpec: { ... } } }
    end

    rect rgb(234, 236, 111)
        Note over GW: 最终回复
        AG->>LLM: Agent 最终状态
        LLM-->>AG: { content: "Here's the daily sales bar chart. ..." }
        GW->>GW: normalizeAgentPresentation() → strip emojis
        GW-->>Console: SSE: { text-delta: { text: "Here's the..." } }
        GW->>D1: INSERT agent_messages (role='assistant', chart_specs_json, tool_calls_json)
        GW->>D1: UPDATE agent_threads SET updated_at
        GW->>D1: INSERT agent_model_invocations (tokens, cost)
        GW-->>Console: SSE: { usage: { inputTokens, outputTokens } }
        GW-->>Console: SSE: { done: null }
    end

    rect rgb(240, 248, 255)
        Note over Console: 前端渲染
        Console->>Console: streamConsumer 解析所有 delta
        Console->>Console: 更新 message.content + toolCalls + chartSpecs
        Console->>Console: AiMarkdown 渲染文本
        Console->>Console: AiChartCard (Recharts) 渲染图表
        Console->>Console: AiAgentTracePanel 显示工具调用
        Console-->>User: 💬 文本回复 + 📊 柱状图
    end
```

---

## 9. D1 数据库模型

```mermaid
erDiagram
    agent_threads ||--o{ agent_messages : "thread_id"
    agent_threads ||--o{ tool_calls : "session_id"
    agent_threads ||--o{ agent_model_invocations : "session_id"
    agent_messages ||--o{ queries : "session_id"
    tool_calls ||--o| queries : "linked_query_id"
    tool_calls ||--o| charts : "linked_chart_id"
    queries ||--o| charts : "query_id"
    charts ||--o{ dashboard_chart_assets : "chart_id"
    dashboards ||--o{ dashboard_charts : "dashboard_id"
    dashboard_charts ||--o{ dashboard_chart_assets : "dashboard_chart_id"

    agent_threads {
        text id PK
        text org_id
        text user_id
        text title
        text project_id
        text created_at
        text updated_at
    }

    agent_messages {
        text id PK
        text thread_id FK
        text role "user | assistant"
        text content
        text chart_specs_json
        text tool_calls_json
        text created_at
    }

    queries {
        text id PK
        text org_id
        text project_id
        text sql_text
        text source "ai_agent | data_explorer | dashboard_refresh"
        text session_id FK
        text status "running | success | failed | timeout"
        integer row_count
        integer duration_ms
        text result_schema_json
        text result_sample_json
        text created_at
    }

    charts {
        text id PK
        text org_id
        text project_id
        text query_id FK
        text chart_type "bar | line | area | pie | donut | scatter"
        text config_json
        text title
        text source "ai_agent_session | dashboard_manual"
        text created_at
    }

    tool_calls {
        text id PK
        text org_id
        text session_id FK
        text tool_name
        text input_params_json
        text output_summary
        text linked_query_id FK
        text linked_chart_id FK
        text status "pending | running | success | failed"
        integer duration_ms
    }

    agent_model_invocations {
        text id PK
        text org_id
        text session_id FK
        text provider
        text model_id
        integer input_tokens
        integer output_tokens
        integer total_tokens
        real cost_usd
    }
```

---

## 10. API 端点速查

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/api/ai-chat/status` | 检查 AI 是否启用 |
| `GET` | `/api/ai-chat/models` | 列出组织可用的 AI 模型 |
| `GET` | `/api/ai-chat/threads` | 列出对话线程 |
| `POST` | `/api/ai-chat/threads` | 创建新对话线程 |
| `GET` | `/api/ai-chat/threads/:id` | 获取线程 + 所有消息（含 chartSpecs, toolCalls） |
| `PATCH` | `/api/ai-chat/threads/:id` | 重命名线程 |
| `DELETE` | `/api/ai-chat/threads/:id` | 删除线程（级联删除 messages/tool_calls/invocations） |
| **`POST`** | **`/api/ai-chat/stream`** | **主流式端点** |
| `GET` | `/api/agent/sessions/:id/tool_calls` | 列出线程中所有工具调用 |
| `GET` | `/api/agent/sessions/:id/usage` | 聚合 Token 用量和费用 |
| `GET` | `/api/queries/:id` | 获取查询资详情 |
| `POST` | `/api/queries/:id/rerun_in_editor` | 获取查询 SQL 上下文（用于 Explorer 重跑） |
| `GET` | `/api/charts/:id` | 获取 Chart 资产 |
| `POST` | `/api/charts/:id/save_to_dashboard` | 保存 Chart 到 Dashboard |

---

## 关键设计决策总结

| 决策 | 实现 | 原因 |
|------|------|------|
| **NDJSON 而非 SSE** | ReadableStream + `\n\n` 分隔 | 支持 POST 请求 + AbortController |
| **temperature=0** | 确定性输出 | AI Agent 需要可重复的分析结果 |
| **maxRetries=0** | 不在 LangChain 层重试 | 工具调用失败由 Agent 自己决定是否重试（最多 1 次） |
| **BYOK 模式** | API key 在 `cf-aig-authorization` | 用户密钥不经过 Worker 代码 |
| **SQL 子查询包装** | `SELECT * FROM (sql) AS alias LIMIT N` | 防止 LLM 注入 LIMIT 绕过 |
| **标识符 vs 值防护** | 正则校验 `^[A-Za-z_]...` vs 单引号转义 | 不同上下文使用不同策略 |
| **emoji 过滤** | `normalizeAgentPresentation()` | 确保分析报告专业 |
| **双界面共享流** | `AiAgentView` + `AgentPanel` 共用 `streamAgentMessage()` | 代码复用 |
| **Canvas Tab 分离** | 图表渲染在右侧面板而非内联 | 对话流不被打断，图表可集中浏览 |
| **乐观 UI** | thread/message 先插入本地状态再 API 调用 | 即时反馈 |

---

*分析时间: 2026-07-31*
*分析范围: ~/repos/chainlake-console/src/features/ai-agent/, ~/repos/chainlake-gateway/src/agents/, ~/repos/chainlake-gateway/src/api/agent.ts*
