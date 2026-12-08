# 探索式遍历提示词（QA Agent 用，Phase D-5.2）

> 只读：不要改任何源码。产物：`docs/audit/qa-YYYYMMDD.md`（格式见
> `docs/quality/roles/qa-agent.md`）+ 截图归档 `docs/audit/screenshots/`。

## 输入

- `docs/quality/feature-inventory.md`（逐条验证）+ `.yaml`（机器核对）
- 登录态：测试账号见 `docs/quality/test-accounts.md`；无账号时用 OIDC stub
  （`e2e/helpers/zitadel-auth.ts`），并在报告头注明登录方式。

## 步骤

1. 从 `/` 开始，按导航 rail 顺序逐页访问（`src/config/nav-config.ts` 为准）。
2. 每页：逐个操作所有可交互元素（按钮/菜单/表单/快捷键/拖拽），每个操作后记录：
   - console error（DevTools Console，红字即记）
   - 失败网络请求（Network 面板 status ≥ 400，白名单：favicon）
   - 无响应（点击 5s 无反馈）、布局溢出（横向滚动条/元素重叠）、缺失状态（loading/empty/error/无权限/长文本）
   - 截图：异常必截（`docs/audit/screenshots/<date>-<id>.png`），正常 P0 截关键态。
3. 每个角色各跑一遍可见性差异：platform_admin / org:admin / org:member
   （至少抽查 SET-004/005/006/007/035/036/037/038 + DASH-021/031）。
4. 三个视口各跑一遍 P0：1280 / 768 / 390（Playwright project 名即视口）。
5. 暗色模式抽查 P0 页（主题切换见 NAV-011）。

## 缺陷格式（与分诊模板同构）

`ID | 严重级别(S1–S4) | 位置 | 现象 | 复现/证据 | 建议 | 是否需要产品决策`

- S1：白屏/崩溃/数据错写；S2：核心链路断/鉴权绕过嫌疑；S3：状态缺失/文案错/样式破；
  S4：建议优化。级别拿不准就标高一级，交分诊降级。

## 明确不做的事

- 不修代码、不为了复现改配置；mock 后端只用于"已知的外部依赖不可用"并注明。
- 预期不确定的条目对照 inventory 的"待确认"，不要自行判定 pass/fail，记"待确认"。
