# Mock LLM 层（测试模式固定流式响应）

## 开启方式

gateway 环境变量：`E2E_MOCK_LLM=1`（**生产永远不设**）。
命中 `/api/ai-chat/stream`（v1 自定义 SSE）或 `/api/ai-chat/stream-v2`
（UIMessage）时直接返回固定流，不调 LiteLLM/connector，不消耗 token。
实现：`chainlake-gateway/src/api/mock-llm.ts`（路由钩子在 `src/index.ts`），
契约测试：`src/api/mock-llm.test.ts`（`bun test`，7 用例全过）。

## 场景触发

prompt 正文里带 token `[mock:<scenario>]`（console 原样下发，无需改协议）：

| token | 内容 |
|---|---|
| `[mock:text]`（默认） | 固定文本：north widget 合计 265.45（1001/1003/1008），来源 sales.csv |
| `[mock:tool]` | 1 次 `query_file` 调用 + 完成 + 同上文本（引用链路） |
| `[mock:tool-error]` | 工具调用失败（`retryable`），UI 应展示重试 |
| `[mock:long]` | ~200 段文本（溢出/虚拟化检查） |
| `[mock:abort]` | 发两段文本后**无终止事件直接断流**（UI 必须收敛，不能无限转圈） |

固定数字与 `e2e/fixtures/` 同源，跨层断言一致。

## 生产隔离保证

- 开关默认关闭；关闭时 `handleMockAgentStream` 返回 503（路由层先判
  `isMockLlmEnabled`，根本到不了 mock）。
- mock 内无 DB 写、无外部 fetch（除 `request.json()` 读 body）。
- gateway `tsc` 保持 13 个 TS2591 基线（无新增），console 侧 `tsc`/lint 无新增。
