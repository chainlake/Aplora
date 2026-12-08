# SLayer 集成 Phase 0 决策纪要（2026-11-04，用户已确认）

> 范围：SLayer 集成 / Data Model 改造 / 刷新机制三项工作的前置决策。
> 依据：`~/repos/slayer`（v1.6.0）命名约束实测、网关 `ctx.orgId` 形态核实。
> 后续 Phase 1–4 的实施必须遵守以下三条，变更需重新评审。

## D0-1 术语映射：统一叫"度量"，类型徽标区分

- 控制台 Data Model 页与 Agent prompt 统一口径：**一切可查询量都叫"度量"**。
- 用类型徽标区分两种来源：
  - `simple` —— ChainLake 现有 metric（单列单聚合：sum/count/avg/min/max/count_distinct），是 SLayer 公式的特例；
  - `formula` —— SLayer `ModelMeasure`（ratio、time_shift、跨列运算等表达式）。
- Agent prompt 内统一用 `measure` 指代可查询量，不再混用 metric/measure 指同一东西。
- i18n：`度量` / `Measure`；徽标文案 `聚合` / `公式`（zh），`Simple` / `Formula`（en）。

## D0-2 租户隔离命名：`org_` 前缀 + 清洗，fail-closed

背景约束（实测）：
- SLayer 名称禁字符：`.`（规范实体分隔符）、`:`（保留）、`/`、`\`、NUL；`__slayer_` 前缀保留；大小写不敏感判重。
- 网关身份的 org 字段可能是合成个人命名空间（如 `user:<sub>`，含冒号），**必须用真实 org**：`organizationId ?? orgId`。

规范：
- SLayer datasource 名：`org_<sanitizedOrg>__<alias>`，其中 `<alias>` 为 ChainLake `data_connections` 别名清洗后产物；
- SLayer model 名：`org_<sanitizedOrg>__<modelName>`，其中 `<modelName>` 为 ChainLake `semantic_models.name` 清洗后产物；
- 清洗规则：`[^A-Za-z0-9_]` → `_`；首字符非字母/下划线时前补 `_`；结果为空则拒绝创建；
- 网关校验正则（BFF 转发前强制）：`^org_[A-Za-z0-9_]+__[A-Za-z_][A-Za-z0-9_]*$`，不匹配直接 400，不透传 sidecar；
- 碰撞语义：依赖 SLayer 大小写不敏感判重，冲突即 loudly 报错（fail-closed），绝不静默串户；
- 个人命名空间（`user:<sub>`）同样经清洗进前缀，不单独建隔离维度——个人数据归属其默认 org。

## D0-3 版本钉死：1.5.0 tag + digest，手动升级

- sidecar 镜像钉死官方 SLayer 镜像 `1.5.0` **tag + digest 双钉死**（infra 仓记录 digest）。
- **修正记录（2026-11-04，Phase 1 实测）**：原定 1.6.0 无 PyPI release/tag（仓库 HEAD 仅是 1.6.0-dev，最新 tag 为 v1.5.0），故首版钉 1.5.0；v1.5.0 已含 Phase 1 所需全部接口（`POST /query{dry_run}`、`POST /search|inspect`、`POST /validate-models|recommend-root-model`），1.6.0-dev 增量仅为引擎客户端重构，不阻塞。待上游切出 1.6.0 tag 即走升级流程 bump。
- 网关加契约断言：`dry_run` 返回形状回归测试（Phase 2 单测覆盖），升级 SLayer 即跑。
- 升级流程：手动 bump（tag+digest 同步更新）→ 契约测试 → 内部 org 灰度 → 全量；不做自动跟随 latest。
- 复核节奏：每季度检查一次上游 release，有安全 fix 即走紧急 bump。

## Phase 0 退出标准

- [x] D0-1 / D0-2 / D0-3 用户确认（2026-11-04）
- [ ] Phase 1 可据此开工：infra 侧镜像坐标与命名、网关侧校验正则、控制台侧徽标文案均已冻结

## Phase 1 实施备注（2026-11-04）

- **Bundle compile**：本地 `~/repos/slayer` 已实现 `POST /query` 的 `referenced_models`
  （`slayer/api/server.py` → `engine/query_engine.py` → `engine/bundle_builder.py`），
  用于无状态解析 inline root 的 joins；`tests/test_api_server.py` 增加正/负用例。
- **待发布**：尚未构建/推送新镜像，`chainlake-infra/apps/slayer/slayer.yaml` 仍钉在 1.5.0；
  发版后需同步更新 tag+digest，并按 D0-3 跑 gateway 契约测试。
- **验证限制**：本机 CPU 对 duckdb 触发 SIGILL，pytest 全量无法本地运行；已用 standalone
  FastAPI/TestClient 脚本验证 bundle 正例与缺 target 负例，CI 需跑完整 pytest。

## D0-3 修订（2026-11-04）：自定义镜像走内部镜像仓库

- **变更原因**：Phase 1 需要修改 SLayer 源码（`referenced_models` bundle compile），官方
  SLayer 镜像不再满足需求。
- **新构建链**：`chainlake/slayer` 仓库的镜像构建 workflow 使用定制 Dockerfile（源码构建 +
  AVX2-clean launcher）推送到内部镜像仓库，GitOps 按每次 main 构建的 sha tag 固定。
- **infra**：`apps/slayer/slayer.yaml` 改用内部镜像 + 镜像拉取凭据；
  旧的 `ghcr-creds` / PyPI 1.5.0 Dockerfile 已移除。
- **不再使用 tag+digest 双钉死**：sha tag 本身不可变，GitOps 记录实际部署的 sha；
  如需回滚，重跑旧 commit 或把镜像指回旧 sha。
- **CI 前置**：内部仓库需配好镜像仓库地址变量与镜像推送凭据，以及 GitOps 部署
  所需的凭据，否则 workflow 只推镜像、跳过部署并给出 warning。
