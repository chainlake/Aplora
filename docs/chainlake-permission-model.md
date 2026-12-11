# SemaQuery 权限体系设计：User → Org → Project

> 2026-12 修订：Platform Admin 层级已移除——Org Admin 即最高层级
> （org → user）。下文凡提及 Platform Admin / platform scope 需平台
> 管理员之处，均理解为 Org Admin；platform scope 的提升与管理同样由
> 各 Org 的 Org Admin 执行，不再有跨 Org 的超级管理员角色。

> 目标：在 Explorer / AI Agent / Dashboard 三个页面的全部资源类型上，建立一套**统一、可复用**的权限模型，而不是每种资源各写一套判断逻辑。核心思路：**一个通用的"作用域 + 细粒度 ACL"模型，套用到所有资源类型上**。

---

## 0. 设计原则（先定基调，后面所有细节都从这几条推导）

1. **一套通用权限表，不是七八套各自为政的逻辑。** Data Source、Saved Query、Dashboard、Chart、Agent Session、Knowledge、Skill——这些资源类型不同，但"谁能看/谁能改/属于谁"这件事的形状是一样的。用同一张 `resource_permissions` 表（或等价设计）覆盖所有资源，避免以后每加一个资源类型就要重新设计一遍权限判断。
2. **升级（Project → Org）需要权限门槛，降级需要警告。** 普通成员不能单方面把自己创建的资源暴露给整个 Org（尤其涉及数据库连接凭证的 Data Source），这是安全边界；但组织内部的自助协作（分享给同项目的人）应该是低摩擦的。
3. **派生资源的可见范围永远不能超过底层资源的可见范围。** 一个 Saved Query / Chart / Dashboard 能看到的数据权限，不能超过它所依赖的 Data Source 的权限——哪怕这个 Chart 本身被设成了 Org 级共享。这是最容易被忽视、也最容易出安全问题的一条不变量。
4. **"能看到资源存在（元数据）" 和 "能访问资源背后的真实数据（执行权限）" 是两层不同的判断**，不能合并成一个布尔值。
5. **Platform 级资源不是从 Org 资源"升级"上去的**，而是 Platform Admin 直接创建的独立资源（通常指向 demo/只读数据），避免真实 Org 的私有数据源被误"提升"到全平台可见。
6. **每一次作用域变更（谁把什么从 Project 提升到 Org，或反过来）都要落审计日志**——这和你们已经在做的 SQL 白名单/审计设计是同一套哲学，不要只审计 SQL 执行，不审计权限变更。

---

## 1. 角色体系

在你现有的 User → Org → Project 三层之上，建议补一层"Project 内角色"，因为 Org Admin / Org Member 两级粒度不足以支撑"某个 Project 内谁能管理成员"这类场景。

| 角色 | 作用范围 | 典型能力 |
|---|---|---|
| **Platform Admin** | 跨所有 Org | 创建 Platform 级 demo Data Source / Dashboard；查看跨 Org 的运营数据；不默认拥有查看某 Org 私有数据的权限（即便是平台管理员，也应该走"申请访问"而不是天生全权，除非产品阶段决定放宽） |
| **Org Admin** | 单个 Org | 管理 Org 成员与角色；批准/执行 Project→Org 的资源提升；管理 Org 级 Data Source / Dashboard / Knowledge / Skill；查看 Org 内所有 Project（元数据级，不代表自动获得数据访问权） |
| **Org Member** | 所属的若干 Project | 在自己所属 Project 内创建资源；可在 Project 内部自助分享；不能单方面把资源提升为 Org 级（见第 3 节的升级流程） |
| **Project Admin**（Project 内角色，可选，建议加） | 单个 Project | 管理 Project 成员（谁能加入这个 Project）；管理该 Project 下资源的分享范围；可以*发起*但不能*批准*向 Org 级的提升 |
| **Project Member** | 单个 Project | 标准读写：创建/使用 Data Source、Saved Query、Session、Dashboard |
| **Project Viewer** | 单个 Project | 只读：可查看 Project 内已共享的资源，不能创建 Data Source，不能执行写操作 |

> 是否要做 Project Admin/Viewer 两级、还是先只做 Project Member 一级，可以按你现在的开发优先级取舍——但**数据模型里预留这个层级**（即权限判断函数从一开始就接受 `project_role` 参数，而不是只判断 `org_role`），比以后加一个角色再去改一遍所有判断逻辑成本低得多。

---

## 2. 通用资源权限模型（所有资源类型复用）

建议每个可共享资源（Data Source / Saved Query / Dashboard / Chart / Agent Session / Knowledge Doc / Skill）都携带同一组元字段：

```
resource_type      枚举：data_source / saved_query / dashboard / chart / agent_session / knowledge_doc / skill
resource_id
owner_user_id       创建者
owner_project_id    创建时所属的 Project（资源天然归属某个 Project，即使后来提升到 Org 级）
scope               personal / project / org / platform
shared_with_projects[]   scope=project 时，若要分享给同 Org 下的其他 Project，用这个字段做 ACL，而不必真的把 scope 升到 org
shared_with_users[]      更细粒度：只分享给指定的几个人（不管当前 scope 是什么）
promoted_by          谁执行的最近一次 scope 提升（审计用）
promoted_at
created_at / updated_at
```

**为什么要同时有 `scope` 和 `shared_with_*` 两套机制？** 因为"提升作用域"和"点对点分享"是两件不同强度的事：
- `scope` 决定的是**默认可见范围**（personal 只有自己，project 是该 Project 全体成员，org 是整个 Org 成员，platform 是所有 Org）。
- `shared_with_projects` / `shared_with_users` 是在不提升整体 scope 的前提下，做**例外授权**——比如一个 Project 级的 Data Source，创建者想额外分享给另一个 Project 的某几个人看，不需要（也不应该）把它整体提升为 Org 级。

这样"Org Member 能不能做精细化分享"这个问题就有了明确答案：**能**，通过 `shared_with_*` 做点对点分享，属于自助协作，不需要 Org Admin 批准；但**整体提升 scope 到 org/platform，需要 Org Admin/Platform Admin 权限**，因为这改变的是"默认所有人可见"，风险级别不同。

---

## 3. Explorer 页面资源权限

### 3.1 Data Source

- **默认创建作用域：Project。** 任何 Org Member 在 Explorer 里点 "Add data source"，默认这个连接只在当前 Project 内可见可用。
- **谁能提升为 Org 级共享：**
  - 如果创建者本人就是 **Org Admin**：可以直接创建时勾选"设为 Org 共享"，或创建后一键提升，不需要额外审批（Org Admin 对自己 Org 的资源有完全处置权）。
  - 如果创建者是普通 **Org Member**：不能直接提升，只能**发起提升请求**，由 Org Admin 审批通过后才变成 Org 级。原因：Data Source 通常绑定连接凭证，普通成员单方面把凭证级资源暴露给全 Org，是一个凭证扩散的安全风险点，值得加一道人工闸门。
  - Project Admin（如果你实现了这一角色）可以做的是**跨 Project 分享**（用 `shared_with_projects`），这个不需要 Org Admin 批准，因为没有改变"是否全 Org 可见"这个安全边界。
- **降级：** 只有 Org Admin 能把一个 Org 级 Data Source 降回 Project 级，且操作前应有明确警告——"当前有 N 个其他 Project 的用户在使用此连接，降级后他们将失去访问"，避免静默破坏别人的工作流。
- **细粒度到"哪些 member 能访问"：** 用 `shared_with_users` 字段实现，不需要专门再造一套"访问控制列表"UI，复用同一套资源权限模型即可。
- **行/列级权限**：这是另一层，独立于"谁能看到这个 Data Source 存在"。即使一个用户能看到某个 Org 级 Data Source（元数据层），实际能查询到哪些库/表/行，仍然要过 Phase 0 里已经设计的行级/列级权限校验——**这一层权限判断不因为 Data Source 的 scope 是 org 就自动放开**，两层要分开实现、分开测试。

### 3.2 Saved Query（未来功能）

- 遵循同一套 `scope` + `shared_with_*` 模型。
- **关键约束**：一个 Saved Query 的 `scope` 最多只能等于其底层 Data Source 的 `scope`，不能超过。比如底层 Data Source 是 Project 级，这个 Query 就不能被设为 Org 级共享——即使 Query 本身"只是一段 SQL 文本"，一旦别人能看到它、能一键执行它，等于间接获得了对底层 Data Source 的访问入口。这个校验建议在保存/分享操作时做硬性拦截，而不是靠 UI 提示自觉遵守。

### 3.3 Pinned / Recently

- **Recently**：始终 Personal，不参与共享逻辑（这个你们已经确定，客户端 `last_accessed_at`，后续迁移到后端时也应保持 Personal 语义不变）。
- **Pinned**：默认 Personal。如果未来想做"团队常用表"这类 Project 级共享收藏，建议做成一个**独立的 `project_pinned` 列表**，而不是复用同一个 `pinned` 概念——个人收藏和团队精选是两种不同的心智，混在一起容易出现"我 pin 的东西怎么全组人都看到了"的困惑。

---

## 4. AI Agent 页面资源权限

### 4.1 Agent Session（对话历史）+ Trace（tool_calls）

- **默认 Personal，且建议长期保持 Personal 为默认值，不做自动共享。** 对话历史包含用户的探索过程、可能涉及试错和敏感提问，默认给到 Project/Org 级可见风险较高。
- Trace（`tool_calls`）**继承所在 Session 的可见范围**，不需要单独设计权限——它不是一个独立可分享的资源，是 Session 的从属数据。
- **如果未来要支持"分享会话"**（比如同事之间互相看对方怎么问出这个分析结果的），建议做成显式的"生成只读分享链接"动作，而不是把 scope 改成 project/org——分享链接可以设过期时间、可以撤销，比直接改变资源默认可见性更安全，也更符合"对话历史默认私密"的直觉。

### 4.2 Canvas 中的 Chart（会话内产出，尚未保存到 Dashboard 前）

- 这是一个**过渡态**：Chart 在 Canvas 里生成时，本质上还是 Session 的附属产出，scope 应该跟随 Session（默认 Personal），**不需要单独设计权限**。
- 真正需要权限判断的时间点，是用户点击 "**保存到 Dashboard**" 的那一刻——这个动作是把一个 Personal 的临时产出，正式提升为一个独立资源（见下面 4.3 / 5.2）。这个提升动作发生的瞬间，才是权限系统需要介入的地方，不用在 Chart 生成时就过度设计。

### 4.3 Knowledge / Skill

- 和 Data Source 走**同一套提升治理逻辑**：默认创建作用域 Project；Org Admin 可直接设为 Org 共享；普通 Member 创建的需要走审批提升到 Org 级。
- **Skill 建议门槛更高一些**：因为 Skill 定义的是 Agent 的行为能力（可能涉及可调用的工具、执行动作），一个写得不好或者恶意的 Skill 提升到 Org 级共享，影响面比一篇文档大得多。建议 Skill 的 Org 级提升，除了 Org Admin 批准之外，可以再加一个"预览/试运行"步骤再确认发布，这个可以作为后续迭代项，但**审批门槛这条现在就应该定下来**，不要等到出问题了再补。
- Platform 级 Knowledge/Skill（比如你们内置的一些通用技能、示例知识库）由 Platform Admin 直接创建，不是从某个 Org 提升上来的（呼应设计原则 5）。

---

## 5. Dashboard 页面资源权限

### 5.1 Dashboard

- 与 Data Source 完全对称的治理模型：默认 Project 级创建；Org Admin 可设 Org 共享；普通 Member 需申请提升；支持 `shared_with_projects` / `shared_with_users` 做点对点分享而不提升整体 scope。

### 5.2 Chart 保存到 Dashboard 时的关键设计决策：静态快照 or 实时查询？

这是一个必须现在就定下来的分叉点，因为它直接决定权限模型的复杂度：

- **方案 A：Dashboard 展示的是查询结果快照（`result_sample`/缓存结果），查看者不需要拥有底层 Data Source 的执行权限。**
  - 好处：一个 Chart 可以被提升为 Org 级共享，即使查看者没有底层数据源权限，也能看到当时生成的图表结果——类似"发布一份报告"的语义。
  - 但必须在 UI 上明确标注"数据截至 XX 时间，非实时"，避免用户误以为是实时数据。
- **方案 B：Dashboard 每次查看都重新执行底层 Query，查看者必须拥有底层 Data Source 的访问权限，否则报错或看不到该 Chart。**
  - 好处：数据永远新鲜，语义更简单直接。
  - 坏处：这样一来 Chart/Dashboard 的 scope 又要回到"不能超过底层 Data Source scope"这条约束（同 3.2 节 Saved Query 的逻辑），Org 级共享的 Dashboard 如果底层是某个 Project 私有的 Data Source，会出现"看得到卡片、点不开/刷新失败"的体验问题。

**建议：两者结合，但明确分层——** 默认展示走方案 A（快照渲染，不要求查看者有底层数据权限，Dashboard 作为"发布物"独立于数据权限存在）；如果用户点击"刷新"或"查看底层查询"，才触发方案 B 的权限校验（此时才检查是否有权限重新执行）。这样 Dashboard 的 `scope` 可以独立于底层 Data Source 的 `scope` 自由提升，同时保留了数据安全边界——**只是把"能看快照"和"能重新拿真实数据"这两件事显式拆开了**，呼应设计原则 4。

---

## 6. 跨页面的关键不变量（写成校验规则，建议在代码里做成可复用的校验函数，而不是分散在各处判断）

1. **派生资源 scope ≤ 底层资源 scope**（Saved Query、若走方案 B 的 Dashboard 刷新）——一个统一的 `canPromoteScope(derivedResource, baseResource, targetScope)` 校验函数，所有资源类型复用。
2. **元数据可见 ≠ 数据可访问**——任何"能看到这个资源存在"的判断，和"能拿到这个资源背后的真实数据"的判断，永远是两次独立的权限检查。
3. **Project → Org 的提升，非 Org Admin 创建者需要审批**；**Org Admin/Platform Admin 自己创建的资源可以直接设定目标 scope，不需要自我审批**。
4. **降级永远需要警告 + 二次确认**，且需要展示"当前有多少下游资源/用户依赖这个作用域"（哪怕只是一个粗略计数，也比完全没有提示要好）。
5. **每一次 scope 变更、shared_with 变更，写入统一的权限审计日志**（复用你们已经设计的 `tool_calls` 式审计思路，权限变更也算一种需要留痕的"操作"）。
6. **Platform 级资源永远是 Platform Admin 直接创建，不接受"Org 资源提升为 Platform 级"这条路径**——避免误操作把某个 Org 的真实业务数据源暴露给全平台。

---

## 7. 权限矩阵总览

| 资源 | 默认创建 scope | 谁能直接设为 Org 级 | 谁能设为 Platform 级 | 派生资源约束 |
|---|---|---|---|---|
| Data Source | Project | Org Admin（普通 Member 需审批） | Platform Admin（独立创建，非提升） | Saved Query / Chart 的 scope ≤ 此 |
| Saved Query | Project | Org Admin（普通 Member 需审批） | 不适用（不建议做 Platform 级） | ≤ 底层 Data Source scope |
| Pinned（个人） | Personal | 不适用 | 不适用 | — |
| Pinned（团队，未来） | Project | Org Admin | 不适用 | — |
| Agent Session | Personal（默认不提升，用分享链接代替） | — | — | Trace 继承 Session |
| Canvas Chart（未保存） | 跟随 Session（Personal） | 不适用 | 不适用 | — |
| Chart（已保存/关联 Dashboard） | 跟随 Dashboard | 跟随 Dashboard | 跟随 Dashboard | 快照展示不受限；刷新受底层 Data Source 权限约束 |
| Dashboard | Project | Org Admin（普通 Member 需审批） | Platform Admin（独立创建，非提升） | 见第 5.2 节的快照/实时分层 |
| Knowledge Doc | Project | Org Admin（普通 Member 需审批） | Platform Admin（独立创建） | Agent 检索时按查询发起用户的可见范围过滤 |
| Skill | Project | Org Admin（普通 Member 需审批，建议加试运行步骤） | Platform Admin（独立创建） | 同上 |

---

## 8. 建议的实现顺序

给 Codex 写 prompt 时，建议按这个顺序拆解，避免一次性范围过大：

1. **先落地通用权限表结构**（第 2 节的 `resource_permissions` 通用模型）+ 两个基础校验函数：`canView(user, resource)` / `canPromote(user, resource, targetScope)`。这一步不涉及任何具体页面 UI，纯后端 + 数据模型。
2. **Data Source 接入这套模型**，包括创建时默认 scope、提升审批流程 UI、`shared_with_*` 的分享 UI——因为 Data Source 是权限最敏感、也是后续所有其他资源（Saved Query/Chart/Dashboard）约束条件的源头，必须最先做对。
3. **Dashboard + Chart 保存流程**接入，重点是第 5.2 节的快照/实时分层设计要在这一步定下来，不要留到后面再改，因为一旦用户开始依赖某种行为（比如以为 Dashboard 都是实时的），改起来的沟通成本会很高。
4. **Agent Session / Knowledge / Skill** 最后接入，因为这几个目前使用量还小、产品形态还在演进（Knowledge/Skill 甚至还没正式设计 UI），可以等前两步的通用模型跑稳了再套用。

---

## 9. 一句话总结

**一套通用的 `scope`（personal/project/org/platform）+ `shared_with_*`（点对点例外授权）模型，套用到所有资源类型；Project→Org 的提升需要 Org Admin 权限或审批，点对点分享是自助的；派生资源的可见范围永远不能超过底层资源；元数据可见和数据可访问是两层独立判断；Platform 级资源永远独立创建、不做提升。** 现在把这套模型钉在 Data Source 上做对，后面 Saved Query、Dashboard、Knowledge、Skill 都是同一套逻辑的复用，而不是各自重新发明一遍。
