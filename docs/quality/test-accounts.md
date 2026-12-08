# E2E 测试账号（compose 自带，无需人工准备）

> 不得把任何真实密钥写入仓库。本文件只定义变量名，不放任何凭证值。

## 默认路径：better-auth（compose 一键启动）

`docker compose up` 自带完整身份栈（网关内嵌 better-auth，无外部 IdP）。
测试账号按需创建，无需提前准备：

| 变量 | 说明 |
|---|---|
| `E2E_TEST_EMAIL` / `E2E_TEST_PASSWORD` | 测试账号邮箱+密码。不存在时 `auth.setup.ts` 会先调 sign-up API 自动创建，再走真实 UI 登录 |
| `PLAYWRIGHT_BASE_URL` | 被测地址。compose 用 `http://localhost:8080`；默认 `http://localhost:5173`（`npm run dev` + mock） |

```bash
cp .env.example .env   # 填好 REQUIRED 项（compose 首次启动需要）
docker compose up --build -d
E2E_TEST_EMAIL=e2e@example.com E2E_TEST_PASSWORD='Test1234!' \
PLAYWRIGHT_BASE_URL=http://localhost:8080 \
  npx playwright test e2e/real-backend.spec.ts --project=chromium-1280
```

`auth.setup.ts` 先读 `/api/public/auth-config` 判定 provider：
`better-auth` 走真实表单登录并落盘 `e2e/.auth/state.json`
（三个视口 project 自动复用）；无变量时 setup 是 passing no-op，
各 spec 回退到 OIDC stub（`e2e/helpers/zitadel-auth.ts`，零外部流量）。

## 遗留路径：Zitadel（外部 IdP，仅回归用）

| 变量 | 说明 |
|---|---|
| `E2E_TEST_MFA_SECRET` | 可选；账号若开 MFA，用 TOTP secret 自助过码 |
| `VITE_ZITADEL_AUTHORITY` / `VITE_ZITADEL_CLIENT_ID` | 已有（`env.example.txt`），`auth.setup.ts` 的 Zitadel 分支跳转靠它 |

需要准备的账号/组织（请人工在 Zitadel + console 里建）：测试组织
（如 `e2e-qa`）+ 测试项目（含 `e2e_orders` 只读连接，见
`e2e/fixtures/seed.sql`）。账号密码走环境变量注入 CI；
`e2e/.auth/` 已 gitignore，绝不提交。
