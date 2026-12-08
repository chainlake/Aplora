# 测试账号与测试组织（待人工准备）

> 不得把任何真实密钥写入仓库。本文件只定义变量名，不放任何凭证值。

## 环境变量

| 变量 | 说明 |
|---|---|
| `E2E_TEST_EMAIL` / `E2E_TEST_PASSWORD` | Zitadel 测试账号（建议 `platform_admin`，覆盖面最大） |
| `E2E_TEST_MFA_SECRET` | 可选；账号若开 MFA，用 TOTP secret 自助过码 |
| `PLAYWRIGHT_BASE_URL` | 被测地址，默认 `http://localhost:5173` |
| `VITE_ZITADEL_AUTHORITY` / `VITE_ZITADEL_CLIENT_ID` | 已有（`.env.pages.example`），`auth.setup.ts` 跳转即靠它 |

## 需要准备的账号/组织（请人工在 Zitadel + console 里建）

1. 测试组织（如 `e2e-qa`）+ 测试项目（含 `e2e_orders` 只读连接，见 `e2e/fixtures/seed.sql`）。
2. 三个角色账号：`platform_admin`、`org:admin`、`org:member`（租户隔离矩阵与角色差异用例共用）。
3. 账号密码走环境变量或 Infisical 注入 CI；`e2e/.auth/` 已 gitignore，绝不提交。

## 登录态复用

`npx playwright test --project=setup`（需先设好上面变量）→ 写
`e2e/.auth/state.json` → 三个视口 project 自动复用。
无变量时 setup 是 passing no-op，各 spec 回退到 OIDC stub
（`e2e/helpers/zitadel-auth.ts`，零外部流量）。

## 待人工验证

- [ ] 真实 Zitadel 登录选择器（`e2e/auth.setup.ts` 按标准登录 UI 编写，未用真实环境跑过）
- [ ] 三个角色账号 + 测试组织是否就绪
- [ ] CI 侧变量注入方式（沿用 Infisical 或 GitHub Secrets，Phase F 定）
