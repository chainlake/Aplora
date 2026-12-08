# 首次基线运行结果（2026-10-26，Phase D 交付时）

> 所有数字都是"现状快照"，只许下降不许上升（warning 级）。任何一项变差
> 先分诊，不为通过而改规则或批量改业务代码。

## console

| 检查 | 命令 | 基线 |
|---|---|---|
| 类型 | `npx tsc --noEmit` | 16 错误（改前即有，零新增） |
| lint | `npm run lint`（oxlint） | 改动文件干净 |
| 设计 token | `npm run lint:tokens`（design-token-guard，另一 agent 资产，复用） | M1_hex_ts=8 / M2_small_text=330 / M3_color_fn=0；inline-style 40 文件；window.confirm 1 文件 |
| 依赖分层 | `depcruise ./src --config .dependency-cruiser.json`（需 `NODE_PATH=node_modules`，见下） | 727 模块 / 1845 依赖 / 循环 0 / 跨 feature info 3（dashboards→ai-agent 图表 spec 共享） |
| 死代码 | `knip --reporter compact` | 未用文件 104 / 未用依赖 1 / 未用 dev 依赖 1 / 未用导出 70 / 未用类型 37（含大量误报，逐条分诊前不删） |
| axe | `e2e/axe-core.spec.ts` | account-me 2 violations（0 serious+critical）；organizations 同 |
| Lighthouse | `lighthouserc.cjs` | 未跑（待每晚/手动首跑） |
| P0 E2E | `e2e/p0-core.spec.ts`（mock 后端） | chromium-1280 上 5/5，连续 3 次一致；三视口感官全量待 CI |
| 长线程画像 | `e2e/long-thread-profile.spec.ts`（固定夹具，当前 warmup+reload 方法） | 见下「长线程画像基线（2026-11-18，item 7）」 |

### 长线程画像基线（2026-11-18，item 7，post-item-1 实测）

方法：`e2e/fixtures/long-thread.ts`（300 消息 / 200 历史会话，零业务数据）+
`e2e/long-thread-profile.spec.ts`（warmup 后 reload 测 load，全量 40k px 扫动测
scroll，跟写一条消息测 stream），chromium-1280 headless，dev server。
本次为 item-1 之后值；item-1 之前无同方法测量（待确认，不补编数字）。

| 场景 | 实测 |
|---|---|
| load（reload，warm 后） | 17 longtasks / 阻塞 8355ms；DOM 15461 节点，transcript 高 39695px |
| scroll（全量 sweep） | 0 longtasks / 阻塞 0ms；p50 20fps（本次与并行任务同机，偏保守；item-2 空载测 60fps，scroll 零 longtask 两次一致） |
| stream（跟写一条） | 0 longtasks / 阻塞 0ms |

结论：与 item-2 `docs/quality/virtualization-profile.md` 一致——不虚拟化
transcript 与外层列表，无新增依赖。scroll fps 若需更严数字，单机空载重跑
（待确认），不阻塞本结论（scroll 零 longtask 两次一致）。

depcruise 调用（npx 免安装，repo 的 TS 须经 NODE_PATH 可见）：

```bash
NODE_PATH=node_modules npx -y -p dependency-cruiser@latest depcruise ./src --config .dependency-cruiser.json --exclude node_modules
```

## gateway

| 检查 | 基线 |
|---|---|
| `npx tsc --noEmit` | 13 × TS2591（基线，未新增；mock-llm/types 改动零新增） |
| `bun test src/api/mock-llm.test.ts` | 7/7 |
| `bun test src/api/tenant-isolation-matrix.test.ts` | 5/5（66 路由全分类，0 未分类） |

## connector（`.venv/bin/python -m pytest`）

| 检查 | 基线 |
|---|---|
| `tests/test_execute_whitelist.py` | 18/18（前缀白名单 + DuckDB 危险语句） |

## 产品缺口（只记录，不修）

1. connector `/execute` 无 statement_timeout / 行数上限 / 扫描量统计。
2. connector MIME 白名单无图片类型（image 检索链路见 feature-inventory KNOW-024）。
3. models 无删除入口（KNOW-035）；metric 无删除入口（KNOW-036，待确认）。
4. S1 候选：dock 面板 Thread 无 `InlineTraceContext.Provider`，
   渲染 assistant 消息即抛错导致 error boundary 空白页（见 `docs/audit/qa-20261026-p0.md`；
   P0 E2E 全绿 run 中未复现，属 race，前端路由分诊队列）。
5. knip 104 未用文件 / 70 未用导出：大概率含动态加载误报，分诊前不动。

## 无法在当前环境验证的事项（人工清单）

- [ ] 真实 Zitadel 登录（`e2e/auth.setup.ts` 选择器）与三角色账号。
- [ ] `E2E_MOCK_LLM=1` 真机联调（单测已过，端到端未跑）。
- [ ] Lighthouse 首跑基线；promptfoo 实跑（`npx` 下载超时，待有网 CI 跑）。
- [ ] testcontainers（connector）——本机未验证 docker 可用性。
- [ ] 无身份 401 由 `verifyBrowserIdentity` 单点保证——需真实 JWKS 环境验证。
