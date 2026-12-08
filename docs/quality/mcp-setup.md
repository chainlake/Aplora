# MCP setup（Playwright + Chrome DevTools）

仓库内 Agent 配置：`.mcp.json`（已提交，团队共享；个人覆盖放用户级 config）。

```json
{
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["-y", "@playwright/mcp@latest", "--headless"] },
    "chrome-devtools": { "command": "npx", "args": ["-y", "chrome-devtools-mcp@latest", "--headless"] }
  }
}
```

字段依据（动手前已核实，2026-10）：Playwright 官方 `playwright.dev/docs/getting-started-mcp`
（`mcpServers` + `command/args`，`--headless` flag）；Chrome 官方
`developer.chrome.com/docs/devtools/agents/get-started/configuration`
（同结构，`--headless`、`--slim` 可选）。版本均用 `@latest` 由 npx 按需拉取，
不锁死（与"不重复引入工具"一致：复用已有 `@playwright/test` 生态）。

## 启动方式

1. `npm run dev`（或 `PLAYWRIGHT_BASE_URL=https://… npx playwright test` 测预览/生产）。
2. 需要看浏览器操作：把对应 entry 的 `--headless` 去掉（headed 需本地显示）。
3. Playwright MCP 复用登录态：`--storage-state e2e/.auth/state.json`
  （需先按 `docs/quality/test-accounts.md` 跑通 `setup` project 生成该文件）。
4. Chrome DevTools MCP 连已有浏览器：`npx chrome-devtools-mcp@latest --help`
   查看 `--wsEndpoint` / `--channel` 等（默认自动起独立 Chrome profile）。

## 分工

- Playwright MCP：脚本化回归、截图、多视口、`storageState` 登录复用。
- Chrome DevTools MCP：console error / 失败请求 / 布局溢出的人工式排查、
  性能（Performance 面板）与无障碍树检查。

Agent 在 `.mcp.json` 里拿不到测试账号密码（`.auth/` 被 gitignore，密码只走环境变量），
见 `test-accounts.md`。
