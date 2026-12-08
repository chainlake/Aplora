# fix-batch-1 改动前基线（分支 fix/batch-1，2026-10-26）

| 检查项 | 命令 | 结果（改动前） |
|---|---|---|
| console tsc | `npx tsc --noEmit` | 16 错误（预期 16 ✔） |
| console lint | `npx oxlint` | 仅 warning（impeccable skill 脚本等既有） |
| lint:tokens | `npm run lint:tokens` | M1=8 / M2=330 / M3=0（= 基线 ✔） |
| console build | `npm run build` | 通过（35s） |
| gateway bun test | `bun test` | 953 pass / 1 fail（`agent-stream.test.ts` 旧失败，stash 验证与本次无关） |
| gateway 隔离矩阵 | `bun test src/api/tenant-isolation-matrix.test.ts` | 5/5（66 路由 0 未分类） |
| connector pytest | `.venv/bin/python -m pytest tests/` | 149 pass |
| P0 E2E | `p0-core.spec.ts --project=chromium-1280` | 5/5 |
| i18n-guard | `test:unit` 内含 | 随 unit 跑（改动后复核） |

## 修复计划表（TRIAGE 已标"修"，顺序按风险/依赖）

| ID | 来源 | 级别 | 位置 | 现象 | 工作量 | 失败测试类型 | 依赖/风险 |
|---|---|---|---|---|---|---|---|
| QA-2601 | qa-20261026-p0 | S1候选 | dock 面板 Thread | 无 Provider 渲染消息抛错白屏 | M | E2E（面板开历史消息线程不断言崩溃） | 高：触渲染树；先稳定复现 |
| UI-001 | ui-compliance | S2 | 8 文件自组 AlertDialog | 未走 ConfirmDeleteDialog | M | E2E（框出现/取消不触发/确认触发）×8 处 | 删除语义→人工复核；与 UI-013 无交集 |
| UI-002 | ui-compliance | S2 | explorer-metadata-utils | 5 处 SQL 类型硬编码色 | S | 源码 grep 断言（无 `bg[#`） | M1 下降需同步基线 JSON |
| UI-003 | ui-compliance | S2 | github-stars-button | 2 处装饰硬编码色 | S | 同上 | 同上 |
| UI-004 | ui-compliance | S2 | header-org-switcher:191 | oklch 任意值（豁免待定） | S | 同上（若静态） | 若动态运行时值→停下问 |
| UI-005 | ui-compliance | S2 | to-echarts-option/adapter | 图表 light 双轨 | L | 单测（option 取色=token） | 选 A；spec-v2 测试可能断言颜色 |
| UI-006 | ui-compliance | S2 | provider-logo/ai-connections | 品牌色两份拷贝 | S | 单测（单一数据源一致性） | 豁免 A1 内收敛，不删豁免语义 |
| UI-007 | ui-compliance | S2 | thread/sidebar/workspace | rgba 阴影 4 处 | S | 源码 grep 断言 | M1 相关 |
| UI-008 | ui-compliance | S3 | button.tsx | default/sm 定义重复 | S | 源码/渲染一致性断言 | 用户定：去重保留 default；sm 存量调用须兼容 |
| UI-012 | ui-compliance | S3 | 6 文件 11 处 | 12px=text-xs 同值 | S | grep 断言 | M2 下降同步基线 |
| UI-013 | ui-compliance | S3 | 多文件 | 色值圆角收 token、布局保留 | M | grep 断言（分诊后） | 先逐项分诊再动手 |
| UI-015 | ui-compliance | S3 | model-form 等 | SQL_FONT_FAMILY 内联 7 处 | S | grep 断言 | 豁免 A4 内收敛为共享类 |
| UI-016 | ui-compliance | — | aui 9 文件 | 缺文件头例外注记 | S | grep 断言（注记存在） | 只加注释 |
| QA-2602 | qa-20261026-p0 | S3 | composer | 未就绪回车空投递 | S | E2E（未就绪 Enter 不丢字） | 交互语义若涉取舍→问 |
| QA-2603 | qa-20261026-p0 | S3 | ?new=1 | load 偶发挂起 | S | E2E 可复现性验证 | 若 dev-only 抖动→关闭不改产品 |
| UI-009/010/011 | ui-compliance | S3 | 319 处 M2 存量 | 批量替换 | M×3 | — | 与 §5"不批量替换"冲突→本批不做，见下 |

## 范围冲突说明（§6）

UI-009/010/011（text-[13/11/10px] 共 319 处约 100 文件）属于任务 §5 明确"不批量替换、另行分批"的存量，
与"全部都修"冲突。本批先做上表 15 项；这三项默认排 batch-2（按文件分批、每批截图验证），
若要求本批一起做请明确指示，我再动手。
