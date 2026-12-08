# Phase F 交付（规则文件 + CI 门禁）

## AGENTS.md（合并，非覆盖）

- console：追加"Quality gates & agent roles"（测试优先、命令、mock 约定、角色边界、inventory 为准）。
- gateway：追加 Quality gates（colocated bun:test、矩阵测试、E2E_MOCK_LLM 永不生产）。
- connector/infra：新建最小 AGENTS.md（白名单锁、GitOps 不动、变量名约定）。

## CI 分层（只新增 workflow 文件）

| 仓库 | 文件 | 每 PR | 每晚/手动 |
|---|---|---|---|
| console | `.github/workflows/quality-gates.yml` | lint/typecheck/tokens/unit/grounding/P0 E2E(1280)/axe + 失败产物上传 | 全视口 E2E、视觉对比、Lighthouse、评测（待接） |
| gateway | `.github/workflows/quality-gates.yml` | tsc + `bun test` 全量 | —（构建推送仍走原 workflow） |
| connector | `.github/workflows/quality-gates.yml` | whitelist + params（离线子集） | 全量 pytest（待接 testcontainers） |
| infra | — | 不动（GitOps  reconciliations 即门禁） | — |

## 依赖与构建影响

- 新增运行时依赖：0。新增 dev 依赖：1（`@axe-core/playwright`）。
- 新增免安装工具调用：dependency-cruiser / knip / promptfoo（npx，CI 缓存）。
- 对构建时间影响：可忽略（门禁跑在 PR job，与 Pages 部署并行）。
- 决策确认（第 9 节）归档：Storybook 不引入（ui-tooling.md 已有结论）；
  评测 promptfoo；密钥走环境变量；CI 沿现有平台；新检查全 warning 先出基线。
