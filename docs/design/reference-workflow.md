# 参考 → 实现标准流程

> 输入：一张参考截图（可附一句目标说明）。输出：落地的 React 实现 + 截图自检报告。
> 全程遵守 `docs/design/DESIGN.md`；本流程只描述步骤，不引入新依赖。

## 1. 参考解析（Agent 先行）

1. 用户给出参考截图后，Agent 先输出《设计解析》，使用模板
   `docs/design/templates/reference-analysis.md`，**不要直接写代码**。
2. 解析必须包含：布局结构、各区域尺寸/间距估计、字号层级、颜色→我方 token 映射
   （映射不上 uwe 项单独列出）、可见的全部状态、推测的交互细节、
   与 Chainlake 设计语言的冲突点、需要用户决定的问题清单。
3. 用户只需**纠正解析**，不需要自己组织描述。
4. 演示示例：`docs/design/demo/reference-analysis-demo.md`
   （以 `e2e/screenshots/supa-header-agent-light.png` 为对象）。

## 2. 静态 mockup（确认解析后）

1. 解析确认后，先产出**单文件 HTML mockup**，存放 `docs/design/reference/`：
   - 直接引用现有 token 值（从 `chainlake.css` 拷贝 oklch，不引入新色）；
   - 覆盖关键状态（default / hover / loading / empty / error，至少静态呈现）；
   - 风格参照（用户将提供的）`docs/design/reference/chainlake-nav-mockup.html`。
2. 用户确认 mockup 后才落到 React。mockup 仅作过渡资产，不入库长期维护。

## 3. 多方案（有分歧时）

- 存在明显不同取舍（如密度/层级/交互路径）时，一次给 **2–3 个变体**（同为单文件 HTML），
  每个注明取舍与推荐项。
- 没有明显分歧时不强行出多方案，直接单方案推进。

## 4. 落到 React

- 遵守 DESIGN：复用 `src/components/ui/` 现组件，不新增 token（`--text-dense` 除外，需走 D7 确认）、
  不引入新 UI 库；新增自定义组件需书面理由。
- 删除/断开类确认一律 `ConfirmDeleteDialog` 对应 L1/L2/L3；文案进 `locales/en|zh.json`。

## 5. 截图自检（Playwright，既有设施复用）

1. 用 `playwright.config.ts` 现有三项目（`chromium-1280/768/390`）+ 亮/暗两种主题截图。
   登录态：CI 用 `e2e/.auth/state.json`，本地无测试账号时用 `e2e/helpers/zitadel-auth.ts` OIDC stub；
   跑不起来时按 §7 降级，**不要假装做过**。
2. Agent 把实现截图与参考图/mockup **并排对照**，按 DESIGN §9 清单逐项列差异，自行修正，
   最多迭代 **3 轮**；仍消不掉的差异列出并交用户决定。
3. 视觉回归断言（`toHaveScreenshot`）暂不引入——现有 e2e 为 `page.screenshot()` 人工对照模式，
   保持不变（D4 不引入 Storybook 联动结论）。

## 6. 完成报告（随 PR/提交附）

- 改动范围（文件列表）、使用的组件与 token；
- 三视口 × 双主题截图（或按 §7 注明缺失项）；
- DESIGN §9 自检清单结果（逐项是/否）；
- 未解决的差异 + 需产品决策项。

## 7. 环境降级规则

- 无浏览器 / 无登录态时：截图步骤标记"待人工执行"，并给出精确步骤
  （URL、账号、视口、主题、截哪几块）；
- 仅基于代码的结论必须标注"未经渲染验证"。
