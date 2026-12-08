# Phase A 现状勘察报告（只读）

> 日期：2026-10-26。只搭建体系，不修产品 bug、不重构业务代码。
> 覆盖 4 个仓库：`chainlake-console`、`chainlake-gateway`、`chainlake-connector`、`chainlake-infra`。
> `docs/quality/` 此前不存在，本文件为该目录第一份产出。

## 1. 各仓库测试 / lint / 类型 / CI / pre-commit

### 1.1 chainlake-console（Vite + React 19 + React Router 7 SPA，Cloudflare Pages）

- 单元测试：16 个 `*.test.ts`，用 **`node:test` 原生运行**（无 vitest/jest），脚本 `test:unit` 只覆盖 dashboards / sql-editor / ai-agent 三个目录。billing、knowledge、models、organizations、projects、settings、usage、lineage、logs、notifications、overview 均无单元测试。
- E2E：Playwright 已接入（`@playwright/test ^1.62.1`，`e2e/` 下 20 个 spec + `helpers/zitadel-auth.ts`）。但现有 spec 以截图/回归/冒烟为主（`screenshots`、`verify-review-fixes`、`focus-*` 等），**不是按功能清单组织的核心链路用例**；`playwright.config.ts` 只有单项目 chromium / 单视口 1440x900，无多视口、无 trace/screenshot/video 失败保留策略、无 storageState 登录复用（helper 用的是 OIDC stub，不是真实登录）。
- lint：oxlint（`correctness:error / suspicious:warn`）+ oxfmt；`lint:strict`（deny-warnings）存在但非常态。pre-commit 只有 `lint-staged → oxfmt`，**不跑 lint 和类型检查**。
- 类型：`tsc --noEmit`，`strict:true`。
- CI：PR 由 `.github/workflows/quality-gates.yml` 把关（lint、typecheck、token guard、unit tests、P0 E2E）。内部署流程不在本仓库维护。
- 规范文件：`AGENTS.md` + `CLAUDE.md` 已有且较完善（SPA 约束、i18n 门禁、删除确认分级、表单/查询约定）。`i18n-guard.test.ts` 已承担部分门禁职责。
- `docs/quality/`、`docs/audit/`、`.mcp.json`、`.claude/agents/` 均不存在。

### 1.2 chainlake-gateway（Bun + TypeScript，Worker + 常驻容器双入口）

- 测试：`bun:test`，约 234 个 `*.test.ts`（63 处引用 `bun:test`），覆盖 api handlers / agents / permissions / connectors。**是四个仓库中测试最完整的一个**。`tsc --noEmit` 需保持 13 个 TS2591 基线。
- 无 OpenAPI：全仓无 openapi/swagger 生成代码；zod 仅做入参校验。
- lint/format：**均无**（无 eslint/biome/prettier 配置，无 lint 脚本）。
- CI：以后端仓库当前的 workflow 为准（本文件成文时的旧描述已过期）。
- `AGENTS.md` 有；无 `CLAUDE.md`；README 已过期（仍写 Clerk/Worker-first，与 Zitadel + Bun 现状不符）。
- mock：无生产 mock server；测试内用 `mock.module` stub（connector/LiteLLM 均有 stub 先例，可复用思路做测试模式固定流式响应）。

### 1.3 chainlake-connector（Python 3.11 + FastAPI）

- 测试：pytest（`tests/` 4 个文件：connector 参数、explorer metadata、files_parse 主力、fixtures 有 sample.csv/xls/xlsx），多为直接调函数 + stub。**无 testcontainers，无 httpx TestClient e2e**。
- OpenAPI：FastAPI 自动生成（`/docs`、`/openapi.json` 默认即有），是三端中唯一开箱有契约描述的。
- 只读白名单：`/connectors/execute` 有前缀检查（仅 SELECT/WITH/DESCRIBE/SHOW）+ 参数绑定防注入 + DuckDB S3 危险语句正则；但 **`/execute` 无 statement_timeout / 行数上限 / 扫描量统计**（限制只在文件解析与 pinot timeout）。
- 文件解析在 `src/chainlake_connector/files/`：csv/xls/xlsx/pdf/docx/pptx/html 有处理；**png/jpeg 等图片 MIME 不在白名单（直接 400）**——任务背景称"RAG 检索 image 已实现"，落点可能在 gateway 的 vision/OCR 路径（`session-ocr.ts`、`workspace.ts`），Phase C/D 需核实 image 检索的真实链路，**不要默认 connector 支持图片解析**。
- lint/类型：**均无**（无 ruff/mypy/black 配置）。CI 只有构建推送，无 test/lint job。无 `AGENTS.md`。

### 1.4 内部 GitOps 仓库（无 CI 平台）

- 内部部署清单由单独的私有仓库维护；校验靠手工 kubectl + GitOps reconcile。
- 密钥与测试账号注入方式需与内部部署约定，**本仓库不记录任何真实凭据**。
- 无 `AGENTS.md`（等效约束在 `.codex` + README）。

## 2. 前端：路由 / 页面 / 状态 / AI 接入点

- 入口：`src/spa/`（`static-console-app.tsx` 顶层路由 + `static-console-shell.tsx` 全部业务路由，`router.ts` 封装 react-router-dom 7.18）。
- 路由清单：`/auth/*`、`/organizations`、`/projects/new`、`/projects/:id`、`/organizations/:orgId/*`（projects/team/usage/logs/billing/general/security/sso/ai-settings/audit/documents）、`/p/:projectId/*`（overview/agent/sql-editor/dashboards/knowledge/models/settings/charts）、`/account/*`（me/tokens/security/connected-accounts/audit）、`/models/*`、`/notifications`。导航 RBAC 在 `src/config/nav-config.ts`（`access` 字段）。
- `src/features/` 14 个：ai-agent、billing、dashboards、knowledge、lineage、logs、models、notifications、organizations、overview、projects、settings、sql-editor、usage。
- 状态：8 个 zustand stores（`use-active-org`、`primary-nav-store`、`tree-sidebar-store`、`metadata-sidebar-store`、`push-panel-store`、`data-sources-dialog-store`、`dashboard-tree-store`、`explorer-store`）+ React Query（queryOptions + key 工厂）+ nuqs。
- AI 接入：官方默认 `features/ai-agent/aui/use-official-runtime.tsx`（`useChatRuntime + AssistantChatTransport` → gateway `POST /api/ai-chat/stream-v2`，UIMessage 协议）；遗留 `use-gateway-runtime.tsx`（SSE `streamAgentMessage` → v1 `/api/ai-chat/stream`）并存。渲染元素在 `src/components/assistant-ui/`。**双轨流式协议并存是 Architect 审查的重点之一**。
- Gateway client：`src/lib/gateway-client.ts`（自动 `Authorization: Bearer` + `X-Org-Id`），各 feature 有 `api/` 层经它调用。

## 3. 后端：路由 / 鉴权 / 数据流

- gateway 路由全集中在 `src/index.ts:90-473`（if/regex 串联，无框架），约 100+ 端点：org 管理、通知 SSE、profile/MFA、自助、projects/permissions、ai-settings/org-providers/ai-catalog、explorer/query/saved-queries/connectors 透传、data-connections、models/metrics、dashboards、knowledge、home/overview、lineage、usage、agent 双轨（旧 threads + 新 sessions/shares、v1/v2 流、files/workspace/charts/invocations）。
- 鉴权：`browser-identity.ts`（Zitadel JWT RS256 验签 + usergrants 取角色，`org:admin → admin` else member，platform_admin 派生）→ `platform-admin.ts`（platform/org admin 门）→ `mfa-enforcement.ts`（逐 handler 显式调用，非全局管道）。权限模型见 `docs/chainlake-permission-model.md` + `src/permissions/`（can-view/can-mutate/can-promote，fail-closed）。
- connector：gateway 唯一调用方，经 `X-Internal-Token`（connector 不认浏览器 Zitadel token）。
- 数据流（文字图）：

```mermaid
flowchart LR
  User[用户输入 console] --> GW[chainlake-gateway 鉴权/MFA/权限]
  GW --> LiteLLM[LiteLLM 直连租户或代理]
  GW --> CONN[chainlake-connector 只读SQL/文件解析]
  CONN --> DS[数据源/向量检索]
  LiteLLM --> SSE[SSE 流 v1自定义 / v2 UIMessage]
  SSE --> UI[assistant-ui 渲染 + 图表/Trace/Canvas]
```

- 现有设计 token：唯一主题 `src/styles/themes/chainlake.css`（318 行，OKLCH，浅/深两块，注有 WCAG 依据）；`src/spa/styles.css`（Tailwind v4）；`src/components/ui/` 57 个 shadcn 文件（`components.json`: base-nova/zinc/tabular）+ `@base-ui/react` 并存。

## 4. 数据流图

见上节 mermaid。补充：通知走独立 SSE（PG LISTEN）；文件走 `derived/<org>/<slug>` 前缀 + `resultKey` 缓存校验；docling 503 由 gateway backoff 重试。

## 5. 缺口清单（对照任务第 3–7 节）

| 任务项 | 状态 |
|---|---|
| B: Playwright 多视口/trace/失败产物/baseURL 可配置 | 部分有（Playwright 已接入；缺多视口、失败产物策略、storageState） |
| B: Playwright MCP + Chrome DevTools MCP + `.mcp.json` + 文档 | 缺失 |
| B: 登录态复用（真实 Zitadel 测试账号） | 缺失（现有 helper 是 OIDC stub） |
| B: mock LLM 层（固定流式响应，5 种形态） | 缺失（gateway 只有测试内 stub，无测试模式开关） |
| B: 固定 fixtures（pdf/docx/csv/xlsx/png + 只读 DB 种子） | 部分有（connector 有 sample.csv/xls/xlsx；缺 pdf/docx/png、缺 DB 种子、缺来源说明） |
| C: Feature Inventory（md + yaml） | 缺失 |
| D-5.1 E2E 核心链路 P0 | 缺失（现有 spec 是截图/冒烟，非链路断言；无 console-error/失败请求断言约定） |
| D-5.2 探索式遍历提示词 | 缺失 |
| D-5.3 组件/流式交互测试（Vitest/jsdom/MSW） | 缺失（只有 `node:test` 工具函数测试，无组件渲染测试、无 MSW） |
| D-5.4 Storybook/视觉回归选型 + token 约束 lint | 缺失 |
| D-5.5 axe + Lighthouse CI | 缺失（oxlint 仅有 jsx-a11y warn 级别） |
| D-5.6 gateway OpenAPI + Schemathesis + 租户隔离矩阵 | 缺失（无 OpenAPI；隔离逻辑有单测 `can-view/can-promote/integration`，无端到端矩阵） |
| D-5.6 connector pytest + testcontainers + 白名单/超时/扫描量 | 部分有（pytest 有；缺 testcontainers；缺超时/扫描量限制本身——这是产品缺口，只记录） |
| D-5.7 RAG/chatBI 评测集 + 框架选型 | 缺失 |
| D-5.8 dependency-cruiser/madge + knip + TS strict 基线报告 | 缺失（console strict 已开；gateway 有 13 个 TS2591 基线未成报告） |
| E: 六角色定义 + 审计报告/分诊模板 | 缺失 |
| F: AGENTS.md/CLAUDE.md 更新 | 部分有（console 已有，gateway/infra/connector 待补） |
| F: CI 分层门禁 | 缺失（console 无 CI；gateway/connector 只有构建推送；infra 无 CI） |

## 6. 第 9 节决策点的建议方案（请确认）

1. **视觉回归（5.4）**：建议**仅 Playwright 截图对比**（已有 `e2e/screenshots/*.png` 基线和截图 spec，先例现成），不引入 Storybook。理由：console 是 SPA 整页交付，现有截图基线可直接复用；Storybook 需为 57 个 shadcn 组件逐个写 stories，成本高且与"不重构业务代码"冲突。若后续组件级回归需求强烈再议。
2. **RAG 评测框架（5.7）**：建议 **promptfoo**。理由：文件型"问题 + 期望要点 + 引用"评测 promptfoo 的断言（contains/regex/llm-rubric）开箱即用，一条命令出对比报告；Ragas/DeepEval 偏深度语义指标，引入重且需要真实 LLM 常开，与"不消耗真实 token"冲突。版本与配置字段在 Phase D 动手前用 web_search/web_fetch 核实。
3. **测试账号/密钥注入**：建议测试用 Zitadel 账号与 token **经环境变量注入**（与现有 `VITE_ZITADEL_*` 风格一致），变量名在 Phase B 文档中定义；Infisical 只作为可选的团队同步手段，不在仓库写任何真实密钥。具体账号（platform_admin/org:admin/org:member 各一）需你协调准备。
4. **CI 平台与触发频率**：建议沿用现有平台——console 用 Cloudflare Pages 暂不动 + 新增 **GitHub Actions** 做 PR 门禁（console 仓已有 `.github/` 目录无 workflow，加阻力最小）；gateway/connector 在各自仓库加 workflow（lint/type/test jobs）；infra 不动。频率：每 PR 跑 lint/类型/单元/隔离矩阵/mock-E2E/axe；每晚跑全量 E2E + Lighthouse（只记基线）+ 评测集（手动也可触发）。
5. **架构检查阻断级别（5.4、5.8）**：建议全部先 **warning + 输出基线数字**，不阻断。理由：首次基线必然有大量历史违规，直接阻断会卡死正常 PR；跑 1–2 周后再按基线收紧。i18n-guard 这种已有门禁保持不变。
6. **Feature Inventory "待确认"条目**：Phase C 按约定标记后交你确认，不猜测。

## 7. 无法在当前环境验证的事项（预览，Phase B/D 补全步骤）

- 真实 Zitadel 登录（需测试账号 + 可达的 Zitadel）：当前只有 OIDC stub helper。
- 真实 LLM / LiteLLM 连通：E2E 必须走 mock。
- 真实浏览器 headed 运行：以 CI/人工验证为准。
- connector 图片解析：connector 侧 MIME 白名单无图片，image 链路需在 Phase C 核实真实实现位置。

## 8. 下一步（待你确认）

Phase B：Playwright 多视口 + `.mcp.json` + storageState 方案 + mock LLM 方案 + fixtures 清单。确认第 6 节 6 条建议后开始。
