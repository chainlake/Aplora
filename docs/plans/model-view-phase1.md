# Model view — Phase 1 实施拆解（按文件 / 测试 / 验收标准）

> 状态：已按 2026-11-04 用户确认的 8 项默认进入实施准备。
> 配套 mockup：`docs/design/reference/model-view.html`（截图见同目录 `model-view-screenshots/`）。
> 范围：Power BI Model view 的核心闭环——表/查询卡片、列/度量、关系 CRUD、拖拽建关系、属性面板、关系管理、Agent 读写关系、SLayer 跨表查询。
> 非目标：DAX / 计算列、层级 / 透视、自动发现关系（Phase 3）、cardinality 采样验证（Phase 3）、共享布局（Phase 3）、Dashboard 过滤器对 related fields 的自动绑定（Phase 2/3）、390 手机画布编辑（只读列表）。

## 0. 已确认的决策

| # | 决策 | 落地方式 |
|---|---|---|
| 1 | SLayer 增加 `referenced_models` bundle 编译 | 改 `~/repos/slayer`，发版并 bump infra 镜像 |
| 2 | Cross-filter direction 先做元数据 | 存 `cross_filter_direction`；UI 标注“not yet enforced” |
| 3 | Many-to-many 允许 + 警告 | API 接受；对话框和 Agent 描述提示 fan-out |
| 4 | 布局 localStorage 按用户 | key `chainlake:model-canvas:<orgId>`；Auto-arrange 清除 |
| 5 | 术语统一为 Measure | i18n 值改 “Measure / 度量”；API/DB 仍叫 metric |
| 6 | 自动发现关系 Phase 3 | Phase 1 只手动 / Agent 创建 |
| 7 | 移动端只读列表 | <768 渲染模型卡片 + Relationships 列表；编辑走后续 Sheet |
| 8 | displayName → slayerName 映射 | 度量/列保留显示名；查询用映射后的 SLayer 名 |

## 1. 交付顺序与部署顺序

```text
P0  SLayer bundle + 名称映射 + infra bump
 └─ P1  关系表/API + 模型 API 硬化
      └─ P2  SLayer joins / bundle loader / 跨模型 metric 路由
           └─ P3  Agent tools + prompt + trace
                └─ P4  Console canvas + dialogs + mobile fallback
                     └─ P5  Tests / screenshots / docs
```

**部署顺序（必须）：**

1. 构建并推送 SLayer 新版本（如 `1.6.0`），更新 `chainlake-infra/apps/slayer/slayer.yaml` 的 tag+digest，确认 `/health`。
2. 部署 gateway（先保持 `SLAYER_BUNDLE_COMPILE=0`，避免旧 sidecar 拒绝 `referenced_models`；sidecar 就绪后切 `1`）。
3. 部署 console（Cloudflare Pages）。
4. 若 console 先上线而 gateway 还没有 `/api/relationships`：画布降级为“只显示表 + 关系加载失败”的 error banner，不阻塞列表页。

**回滚：**

- Console：隐藏 `/models/canvas` 入口即可，列表/详情不受影响。
- Gateway：关系路由是新增的，回滚到上一版不会破坏 models/metrics；关系表保留。
- SLayer：`SLAYER_BUNDLE_COMPILE=0` 回退到旧编译路径；跨模型查询返回明确 400。
- DB：关系表 additive，无需回滚数据。

---

## 2. 任务清单

### Workstream A — SLayer 前置（P0）

#### A1. `referenced_models` bundle 编译

**文件**
- `~/repos/slayer/slayer/api/server.py`
- `~/repos/slayer/slayer/engine/query_engine.py`
- `~/repos/slayer/slayer/engine/bundle_builder.py`
- `~/repos/slayer/tests/...`（新增 bundle/join 用例）
- `~/repos/slayer/docs/...`（API 文档补 `referenced_models`）

**工作**
1. `QueryRequest` 增加 `referenced_models: list[SlayerModel] | None`。
2. `query()` 在 `SlayerQuery.model_validate` 前 pop 该字段，作为 engine kwarg 传入。
3. `engine.execute(..., referenced_models=...)` → `_execute_pipeline` → `build_resolved_source_bundle(..., extra_models=...)`。
4. `bundle_builder` 把 `extra_models` 合并进 `all_models`，**inline 优先于 storage peer**；保证 root inline model 的 joins 能解析 target。
5. 校验所有 inline models 的 `data_source` 一致；不一致返回 400。

**验收**
- `POST /query` 带 root inline doc（含 `joins`）+ `referenced_models`（target doc）+ `dimensions: ["customers.region"]`，`dry_run: true` 返回带 JOIN 的 SQL。
- 不传 `referenced_models` 且 sidecar 没有 target 时，返回清晰的 join-path 错误，不 panic。
- 编译过程不写 storage（无 `save_model` 调用）。
- 现有不传 `referenced_models` 的请求完全兼容。

**测试**
- SLayer 单测：inline root + inline target + dotted dimension。
- SLayer 单测：root 无 joins、target 有反向 join，仍能解析。
- SLayer 单测：`data_source` 不一致返回 400。
- 现有 query/bundle 测试全绿。

#### A2. bundle 校验接口（建议）

**文件**
- `~/repos/slayer/slayer/api/server.py`
- `~/repos/slayer/slayer/engine/query_engine.py`（或独立 validator）
- `~/repos/slayer/tests/...`

**工作**
- 新增 `POST /models/validate`，body `{ models: [SlayerModel] }`；在内存中做 `validate_for_save` 等价的 join/列/measure 校验，不落盘。
- 返回 `{ ok: boolean, issues: string[] }`。

**验收**
- 合法 bundle → `{ ok: true }`。
- 缺 target / join key 不存在 / measure 名非法 → `ok: false` + 可读 issue。
- 不产生 storage 写入。

**测试**
- 单测覆盖合法、缺 target、非法列、非法 measure name。

#### A3. Infra 版本 bump

**文件**
- `~/repos/chainlake-infra/apps/slayer/slayer.yaml`
- `~/repos/chainlake-console/docs/slayer-phase0-decisions.md`（D0-3 更新）

**工作**
- 构建并推送官方 SLayer 镜像的新版本 tag。
- 更新 tag + digest 双钉死；确认 readiness/liveness。
- 更新 D0-3 的版本记录和升级说明。

**验收**
- Pod Ready；`GET /health` 200。
- Gateway 契约测试通过（`slayer.test.ts` 的 dry_run 形状）。
- 旧版本可回滚（保留上一版 tag/digest）。

#### A4. Gateway SLayer 名称映射

**文件**
- `~/repos/chainlake-gateway/src/agents/slayer-convert.ts`
- `~/repos/chainlake-gateway/src/api/slayer.ts`
- `~/repos/chainlake-gateway/src/agents/slayer-convert.test.ts`
- `~/repos/chainlake-gateway/src/api/slayer.test.ts`

**工作**
1. 新增 `slayerMeasureName(name)` / `slayerColumnName(name)`：
   - `[^A-Za-z0-9_]` → `_`；首字符非字母/下划线补 `_`；空值补 `_`；`__slayer_` 前缀去毒；同名冲突追加 `_2`。
   - measure 名必须满足 SLayer `^[a-zA-Z_]\w*$`。
2. `toSlayerModel` 的 `columns[].name` / `measures[].name` 用映射名；保留 `label` 为显示名（如 SLayer 支持）。
3. `slayer_inspect` / `slayer_search` 返回：
   - `name`（显示名）
   - `slayerName`（查询用名）
   - `path`（dotted path，查询用）
   - `label`（展示用 path）
4. `slayer_query` 的 measures/dimensions/filters：
   - 接受 `slayerName` / `path`；
   - 接受显示名时，映射到 `slayerName`（裸名或 dotted leaf）；
   - 无法映射时返回 400，列出可用名称。

**验收**
- 度量 `Total Revenue` 能生成合法 SLayer document，`slayer_inspect` 同时返回 `Total Revenue` 和 `Total_Revenue`。
- `slayer_query` 用 `Total Revenue` 或 `Total_Revenue` 都能执行。
- 两个度量 sanitize 后同名时，第二个自动 `_2`，不静默覆盖。
- 关系列名同样映射；join_pairs 使用 `slayerName`。

**测试**
- `slayer-convert.test.ts`：空格、点、冒号、数字开头、保留前缀、冲突。
- `slayer.test.ts`：inspect 返回双名；query 双名均可。

---

### Workstream B — Gateway 数据与关系 API

#### B1. 迁移（SQLite + Postgres）

**文件**
- `~/repos/chainlake-gateway/migrations/0060_add_semantic_model_relationships.sql`
- `~/repos/chainlake-gateway/migrations-pg/0001_init.sql`

**工作**
- 新建 `semantic_model_relationships`（字段见 §3.1）。
- 索引：org、source、target、`(org_id, source_model_id, name)` 唯一。
- PG rollup 用 `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`。
- 不加 FK（沿用 semantic_models / metrics 的应用层校验模式）。

**验收**
- SQLite 全量迁移可重复执行；`bun test` 的 migration 套件通过。
- PG `apply-pg-schema.ts` 可重复执行；表/索引存在。
- 旧数据无影响。

**测试**
- `semantic-relationships.test.ts` 在 `:memory:` SQLite 上跑全量 migrations。
- `scripts/verify-migration.ts` / PG adapter 测试通过。

#### B2. 关系 CRUD 模块

**文件**
- `~/repos/chainlake-gateway/src/api/semantic-relationships.ts`（新增）
- `~/repos/chainlake-gateway/src/index.ts`
- `~/repos/chainlake-gateway/src/api/tenant-isolation-matrix.test.ts`

**路由**
```text
GET    /api/relationships?modelId=&includeInactive=true
POST   /api/relationships
GET    /api/relationships/:id
PATCH  /api/relationships/:id
DELETE /api/relationships/:id
```

**响应**
```ts
interface ModelRelationship {
  id: string;
  orgId: string;
  sourceModelId: string;
  sourceModelName: string;
  targetModelId: string;
  targetModelName: string;
  sourceColumns: string[]; // dimension names
  targetColumns: string[];
  cardinality: 'one_to_one' | 'one_to_many' | 'many_to_one' | 'many_to_many';
  crossFilterDirection: 'single' | 'both';
  isActive: boolean;
  joinType: 'left' | 'inner';
  name: string;
  description: string | null;
  source: 'ai_agent' | 'manual';
  canMutate: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}
```

**校验（服务端全部重做）**
1. 两端模型存在、`canView`、同 org；不可见一律 404。
2. source ≠ target。
3. 两端 `data_connection_id` 相同。
4. `sourceColumns.length === targetColumns.length >= 1`。
5. 列名是声明维度（接受 `name` 或物理 `column`，存储逻辑名）。
6. 同一对列组合不重复。
7. 同一对模型只能一条 `is_active=1`；冲突 409 并返回已有 id/name。
8. `name` 合法、唯一、不与同 connection 模型名冲突；缺省自动生成。
9. 写操作要求两端 `canMutateModel` 都为 true。
10. 列表只返回两端都可见的关系。

**验收**
- 创建/列表/详情/更新/删除全通。
- 不可见 target 不出现在列表；直接 GET 返回 404。
- 只读用户 POST/PATCH/DELETE 403。
- 跨 connection、self、重复、active 冲突、非法列、非法 name 均 400/409 且有可读消息。
- `canMutate` 正确反映两端权限。
- 关系创建/更新/删除同时更新两端模型的 `updated_at`。

**测试**
- `semantic-relationships.test.ts`：上述每条规则至少一个用例。
- `tenant-isolation-matrix.test.ts`：`/api/relationships` 归入 `RESOURCE_SCOPED`。

#### B3. 模型 API 硬化

**文件**
- `~/repos/chainlake-gateway/src/api/semantic-models.ts`
- `~/repos/chainlake-gateway/src/api/metrics.ts`（仅共享 helper 时）
- `~/repos/chainlake-gateway/src/api/semantic-models.test.ts`

**工作**
1. 抽出 `listVisibleModelRows(env, ctx)`，返回 row + rp + `canMutate`，供 `listModels` 和关系列表复用，避免 N+1。
2. `ModelResponse` 增加：
   - `canMutate: boolean`
   - `baseTableKind: 'table' | 'query'`（`isPlainTableRef` 派生，不落库）
3. `deleteModel`：
   - metrics 仍阻止删除（现有 checker）；
   - 删除模型前级联删除其作为 source/target 的关系；
   - 返回成功；console 的删除弹窗文案说明关系会一并删除。
4. `updateModel` 维度 guard：
   - 加载该模型的关系；
   - 如果被关系引用的维度被删除/重命名，返回 409，列出关系 id/name 和列名；
   - 不静默删除关系。
5. `ModelSummary` / `ModelDetail` 的 `canMutate` 用于 console 禁用拖拽/编辑/删除。

**验收**
- 删除模型后关系表无残留。
- 删除被 metrics 引用的模型仍 409。
- 删除被关系引用的维度 409；改其他维度成功。
- 列表返回 `canMutate` / `baseTableKind`。

**测试**
- 扩展 `semantic-models.test.ts`：级联、guard、canMutate、baseTableKind。
- `semantic-relationships.test.ts`：删除模型后关系消失。

---

### Workstream C — Gateway SLayer 集成

#### C1. `toSlayerModel` 输出 `joins`

**文件**
- `~/repos/chainlake-gateway/src/agents/slayer-convert.ts`
- `~/repos/chainlake-gateway/src/agents/slayer-convert.test.ts`

**工作**
- 增加 `ChainLakeRelationshipShape`：
  ```ts
  {
    sourceModelId, targetModelId,
    sourceModelName, targetModelName,
    sourceColumns, targetColumns,
    cardinality, joinType, isActive, name?, description?
  }
  ```
- `toSlayerModel(model, metrics, opts)` 增加 `relationships` 参数（只传该模型的 active 出边）。
- 生成：
  ```ts
  joins: [{
    target_model: slayerModelName(orgId, targetModelName),
    join_pairs: sourceColumns.map((c, i) => [c, targetColumns[i]]),
    join_type: joinType,
    cardinality,
    name,
    description?
  }]
  ```
- 列名用 A4 的 `slayerColumnName`。

**验收**
- 只有 `isActive` 且 source 是当前模型的关系进入 joins。
- 复合键按顺序输出多对 pair。
- inactive 不输出。
- target_model 是 org 前缀的 SLayer 名。
- 无关系时 `joins` 为空数组/省略，旧文档形状不变。

**测试**
- `slayer-convert.test.ts`：active/inactive、复合键、target 名、join_type、name、description、无关系。

#### C2. Bundle loader + query/inspect/search

**文件**
- `~/repos/chainlake-gateway/src/api/slayer.ts`
- `~/repos/chainlake-gateway/src/api/metrics.ts`
- `~/repos/chainlake-gateway/src/api/slayer.test.ts`

**工作**
1. `loadSlayerBundle(env, ctx, rootModelId)`：
   - 从 root 出发，沿 active relationships 双向 BFS（同一 connection）；
   - 批量加载模型 + 权限（复用 B3 helper）；
   - 批量加载 metrics（一条 `IN (...)` 查询，避免 N+1）；
   - 构建所有 docs（含 joins）；
   - 校验 SLayer 名唯一、data_source 一致；
   - 返回 `{ rootDoc, referencedModels, datasourceName, modelsById, relationships }`。
2. `compileSlayerQuery` 增加 `referencedModels?: SlayerModelJson[]`，body 发送 `referenced_models`（仅非空时）。
3. `handleSlayerQuery`：
   - 加载 bundle；
   - 校验用户传入的 dotted dimensions/filters 路径在 bundle 中可达；
   - 发送 `source_model` + `referenced_models`。
4. `handleSlayerModel`（inspect）返回：
   ```ts
   {
     chainlake: { modelId, connectionId },
     slayer: { ...doc, joins },
     relationships: ModelRelationship[],
     joinedFields: Array<{ path, label, modelId, modelName, name, kind, type? }>
   }
   ```
   - `path` 用 SLayer 可解析的 edge/model 段；并行边用 edge name。
   - 只包含可见 target。
   - 限制数量（如 200），超出提示 inspect target model。
5. `handleSlayerSearch` 增加 joined fields 命中（带 `path`/`label`/`modelId`）。
6. `handleSlayerValidate` 使用 A2 的 bundle validate（若不可用，退回两阶段 save）。

**验收**
- `slayer_query` 带 `dimensions: ["customers.region"]` 时，sidecar 请求体包含 root doc 的 joins + target doc。
- `slayer_inspect` 返回 joins + joinedFields；不可见 target 不出现。
- inactive 关系不出现在 joinedFields，也不能查询。
- 跨模型路径不可达时 400，消息列出可用路径。
- 无关系的模型行为与现在完全一致。

**测试**
- `slayer.test.ts` 用 fetch stub 断言：
  - `POST /query` body 含 `referenced_models`；
  - `referenced_models` 不含不可见/inactive target；
  - inspect 的 joinedFields 路径；
  - search 命中 joined field。
- 可选真实 sidecar 集成测试（`SLAYER_ORIGIN`）作为手动 smoke。

#### C3. 跨模型 metric 路由与 fixed filters

**文件**
- `~/repos/chainlake-gateway/src/api/metrics.ts`
- `~/repos/chainlake-gateway/src/api/metrics.test.ts`

**工作**
1. `buildQuerySpec` 检测：
   - metric.expression 含 `.`；
   - groupBy 含 `.`；
   - filters.dimension 含 `.`。
   任一命中 → 走 `buildSlayerQuerySpec`（现 `buildFormulaQuerySpec` 泛化）。
2. `buildSlayerQuerySpec` 使用 C2 bundle，发送 root doc + referenced_models。
3. 修复 fixed filters 丢失：
   - 单 metric：把 `filters_json` 合并进 SLayer filters；
   - 多 metric 且 fixed filters 不同：返回 400，提示拆成单 metric 查询；
   - 多 metric 且 filters 相同：合并一次。
4. `createMetric` / `updateMetric`：
   - 校验 `expression`/`filters` 的 dotted 路径在关系图中可达；
   - 简单 metric 的 dotted expression 允许，查询时走 SLayer；
   - 不可达返回 400，列出可用 joinedFields。
5. `timeGrain` + dotted fields：Phase 1 保持明确 400（与现 formula 行为一致）；Phase 2 再支持 `time_dimensions`。

**验收**
- `sum(customers.lifetime_value)` 的 formula metric 能查询。
- `aggregation=sum, expression=customers.lifetime_value` 的 simple metric 也能查询（走 SLayer）。
- 单 metric + fixed filter 的公式查询保留 filter；数字与 legacy 路径一致。
- 多 metric 不同 fixed filters 返回 400，不静默丢条件。
- `timeGrain` + dotted 返回明确 400。

**测试**
- `metrics.test.ts`：dotted expression/groupBy/filter 路由；fixed filter 保留；多 metric 冲突；timeGrain 错误。
- `slayer.test.ts`：请求体 measures 使用映射名。

---

### Workstream D — Agent

#### D1. 工具 `define_relationship` / `list_relationships`

**文件**
- `~/repos/chainlake-gateway/src/agents/tools.ts`
- `~/repos/chainlake-gateway/src/agents/tool-scoping.test.ts`
- `~/repos/chainlake-gateway/src/agents/tools.test.ts`

**工作**
1. `define_relationship`（substantive）：
   ```ts
   z.object({
     sourceModelId: z.string(),
     targetModelId: z.string(),
     sourceColumns: z.array(z.string()).min(1),
     targetColumns: z.array(z.string()).min(1),
     cardinality: z.enum([...]).optional(),
     crossFilterDirection: z.enum(['single','both']).optional(),
     isActive: z.boolean().optional(),
     name: z.string().optional(),
     description: z.string().optional()
   })
   ```
   - 直接调用 `handleRelationships`（POST），复用全部校验/权限。
   - 返回 `{ relationship, announcement }`；announcement 要求模型原样放进回复。
2. `list_relationships`（navigation）：
   - `{ modelId?: string }` → `handleRelationships`（GET）。
   - 返回 `{ relationships }`，含两端名称、列、cardinality、active、canMutate。
3. 调度顺序：把 `define_relationship` / `list_relationships` 放到 `resolveToolConnection` 之前（和 `slayer_search` 同层），不依赖默认数据源。
4. `AMBIGUITY_EXEMPT_TOOLS` 增加 `list_relationships`。
5. 工具描述明确：
   - 列名用 `dimensions[].name`；
   - 两端同数据源；
   - many-to-many 有 fan-out 风险；
   - 创建前先 `list_models` / `list_relationships` 查重。

**验收**
- Agent 能创建关系；返回 relationship id + announcement。
- Agent 能列出用户新建的关系。
- 无默认数据源时仍可创建关系（只要模型存在）。
- 权限不足/跨 connection/重复/active 冲突返回可读错误。
- `tool-scoping.test.ts` 分类正确（define=substantive，list=navigation）。

**测试**
- `tools.test.ts`：成功、list、无权限、跨 connection、重复、active 冲突、无默认数据源。
- `tool-scoping.test.ts` 更新工具清单。

#### D2. System prompt 关系注入

**文件**
- `~/repos/chainlake-gateway/src/agents/system-prompt.ts`
- `~/repos/chainlake-gateway/src/agents/system-prompt.test.ts`

**工作**
- `SemanticCatalogModel` 增加 relationships 摘要。
- `buildSemanticCatalogSection` 加载关系（复用关系列表 helper 或直接查询），格式：
  ```text
  - orders (base `public.orders`, dims: ...) — id `m1`
    relationships: → customers (many_to_one: customer_id = id, active)
  ```
- 新增一段使用说明：
  - `slayer_query` 的 dimensions/filters 用 `joinedFields.path`（如 `customers.region`）；
  - measures 可用 `sum(customers.credit)` / `customers.ltv`；
  - 不要手写 JOIN；
  - 缺关系时调 `define_relationship`。
- 限制 40 条关系，超出提示 `list_relationships`。

**验收**
- 用户新建关系后，下一轮 prompt 包含该关系。
- 空关系时显示“No relationships defined yet”提示，不报错。
- 超过 40 条截断并提示工具。
- prompt 全英文，无 CJK（`prompt-language.test.ts`）。

**测试**
- `system-prompt.test.ts`：格式、截断、空态、inactive 标注。

#### D3. Trace / 实时刷新

**文件（console）**
- `src/features/ai-agent/components/inline-trace.tsx`
- `src/features/ai-agent/components/ai-agent-trace-panel.tsx`
- `src/features/ai-agent/utils/stream-reducers.ts`
- `src/features/ai-agent/utils/types.ts`
- `src/features/ai-agent/aui/use-gateway-runtime.tsx`
- `src/lib/semantic-events.ts`（新增，跨 feature 事件总线）

**工作**
1. `define_relationship` 加入 semantic tool 集合；Trace 行显示 `orders → customers · many-to-one · customer_id = id`。
2. `stream-reducers.ts` 提取 `relationshipId`；`AgentToolCall` 类型增加 `relationshipId?: string | null`。
3. 点击 Trace 行跳 `/models/canvas?relationship=<id>`。
4. `tool-complete` 时：
   - invalidate `['models']`、`['metrics']`、`['relationships']`；
   - emit `semantic-events` `{ kind: 'relationship', id }`。
5. 画布监听事件，自动选中/居中新建的边；模型同理。

**验收**
- Agent 创建关系后，画布无需刷新页面即可出现新边。
- Trace 行可点击并定位到画布关系。
- 失败工具不触发 invalidate（或只触发一次）。

**测试**
- Console E2E：mock SSE `tool-complete` → 断言 `/api/relationships` 被重新请求、边出现。
- 纯函数单测：`extractSemanticLayerFields` 返回 relationshipId。

---

### Workstream E — Console

#### E1. API 类型 / service / queries

**文件**
- `src/features/models/api/types.ts`
- `src/features/models/api/service.ts`
- `src/features/models/api/queries.ts`

**工作**
- 新增 `RelationshipCardinality`、`CrossFilterDirection`、`ModelRelationship`。
- `ModelSummary` 增加 `canMutate`、`baseTableKind`。
- service：
  ```ts
  listRelationships(modelId?)
  getRelationship(id)
  createRelationship(input)
  updateRelationship(id, input)
  deleteRelationship(id)
  ```
- queries：
  ```ts
  relationshipKeys = { all, list, byModel, detail }
  relationshipsQueryOptions()
  modelRelationshipsQueryOptions(modelId)
  ```
- 所有 mutation 后 invalidate `models`/`relationships`。

**验收**
- 类型与网关响应逐字段一致。
- `modelId` filter 正确编码。
- 错误走统一 `request` helper。

**测试**
- Typecheck。
- 可选 service 单测（fetch mock）如现有 dashboards service 测试模式。

#### E2. 画布壳 / 路由 / 工具栏 / 状态条

**文件**
- `src/features/models/components/model-canvas.tsx`（新增）
- `src/features/models/components/model-canvas-toolbar.tsx`（可合并）
- `src/spa/static-console-shell.tsx`
- `src/features/workspaces/hooks/use-workspace-routes.ts`
- `src/components/layout/header-breadcrumbs.tsx`
- `src/config/nav-config.ts`（如需 active 判断）

**工作**
- 新增 `/models/canvas` 路由（静态段优先于 `:modelId`）。
- 页面壳：全高、`flex` 布局、无 PageContainer 内边距；保留 Models sidebar（桌面）。
- 工具栏：搜索、source filter、Auto-arrange、Fit、Show inactive、Manage relationships、New relationship、New model。
- 状态条：legend + zoom。
- URL 参数：`?focus=<modelId>`、`?relationship=<id>`、复用 `?q=` / `?source=`。
- 面包屑：`/models/canvas` 不把 `canvas` 当 model id。

**验收**
- 1280/768 正常渲染；390 走移动端。
- 直接打开 `/models/canvas?relationship=<id>` 能选中边。
- 面包屑显示 “Data models / Model view”。
- 列表页有 “Model view” 入口；画布有 “List view”。

**测试**
- E2E 路由 smoke；`routes-smoke.spec.ts` 增加 `/w/e2e-org/models/canvas`。
- `header-breadcrumbs` 单测/快照（如已有）。

#### E3. 表卡片 `ModelTableNode`

**文件**
- `src/features/models/components/model-table-node.tsx`（新增）
- `src/features/models/utils/model-graph.ts`（辅助）

**工作**
- Header：table/query 图标、名称、`ModelSourceBadge`、base table、overflow menu。
- Columns：`model.dimensions` 行；类型、PK key、时间列、关系 link 图标；每行左右 Handle。
- Measures：该模型的 metrics；`Σ`/`fx` 徽标；formula/aggregation 文本。
- 默认显示前 N 行 + “Show all”；大表用 `nowheel` 滚动。
- Hover：连接点 + “Drag to another column” tooltip。
- Selected/related：高亮 + 相关列。
- 权限：`canMutate=false` 时隐藏连接点/菜单写操作，显示只读提示。

**验收**
- 表/查询卡片可区分。
- 列/度量数量、主键、公式正确展示。
- 拖拽连接点只在可写时出现。
- 大表不撑爆画布。

**测试**
- `model-graph.test.ts`：`visibleColumns`/`estimateNodeHeight`/`canConnect` 纯函数。
- E2E：卡片渲染、Show all、只读态。

#### E4. 关系边 / 布局

**文件**
- `src/features/models/components/relationship-edge.tsx`（新增）
- `src/features/models/utils/model-graph.ts`
- `src/spa/styles.css`

**工作**
- 自定义 edge：`getSmoothStepPath` / `getBezierPath`；cardinality `1`/`*` 标签；active 实线、inactive 虚线、selected 加粗。
- 边点击选中；双击编辑；hover 高亮端点列。
- dagre 布局 LR/TB；节点尺寸按可见行估算；`onlyRenderVisibleElements`。
- 布局持久化：`localStorage` key `chainlake:model-canvas:<orgId>`；Auto-arrange 清除并重排；新节点放空位。
- `fitView` 在容器 resize / panel open/close 时调用。

**验收**
- 关系线不压住卡片；cardinality 标签可读。
- 拖拽/缩放/平移正常；Fit 正常。
- 刷新后手动布局保留；Auto-arrange 重置。
- 100 模型下不阻塞（只渲染可见节点）。

**测试**
- `model-graph.test.ts`：布局、cardinality 方向、edge label 位置。
- E2E：拖动节点后刷新位置保留（localStorage）。

#### E5. `RelationshipDialog`

**文件**
- `src/features/models/components/relationship-dialog.tsx`（新增）
- `src/features/models/utils/model-graph.ts`（`validateRelationshipDraft` / `inferCardinality`）

**工作**
- From/To 模型 + 列选择；复合键 “Add column pair”。
- Cardinality select + PK 推断提示；many-to-many 警告。
- Cross-filter select + “not yet enforced” hint。
- Active switch；冲突时 inline warning。
- Name（Advanced，自动生成占位）、Description。
- 创建/编辑共用；保存 loading/error；成功后关闭 + invalidate + toast。
- 拖拽 `onConnect` 预填；自连接/跨源/重复在前端先提示，服务端仍兜底。

**验收**
- 拖拽或 New relationship 都能打开。
- 默认 cardinality 按 PK 推断；可改。
- 保存后边立即出现。
- 错误消息可读，不丢失表单输入。

**测试**
- `model-graph.test.ts`：`inferCardinality`、`validateRelationshipDraft`。
- E2E：拖拽 → 填表 → POST body → 边出现；重复/active 冲突提示。

#### E6. 属性面板

**文件**
- `src/features/models/components/model-properties-panel.tsx`（新增）

**工作**
- 选中模型：名称、source、base table、Columns/Measures 摘要、Open details / Edit / Delete。
- 选中关系：From/To、Cardinality、Cross-filter、Active、Name、Description、Save/Delete。
- 桌面 docked 320；<=1100 用 `Sheet`；移动端只读列表不显示。
- 权限：`canMutate=false` 只读。
- 删除关系走 `ConfirmDeleteDialog` L1（description 点名两端表和列）。

**验收**
- 选中模型/边切换面板内容。
- Active 切换立即 PATCH；失败回滚并 toast。
- 删除确认文案点名资源；无 `window.confirm`。

**测试**
- E2E：编辑 cardinality/active、删除确认。
- 视觉：亮/暗、1280/768。

#### E7. `ManageRelationshipsDialog`

**文件**
- `src/features/models/components/manage-relationships-dialog.tsx`（新增）

**工作**
- 表格：From/To/Cardinality/Cross-filter/Active/Source/Actions。
- 搜索、行内 Active switch、编辑、删除。
- 空态、loading、error。
- 移动端横向滚动表格。

**验收**
- 与画布共享同一 query cache；修改后两边同步。
- 行内 switch 调用 PATCH；冲突显示错误。
- 删除走 L1 确认。

**测试**
- E2E：打开、搜索、切换 active、编辑、删除。
- 视觉：1280/768/390（表格横滚）。

#### E8. 列表/详情/侧栏集成

**文件**
- `src/features/models/components/model-listing.tsx`
- `src/features/models/components/model-detail.tsx`
- `src/features/models/components/models-sidebar.tsx`
- `src/features/models/components/model-form.tsx`（文案/字段说明）

**工作**
- 列表页：`Model view` 按钮；可选 Relationship count 列（用 relationships query）。
- 详情页：
  - 新增 “Relationships” tab（或 Overview 区段）列出 incident edges；
  - header 加 “Model view” 按钮 → `/models/canvas?focus=<id>`；
  - 删除弹窗说明关系会一并删除；
  - 用 `canMutate` 禁用编辑/删除。
- Models sidebar：在 `/models/canvas` 下点击模型 → `/models/canvas?focus=<id>`，不跳详情。
- Model form：Dimensions 标签改为 “Columns”（i18n 值），说明“非计算列即维度”；不新增 hidden 字段（Phase 3）。

**验收**
- 列表/详情/画布之间跳转正确。
- 详情页能看到关系并跳画布。
- 只读用户看不到可写操作。

**测试**
- E2E：列表 → 画布 → focus；详情 Relationships tab；删除模型 cascade 提示。
- `routes-smoke` 更新。

#### E9. 移动端只读降级

**文件**
- `src/features/models/components/model-canvas.tsx`（条件渲染）
- `src/features/models/components/model-mobile-list.tsx`（新增或内联）

**工作**
- <768 渲染模型卡片 + Relationships 列表（复用 mockup 结构）。
- 只读：无连接点、无编辑按钮；点击关系打开只读 `Sheet`（可选）。
- 底部留白避免移动 nav 遮挡。

**验收**
- 390 无横向页面滚动；卡片/关系可读。
- 不加载 React Flow（避免移动端性能问题）。
- 与桌面数据一致。

**测试**
- E2E 390：卡片、关系、无 canvas。
- 视觉：390 亮/暗。

#### E10. i18n / 图标 / 样式 / 术语

**文件**
- `src/locales/en.json`
- `src/locales/zh.json`
- `src/components/icons.tsx`
- `src/spa/styles.css`

**工作**
- 新增 `model.canvas.*`、`model.relationship.*` 键（en+zh，i18next `{{var}}` / `_one` / `_other`）。
- 术语：`Metrics` → `Measures` / `度量`（仅用户可见文案；key 可保留）。
- 图标：`function`、`sigma`、`link`、`arrows` 等按需注册到 `icons.tsx`。
- 样式：`.model-canvas-*` 使用 token；边颜色 `var(--primary)` / `var(--muted-foreground)`；不新增 token。
- 删除确认全部走 `ConfirmDeleteDialog`。

**验收**
- `i18n-guard.test.ts` 通过；en/zh key 一致；无 ICU/单大括号。
- `npm run lint:tokens` 计数不高于 baseline。
- 亮/暗、1280/768/390 截图通过。
- 无硬编码颜色/字号/间距（除已记名豁免）。

**测试**
- `npm run test:unit`（含 i18n guard）。
- `npm run lint:tokens`。
- 截图自检。

---

## 3. 关系数据形状（实现基准）

```sql
CREATE TABLE semantic_model_relationships (
  id                     TEXT PRIMARY KEY,
  org_id                 TEXT NOT NULL,
  source_model_id        TEXT NOT NULL,
  target_model_id        TEXT NOT NULL,
  source_columns_json    TEXT NOT NULL DEFAULT '[]',
  target_columns_json    TEXT NOT NULL DEFAULT '[]',
  cardinality            TEXT NOT NULL CHECK (cardinality IN (
                           'one_to_one','one_to_many','many_to_one','many_to_many')),
  cross_filter_direction TEXT NOT NULL DEFAULT 'single'
                           CHECK (cross_filter_direction IN ('single','both')),
  join_type              TEXT NOT NULL DEFAULT 'left'
                           CHECK (join_type IN ('left','inner')),
  is_active              INTEGER NOT NULL DEFAULT 1,
  name                   TEXT NOT NULL,
  description            TEXT,
  source                 TEXT NOT NULL DEFAULT 'ai_agent'
                           CHECK (source IN ('ai_agent','manual')),
  created_by             TEXT NOT NULL,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL
);
```

- `source_columns_json` / `target_columns_json` 存 **dimension name**（逻辑列名）。
- `name` 始终非空：用户填或自动生成 `${source}_${target}`，冲突追加 `_2`。
- 同一对模型只允许一条 `is_active=1`。
- 删除模型级联删除关系；删除被关系引用的维度返回 409。

---

## 4. 验收标准（Given / When / Then）

### AC-01 画布加载

**Given** 用户有 3 个可见模型、2 条可见关系
**When** 打开 `/models/canvas`
**Then** 看到 3 张表卡片（列 + 度量）、2 条关系线（active 实线 / inactive 虚线）、cardinality `1`/`*`，无 console error。

### AC-02 拖拽创建关系

**Given** 用户对 `orders` 和 `customers` 都有 mutate 权限
**When** 从 `orders.customer_id` 的连接点拖到 `customers.id`，在对话框中确认 many-to-one
**Then** 发送 `POST /api/relationships`，body 包含两端 model id、列名、cardinality；成功后边立即出现，属性面板可打开。

### AC-03 编辑关系

**Given** 已存在 active 关系
**When** 在属性面板把 cardinality 改为 one-to-many 并保存
**Then** 发送 PATCH，画布标签/属性更新；刷新后保持。

### AC-04 删除关系

**Given** 选中一条关系
**When** 点击 Delete 并在 `ConfirmDeleteDialog` 确认
**Then** 发送 DELETE，边消失；文案点名两端表和列；无 `window.confirm`。

### AC-05 关系管理

**Given** 多条关系
**When** 打开 Manage relationships
**Then** 表格展示 From/To/Cardinality/Cross-filter/Active/Source；搜索、行内 Active、编辑、删除均可用。

### AC-06 Agent 创建关系 → 画布刷新

**Given** 画布打开，Agent 面板可用
**When** Agent 调用 `define_relationship`
**Then** 工具返回 `relationship` + `announcement`；console 的 `tool-complete` invalidate `relationships`；画布出现新边并选中；Trace 行可点击定位。

### AC-07 Agent 读取用户新建关系

**Given** 用户在画布创建了 `orders → customers`
**When** 下一轮 Agent 请求构建 system prompt / 调用 `list_relationships`
**Then** prompt 包含该关系摘要；工具返回该边；`slayer_inspect` 的 `joinedFields` 包含 `customers.region` 等路径。

### AC-08 跨模型查询

**Given** `orders → customers` active
**When** Agent 调 `slayer_query({ modelId: orders, measures: ["revenue"], dimensions: ["customers.region"] })`
**Then** gateway 发送 root doc + `referenced_models`；sidecar 返回带 JOIN 的 SQL；结果行可读；SQL 通过只读校验。

### AC-09 权限与可见性

**Given** 用户能看 `orders` 但不能看 `customers`
**When** 打开画布 / 调 `list_relationships`
**Then** `orders` 卡片存在，`customers` 卡片和它们之间的边都不出现；不泄露 `customers` 名称。

### AC-10 校验错误

**Given** 非法输入
**When** 创建关系
**Then** 分别返回可读 400/409：
- 自连接
- 跨数据源
- 列不存在
- 重复关系
- 同对模型已有 active 关系
- 名称冲突
- 只读用户 403

### AC-11 删除模型级联

**Given** 模型被 2 条关系引用
**When** 删除模型（L2 typed confirm）
**Then** 模型及其 2 条关系都删除；metrics 仍阻止删除；删除弹窗说明关系会一并删除。

### AC-12 维度变更 guard

**Given** `customer_id` 被关系引用
**When** PATCH 模型删除/重命名 `customer_id`
**Then** 409，消息列出阻塞关系；其他维度变更成功。

### AC-13 移动端

**Given** 390 视口
**When** 打开 `/models/canvas`
**Then** 渲染只读模型卡片 + Relationships 列表；无横向页面滚动；不加载 React Flow；无编辑入口。

### AC-14 i18n / 主题 / 响应式

**Given** en/zh + 亮/暗 + 1280/768/390
**When** 打开画布
**Then** 所有文案来自 i18n；无 CJK 泄露；无硬编码颜色；截图通过；`lint:tokens` 不增长。

### AC-15 质量门禁

**Given** 分支完成
**When** 运行门禁
**Then** 以下全绿：
- gateway `bun test`
- gateway `npx tsc --noEmit`
- console `npm run lint`
- console `npm run typecheck`
- console `npm run test:unit`
- console `npm run lint:tokens`
- `npx playwright test e2e/model-view.spec.ts e2e/p0-core.spec.ts`
- i18n guard
- 截图 1280/768/390 × 亮/暗

---

## 5. 测试矩阵

| 层 | 范围 | 文件 | 说明 |
|---|---|---|---|
| Gateway unit/integration | 关系 CRUD/校验/权限/级联/guard | `src/api/semantic-relationships.test.ts`、`semantic-models.test.ts` | SQLite `:memory:` + 全量 migrations；mock D1 |
| Gateway SLayer | joins/bundle/inspect/search | `src/agents/slayer-convert.test.ts`、`src/api/slayer.test.ts` | fetch stub；断言请求体 |
| Gateway metrics | dotted 路由/fixed filters | `src/api/metrics.test.ts` | 纯 SQL + fetch stub |
| Gateway agent | tools/prompt/trace | `src/agents/tools.test.ts`、`system-prompt.test.ts`、`tool-scoping.test.ts` | 调 `runAgentTool`；无真实 LLM |
| Console unit | 布局/推断/校验 | `src/features/models/utils/model-graph.test.ts` | `node:test`；需把 glob 加进 `test:unit` |
| Console E2E | 画布/拖拽/对话框/移动端/Agent 刷新 | `e2e/model-view.spec.ts` | Playwright mock gateway；无真实 LLM |
| Console visual | 1280/768/390 亮/暗 | `docs/design/reference/model-view-screenshots/` | 复用现有三项目；人工对照 |
| Console guard | i18n/token | `i18n-guard.test.ts`、`npm run lint:tokens` | 必须通过 |
| Tenant isolation | `/api/relationships` 分类 | `tenant-isolation-matrix.test.ts` | 新路由必须归入 `RESOURCE_SCOPED` |

**E2E 关键用例：**
1. `/w/e2e-org/models/canvas` 渲染 3 卡片 + 2 边。
2. 拖拽 `customer_id` → `customers.id`，断言 POST body。
3. 编辑 cardinality，断言 PATCH。
4. 切换 active，断言 PATCH；冲突显示错误。
5. 删除关系，断言 DELETE + 确认弹窗。
6. Manage relationships 搜索/编辑/删除。
7. 只读用户看不到连接点/编辑按钮。
8. 390 只读列表。
9. Agent SSE `tool-complete` 后关系出现。
10. `?relationship=<id>` 深链选中。

---

## 6. 文件清单（按仓库）

### SLayer

- `slayer/api/server.py`
- `slayer/engine/query_engine.py`
- `slayer/engine/bundle_builder.py`
- `tests/...`（bundle/join/validate）
- `docs/...`（API 文档）

### Infra

- `apps/slayer/slayer.yaml`
- `docs` / decision record（D0-3）

### Gateway

- `migrations/0060_add_semantic_model_relationships.sql`
- `migrations-pg/0001_init.sql`
- `src/api/semantic-relationships.ts`（新增）
- `src/api/semantic-models.ts`
- `src/api/slayer.ts`
- `src/api/metrics.ts`
- `src/agents/slayer-convert.ts`
- `src/agents/tools.ts`
- `src/agents/system-prompt.ts`
- `src/index.ts`
- `src/api/tenant-isolation-matrix.test.ts`
- `src/api/semantic-relationships.test.ts`（新增）
- `src/api/semantic-models.test.ts`
- `src/api/slayer.test.ts`
- `src/api/metrics.test.ts`
- `src/agents/slayer-convert.test.ts`
- `src/agents/tools.test.ts`
- `src/agents/tool-scoping.test.ts`
- `src/agents/system-prompt.test.ts`

### Console

- `src/features/models/api/types.ts`
- `src/features/models/api/service.ts`
- `src/features/models/api/queries.ts`
- `src/features/models/components/model-canvas.tsx`（新增）
- `src/features/models/components/model-table-node.tsx`（新增）
- `src/features/models/components/relationship-edge.tsx`（新增）
- `src/features/models/components/relationship-dialog.tsx`（新增）
- `src/features/models/components/manage-relationships-dialog.tsx`（新增）
- `src/features/models/components/model-properties-panel.tsx`（新增）
- `src/features/models/components/model-mobile-list.tsx`（新增）
- `src/features/models/utils/model-graph.ts`（新增）
- `src/features/models/utils/model-graph.test.ts`（新增）
- `src/features/models/components/model-listing.tsx`
- `src/features/models/components/model-detail.tsx`
- `src/features/models/components/models-sidebar.tsx`
- `src/features/models/components/model-form.tsx`
- `src/features/ai-agent/components/inline-trace.tsx`
- `src/features/ai-agent/components/ai-agent-trace-panel.tsx`
- `src/features/ai-agent/utils/stream-reducers.ts`
- `src/features/ai-agent/utils/types.ts`
- `src/features/ai-agent/aui/use-gateway-runtime.tsx`
- `src/lib/semantic-events.ts`（新增）
- `src/spa/static-console-shell.tsx`
- `src/features/workspaces/hooks/use-workspace-routes.ts`
- `src/components/layout/header-breadcrumbs.tsx`
- `src/components/icons.tsx`
- `src/spa/styles.css`
- `src/locales/en.json`
- `src/locales/zh.json`
- `package.json`（`test:unit` 加 `src/features/models/**/*.test.ts`）
- `e2e/model-view.spec.ts`（新增）
- `e2e/routes-smoke.spec.ts`
- `docs/quality/feature-inventory.md` / `.yaml`（新增 KNOW-037+ 条目）

---

## 7. 风险与回滚

| 风险 | 触发 | 应对 |
|---|---|---|
| SLayer 新版本未就绪 | gateway 先发 | `SLAYER_BUNDLE_COMPILE=0`；跨模型查询返回明确 400；画布/关系 CRUD 仍可用 |
| 旧 sidecar 拒绝 `referenced_models` | 部署顺序错 | 先 sidecar 后 gateway；flag 控制；监控 400 |
| 关系表迁移失败 | PG rollup | 先 dry-run `apply-pg-schema.ts`；additive 表可回滚 |
| 画布性能 | >100 模型 | `onlyRenderVisibleElements`、卡片折叠、列数上限、关系列表分页 |
| Cardinality 错误 | 用户/Agent 选错 | PK 推断 + 警告；Phase 3 采样验证 |
| Many-to-many fan-out | 用户选择 | UI 警告 + Agent 描述警告；查询结果可能膨胀 |
| 名称冲突 | 度量/列含空格 | A4 映射 + 冲突 `_2`；inspect 返回双名 |
| 关系删除破坏公式 | 用户删除边 | 删除确认点名资源；公式在查询时返回清晰错误 |
| 移动端只读不满足 | 产品反馈 | Phase 3 增加 Sheet 编辑；当前按确认决策执行 |

**回滚步骤：**
1. Console：回滚 Pages 部署；`/models/canvas` 入口消失。
2. Gateway：回滚部署；关系表保留但不再使用。
3. SLayer：回滚镜像 tag/digest；gateway flag `SLAYER_BUNDLE_COMPILE=0`。
4. DB：无需删除关系表（additive）。

---

## 8. Definition of Done

- [ ] 所有 AC-01…AC-15 通过。
- [ ] Gateway `bun test` / `tsc --noEmit` 全绿。
- [ ] Console `lint` / `typecheck` / `test:unit` / `lint:tokens` 全绿。
- [ ] `e2e/model-view.spec.ts` + `p0-core.spec.ts` 全绿。
- [ ] 1280/768/390 × 亮/暗截图附在完成报告；与 mockup 并排对照，最多 3 轮修正。
- [ ] en/zh 文案完整；i18n guard 通过。
- [ ] 无新增硬编码颜色/字号/间距；无新 UI 库。
- [ ] 删除确认全部走 `ConfirmDeleteDialog`；关系 L1，模型 L2。
- [ ] 关系权限：两端 `canView` / `canMutate`；租户隔离矩阵通过。
- [ ] SLayer 版本、infra digest、D0-3 文档更新。
- [ ] `docs/quality/feature-inventory.md` / `.yaml` 增加 Model view / Relationship 条目。
- [ ] 完成报告包含：改动文件、测试命令与结果、截图、未解决差异、部署顺序。

---

## 9. 实施进度（2026-11-04，feat/model-view-phase1）

### 已完成

- **A1** SLayer `referenced_models` bundle 编译（`slayer/api/server.py`、`engine/query_engine.py`、`engine/bundle_builder.py`）；本地 standalone 验证通过（pytest 因本机 CPU 的 duckdb SIGILL 无法运行，CI 正常）。
- **B1** `migrations/0060_add_semantic_model_relationships.sql` + `migrations-pg/0001_init.sql`。
- **B2** `/api/relationships` CRUD、可见性/双端 canMutate、同源、列白名单、重复/active/name 冲突；`semantic-relationships.test.ts` 19 用例。
- **B3** 模型响应 `canMutate` / `baseTableKind`、模型删除级联关系、维度删除/重命名 guard。
- **C1** `toSlayerModel` 输出 `joins`（active outgoing）。
- **C2** `loadSlayerBundle` + `slayer_query` 发送 `referenced_models`；`slayer_inspect` 返回 `joins` + `joinedFields`；`slayer_validate` 改为 bundle dry-run。
- **D1** `define_relationship` / `list_relationships` Agent 工具。
- **D2** system prompt 注入关系摘要与 dotted-path 使用说明。
- **D3** Agent trace 关系行 + `tool-complete` 失效 `models/metrics/relationships` 缓存。
- **E1** Console 关系类型 / service / React Query keys。
- **E2–E7** `/models/canvas` 画布、表卡片、关系边、属性面板、RelationshipDialog、ManageRelationshipsDialog、删除确认。
- **E8** 列表/详情 Model view 入口、侧栏 focus、模型详情按钮。
- **E9** 390 只读模型卡片 + 关系列表（不挂载 React Flow）。
- **E10** en/zh 文案、token 修复（M2 回到 baseline）、Controls 暗色样式修复。
- **测试**：Gateway 目标套件 214 pass；Console unit 147 pass；`e2e/model-canvas.spec.ts` 1280/768/390 全过；`routes-smoke` 含 `/models/canvas`；截图已生成。

### 待办（下一批）

- **A2** SLayer `POST /models/validate`（当前用 dry-run 替代）。
- **A3** 构建/推送 SLayer 新镜像并 bump `apps/slayer/slayer.yaml` tag+digest（本机未做）。
- ~~**A4** displayName → slayerName 映射~~ **已完成**（`buildSlayerNameMaps` + label；列/度量/join_pairs/joinedFields 均使用 SLayer-safe 名称）。
- ~~**C3** 跨模型 metric 路由 + fixed filters 保留~~ **已完成**（dotted expression/groupBy/filter 路由到 `buildSlayerQuerySpec`；单 metric fixed filters 合并，多 metric 不同 filters 明确 400）。
- **A3** SLayer 自定义镜像 CI 已配置（源码构建 + 推送到内部镜像仓库，GitOps 按 sha tag 固定）；内部仓库仍需补齐部署所需的镜像仓库与 GitOps 凭据后才能自动发布。
- **部署顺序（重要）**：先发布 SLayer 镜像，等新镜像可用后再更新 GitOps 清单。否则 GitOps 会先切到尚不存在的 tag，出现 ImagePullBackOff。
- **E** 模型详情 Relationships tab、复合键 UI、关系搜索/批量操作。

---

## 10. 增量进度（2026-11-05）

### 已完成

- **模型详情 Relationships tab**：`model-detail.tsx` 新增关系列表（方向、关联模型、列对、基数、活动状态、打开画布），支持 `?tab=relationships` 深链；空状态引导打开 Model view。
- **Related fields 选择器**：
  - Metric 表单的 expression 下拉在模型自有列之后追加 `slayer_inspect.joinedFields` 的可达维度，并显示 “Related field” 标识。
  - Semantic query tab 增加 Related measures / Related dimensions 分组 chips；选中项以 `joinedFields.path`（SLayer 精确路径）进入查询。
- **复合键关系 UI**：RelationshipDialog 从单列改为有序列对列表，支持添加/删除列对、逐对选择来源/目标列、重复列校验；提交仍使用既有 `sourceColumns[]` / `targetColumns[]` API。
- **Dashboard filter joined-field 自动绑定**：
  - `resolveDashboardFilterDimension` 支持自有维度、SLayer dotted path、关联模型 + 裸维度、人类可读 dotted label。
  - `loadModelInfo` 通过 `loadSlayerBundle` + `buildJoinedFields` 构建可达字段索引；bundle 不可用时降级为仅自有维度。
  - `applyToCard` 仍通过 `buildQuerySpec` 路由 dotted filter 到 SLayer。
- **选择器显示名修复**：RelationshipDialog 与属性面板的模型/基数/Cross-filter SelectValue 改为显示本地化名称，不再显示原始 value。
- **移动端**：模型详情 tabs 在 <640px 换行显示；关系表支持横向滚动；关系按钮组允许换行。
- **测试**：
  - Console `npm run test:unit`：147 pass / 0 fail。
  - Console `npx playwright test e2e/model-canvas.spec.ts` 1280/768/390：全过（390 复合键用例按只读决策 skip）。
  - Console `npx playwright test e2e/slayer-phase34.spec.ts` 1280：8 pass；Relationships tab + Semantic related fields 在 1280/768/390 截图通过。
  - Gateway `bun test src/api/slayer.test.ts src/api/dashboard-filters.test.ts`：26 pass / 0 fail。
  - Console `npm run build`、`npm run lint:tokens`、i18n guard 通过。
- **截图**：`docs/design/reference/model-view-screenshots/impl-model-relationships-tab-*`、`impl-model-semantic-related-fields-*`、`impl-relationship-composite-1280-*`。

### 仍未做

- **P1** `slayer_search` 返回 joined fields（`slayer_inspect` 已返回）。
- **P2** 关系自动发现（FK / `*_id` 启发式）、cardinality 采样验证。
- **P3** DAX / 计算列 / 层级 / 透视；cross-filter 查询引擎强制；手机端画布编辑。
- **质量门禁**：Console `npm run typecheck` 仍有既有全局类型错误（data-sources、kbar、i18n 等），与本次改动无关；`quality-gates.yml` push 触发的 GitHub “workflow file issue” 仍为既有问题。
