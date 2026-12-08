# Phase B 交付（浏览器自动化基础设施）

## 做了什么

- `playwright.config.ts`：`PLAYWRIGHT_BASE_URL` 可配；三个视口 project
  （chromium-1280 / 768 / 390）+ `setup` project（登录态捕获，前置依赖）；
  `trace`/`screenshot`/`video` 仅失败保留；CI 下 retries=2；缺 state 文件
  时自动回退（不报错）。`--list` 验证：115 tests / 21 files。
- `.mcp.json`：Playwright MCP + Chrome DevTools MCP（字段按两家官方文档核实）。
  `docs/quality/mcp-setup.md`：启动/分工说明。
- 登录态复用：`e2e/auth.setup.ts`（有变量则真实 OIDC 登录写
  `e2e/.auth/state.json`，无变量则 passing no-op 回退 OIDC stub）；
  `.gitignore` 已排除 `.auth/`；`docs/quality/test-accounts.md` 定义变量名与待建账号。
- Mock LLM：gateway `src/api/mock-llm.ts` + `src/index.ts` env-gated 钩子 +
  `src/types.ts` 的 `E2E_MOCK_LLM`；5 场景 × 双协议（v1 SSE / v2 UIMessage，
  chunk 形状对照 `ai@7` 类型与 console 消费端逐字核对）；
  `src/api/mock-llm.test.ts` 7 用例全过；`docs/quality/mock-llm.md`。
- Fixtures：`e2e/fixtures/`（csv/xlsx/docx/pdf/png/seed.sql + `generate.py` + README），
  虚构数据，与 mock 固定数字同源。

## 验证结果

- gateway：`bun test src/api/mock-llm.test.ts` 7 pass；`tsc` 保持 13 TS2591 基线（无新增）。
- console：`tsc` 16 错误与改前逐行一致（零新增）；`oxlint` 改动文件干净；
  `playwright test --list` 115 tests 列出正常。
- 未跑真实浏览器 headed / 真实 Zitadel / 真实 gateway 联调（见下）。

## 无法在当前环境验证的事项（人工清单）

- [ ] `e2e/auth.setup.ts` 的 Zitadel 登录选择器（需真实 Zitadel 跑一遍）
- [ ] `E2E_MOCK_LLM=1` 下 gateway 真机起服 + console 联调（本地只有单测）
- [ ] headed 浏览器录像/截图人工确认（当前环境只有 `--list`）
- [ ] 三个角色测试账号与测试组织的准备（`test-accounts.md` 清单）
