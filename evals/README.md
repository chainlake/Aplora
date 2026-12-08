# RAG / chatBI 评测集（与 UI 测试分开，Phase D-5.7）

> 状态：题目已起草，**全部标"待人工审核"**；期望答案已用
> `check-grounding.py` 对 fixtures 做过字面验证（无 LLM、零 token），
> 但"题目是否问得对、要点是否完备"必须人工确认后才能当回归基线。

## 运行

```bash
python3 evals/check-grounding.py        # 静态：期望要点能在 fixtures 里找到（现在可跑）
npx promptfoo eval                     # LLM 实跑：换模型/改提示词后的回归对比（待人工验证网络与密钥）
```

框架选型（§9 决策 2 的结论）：**promptfoo**。理由：文件型"问题 + 期望要点 +
引用"断言（contains/regex 首批，llm-rubric 后续）开箱即用，一条命令出对比
报告；Ragas/DeepEval 偏深度语义指标、引入重，且需要真实 LLM 常开，与
"不消耗真实 token"冲突。`promptfoo.config.cjs` 已按该选型写好骨架。

## 题目来源

- RAG：`e2e/fixtures/` 六件套（sales.csv/products.xlsx/brief.docx/report.pdf/chart.png）。
- text-to-SQL：`e2e/fixtures/seed.sql`（`e2e_orders` 表，8 行）。
