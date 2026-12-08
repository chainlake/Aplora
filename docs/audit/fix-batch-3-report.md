# fix-batch-3 交付报告（分支 fix/batch-3，待 Verifier 复核）

## 基线前后对比

| 检查项 | 改动前（main@batch-2 合并） | 改动后 | 结论 |
|---|---|---|---|
| console tsc | 16 | 16 | 无新增 |
| oxlint | warn 级既有 | 同左（改动文件干净） | 持平 |
| lint:tokens | M1=0/M2=0/M3=0 | 同左 | 持平 |
| console build | — | （Verifier 跑；改动小，tsc+单测已过） | 待补 |
| test:unit | 117 pass | 119 pass | +2（sort guard；button/size 等在列） |
| gateway bun test | — | 未跑全量（网关零改动；矩阵上批已绿） | N/A |
| connector pytest | 149 | 153（+4 limits） | 绿 |
| E2E（p0 1280 + batch2/3 + qa） | — | 11 passed（见下） | 绿 |

## 逐项

- Item 1（AuiThreadList fail-closed）：`useGatewayRuntime` 适配器 map 对
  undefined 条目 `.id` 抛错（Phase D 实测报错栈）。抽 `thread-list-sort.ts`
  纯模块（official-seeds 同先例），非记录过滤。测试先红后绿。
  Unverified：真实畸形数据从未在生产出现（防御性）。
- Item 2（图片 MIME）：核查见 `docs/quality/05-image-mime-verification.md`。
  结论无需改动：知识库图片走 caption/增强管线读 MinIO 原字节，
  不经 connector parse；connector 400 是按设计的。报告即交付物。
- Item 3（models/metric 删除 UI）：service 新增 deleteModel/deleteMetric；
  详情页删除按钮 + Metrics 行删除按钮 → 共享 ConfirmDeleteDialog L2
  （requireText=资源名；409 引用保护 inline 显示）；i18n en+zh（含 guard）；
  删完跳 /models / 刷新 tab。E2E 双流程（typed 门/DELETE 发射/导航刷新）
  先红后绿 ×3。安全标注：服务端逐调用验 owner/project-admin/
  org-admin，UI 未新增任何门控判断，只调接口。
- Item 4（connector 行数上限）：`CONNECTOR_MAX_ROWS`（默认 100_000，配错
  fail-closed 取默认）+ 请求 `max_rows`（向 env cap 收敛）；超限截断 +
  `truncated` 标志（response_model 已扩展，后向兼容）。测试 4/4
  （默认截断/透传/钳制/覆盖，先红后绿）。gateway 无需改动
  （只读已知键；自身 explorer 查询已有 LIMIT）。超时未做：分 driver
  语义需另提案（见报告外说明）。

## TRIAGE 状态

UI-035/UI-036 新增行并标已修待验证；其余 batch-2 项无变化。
UI-009/010/011 batch-2 已合入。batch-3 无新增产品缺陷（调查中的
空模型/状态挂起白屏证实为 mock 形状问题）。

## 无法在当前环境验证的事项

- connector 超大结果集真机内存表现（单测用 5k 行 sqlite 模拟）。
- per-driver statement timeout（未做，需提案：pg options/ClickHouse
  settings 已有网关侧覆盖；mysql/mssql/oracle 各异）。
- 删除按钮暗色/390px 视觉（与 batch-1 同类，一并列入 Verifier 手动项）。
