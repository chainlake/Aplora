import { DEFAULT_AGENT_PROFILE } from './profiles';

/**
 * Request-mode classification (extracted from service.ts, zero behavior
 * change). Cheap regex routing before any model call: greetings and
 * capability questions are answered without tools, everything else runs
 * the full analysis path (data tools + system prompt + ReAct loop).
 */
export type AgentRequestMode = 'smalltalk' | 'capabilities' | 'analysis';

function normalizeMessage(message: string): string {
  return message
    .trim()
    .toLowerCase()
    .replace(/[!?.。,，！？]+$/g, '')
    .trim();
}

export function classifyAgentRequest(message: string): AgentRequestMode {
  const normalized = normalizeMessage(message);

  if (
    /^(?:hi|hello|hey|good (?:morning|afternoon|evening)|thanks|thank you|bye|goodbye|你好|您好|嗨|哈喽|早上好|下午好|晚上好|谢谢|再见)$/.test(
      normalized
    )
  ) {
    return 'smalltalk';
  }

  if (
    /^(?:help|what can you do|how can you help(?: me)?|what do you do|how (?:do|can) i use (?:this|you)|capabilities|你能做什么|你可以做什么|你会做什么|怎么用|如何使用|帮助|有什么功能)$/.test(
      normalized
    )
  ) {
    return 'capabilities';
  }

  return 'analysis';
}

export function smalltalkReply(message: string): string {
  return /[\u3400-\u9fff]/.test(message)
    ? '你好！我是 Chainlake 的 AI 助手。我可以帮你分析数据、创建可视化图表，以及探索已连接的数据源中的信息。请问有什么可以帮你的？'
    : 'Hello! I’m the Chainlake AI Agent. I can help with SQL, data analysis, finding tables and views, running read-only queries, and creating visualizations. What would you like to explore?';
}

/**
 * Models occasionally place emoji before a heading or a capability label despite
 * the presentation instruction. Strip only those structural leading emoji while
 * preserving an optional emoji used naturally inside conversational prose.
 */
export function normalizeAgentPresentation(message: string): string {
  const emoji = '\\p{Extended_Pictographic}[\\p{Extended_Pictographic}\\uFE0F\\u200D]*';
  const markdownPrefix = '(\\s*(?:[-*+]\\s+|\\d+[.)]\\s+|#{1,6}\\s+))';

  return message
    .replace(new RegExp(`^${markdownPrefix}${emoji}(?:\\s+|$)`, 'gmu'), '$1')
    .replace(new RegExp(`^(\\s*)${emoji}(?:\\s+)(?=[^\\n]*(?:\\s[—–-]\\s|:\\s))`, 'gmu'), '$1');
}

export const CAPABILITIES_PROMPT = `${DEFAULT_AGENT_PROFILE.instructions}

The user is asking only for orientation or product capabilities. Answer concisely in no more than five sentences. Do not call tools, inspect metadata, claim which live datasets are available, or make factual claims about the user's data. Explain the kinds of data analysis you can help with and invite a specific follow-up.`;

export const NO_DATA_SOURCE_PROMPT = `${DEFAULT_AGENT_PROFILE.instructions}

No data source is currently connected to this workspace, so you have no tools available for querying data, listing tables/schemas, or creating charts right now — do not claim to run a query, invent results, or reference specific tables or values.
Still answer the user's message normally: introduce yourself, make conversation, and explain what you'll be able to do once a data source is connected.
Only if the user's request actually requires data access, briefly (1–2 sentences) explain that no data source is connected yet and that they can add one from the "Add data source" button in the Data Explorer sidebar. Do not repeat this explanation if the user is just making conversation.`;
