// Phase D-5.7 — promptfoo 骨架（模板，待人工验证后启用）。
// 实跑需要：真实 gateway（E2E_MOCK_LLM=0）+ 只读测试库 + 密钥经环境变量。
// 评测前 cases 必须先过人工审核（evals/cases/*.yaml 全部标草稿）。
module.exports = {
  // providers: [{ id: 'openai:gpt-4o', config: { apiBaseUrl: process.env.E2E_GATEWAY_URL } }],
  // 实际走 gateway chat 接口的 provider shim 待联调时补（网络+密钥就绪后）。
  prompts: ['evals/cases/rag.yaml', 'evals/cases/text-to-sql.yaml'],
  defaultTest: {
    assert: [
      { type: 'javascript', value: 'output.includes("sales.csv") || output.includes("265.45")' }
    ]
  }
};
