# Phase D 交付（测试体系骨架 + P0 首批用例）

## 5.1 P0 E2E `e2e/p0-core.spec.ts`（4 用例，全 mock，零 token）

| 用例 | 断言 | 状态 |
|---|---|---|
| agent 文本流 | 引用文本 + URL adopt `?thread=` + 零 console 错误 + 零失败请求 | 绿（1280×3、768、390） |
| agent tool 调用 | 展开 trace 见 `query_file` + 引用文本 + 同上干净断言 | 绿（同上） |
| agent 中途断流 | 已到文本保留 + 无页面错误（完整收敛标准待产品确认） | 绿（同上） |
| SQL Editor 执行 | `?new=1`/tabstrip 开 tab → NDJSON 行渲染（compact 数组线格式，与 `query.ts:83` 对齐） | 绿（同上） |

稳定性：chromium-1280 连续 3 次 5/5；768/390 各 4-5/5（390 遇到 1 次 dev 懒加载瞬断，重跑即过，属环境抖动，已记录）。
关键调试结论（已沉淀为用例写法）：composer 用 `pressSequentially`（fill 会被 runtime 同步冲掉）；
发送前等 send 按钮 enable（早回车空投递）；断言限定 `main`（dock 面板有同名 composer）；
tool 块必须带 `tool-input-start`（SDK 状态机要求，mock-llm 已同步）；
失败请求白名单仅 favicon/资源加载噪声，JS 错误零容忍。

## 5.2 探索式遍历 `docs/quality/prompts/exploratory-crawl.md`（提示词已交付）

## 5.3 组件/流式

- 真浏览器覆盖已有：中断（abort 用例）、工具调用与引用（tool 用例）、空/失败待 mock-llm `tool-error` 进第二批。
- DOM 渲染器（jsdom/happy-dom + RTL/MSW）未引入：新增依赖改 `package.json`（另一 agent 并行工作中），
  且 repo 约定是 `node:test` 纯逻辑单测。记为提案（待你确认后再装），不静默引入。

## 5.4 视觉/Token

- 复用另一 agent 资产：`npm run lint:tokens`（warning 棘轮）+ `token-baseline.json`，
  不自建重复工具。基线见 `baselines.md`（M1=8/M2=330/M3=0）。
- Storybook：另一 agent 已在 `docs/design/ui-tooling.md` 结论"不引入"，与 Phase A 建议一致——
  维持仅 Playwright 截图对比。

## 5.5 a11y/性能

- `@axe-core/playwright` 已装（registry 需清代理访问），`e2e/axe-core.spec.ts`：
  account-me 2 violations / organizations 2 violations，0 serious+critical（只记数不阻断）。
- `lighthouserc.cjs` 已提交（只收基线，无阈值，待每晚首跑）。

## 5.6 后端

- gateway：`tenant-isolation-matrix.test.ts` 5/5（门级三否决 + 66 路由全分类枚举；
  OpenAPI/Schemathesis 评估见 `chainlake-gateway/docs/quality-backend.md`：暂不引入生成器）。
- connector：`tests/test_execute_whitelist.py` 18/18（`.venv` 跑）；testcontainers 未验证（人工清单）。

## 5.7 评测集 `evals/`

RAG 6 题 + text-to-SQL 3 题（全部"待人工审核"），`check-grounding.py` 全绿
（含计算值真算：north widget 合计 265.45 由 CSV 逐行加总验证，鹰眼发现并修复了
fixture 自相矛盾）；`promptfoo.config.cjs` 骨架已备，实跑待网络+密钥（npx 下载曾超时）。

## 5.8 架构约束

- `.dependency-cruiser.json`（no-circular warn + 跨 feature info）：727 模块/1845 依赖/0 循环/3 跨引用。
- knip：未用文件 104/导出 70（含误报，分诊前不动）。TS baselines 见 `baselines.md`。

## 缺陷产出（只记录）

`docs/audit/qa-20261026-p0.md`：S1 候选（面板 Thread 缺 Provider）+ 2×S3（发送空投递反馈、`?new=1` load 语义）。
