// Per-model LiteLLM transport verification (core acceptance for Batch 4).
//
// Runs in an environment that can reach LiteLLM (e.g. after
// `kubectl port-forward svc/litellm -n chainlake 4000:4000`) and, with --db,
// one that can reach Postgres (CHAINLAKE_PG_URL, same as scripts/migrate).
//
//   LITELLM_MASTER_KEY=... bun run scripts/verify-litellm-models.ts \
//     --litellm-url http://localhost:4000 --db
//
// Model source (at least one required):
//   --models a,b,c   explicit model ids (= LiteLLM model_name = DB model col)
//   --config <path>  litellm-config.yaml (checks out `- model_name:` lines)
//   --db             active ai_shared_models rows (the real "every platform model")
// Other flags: --api-key <k> (else LITELLM_MASTER_KEY), --runs <n> (latency,
// default 3), --only <case> (run one case), --json (machine output).
// Exit 0 = no FAIL; SKIP/MANUAL never fail the run.
import postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { buildDatabaseUrlFromEnv } from '../src/lib/db-postgres-adapter';

type Status = 'PASS' | 'FAIL' | 'SKIP' | 'MANUAL';
interface CaseResult {
  status: Status;
  detail: string;
}

const args = process.argv.slice(2);
function flag(name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
const LITELLM_URL = (flag('--litellm-url') ?? 'http://localhost:4000').replace(/\/$/, '');
const API_KEY = flag('--api-key') ?? process.env.LITELLM_MASTER_KEY ?? '';
const RUNS = Number(flag('--runs') ?? '3') || 3;
const ONLY = flag('--only');
const JSON_OUT = args.includes('--json');
if (!API_KEY) {
  console.error('Missing key: pass --api-key or set LITELLM_MASTER_KEY.');
  process.exit(2);
}

async function loadModels(): Promise<string[]> {
  const explicit = flag('--models');
  if (explicit) return explicit.split(',').map((s) => s.trim()).filter(Boolean);
  const models = new Set<string>();
  const configPath = flag('--config');
  if (configPath) {
    for (const line of readFileSync(configPath, 'utf-8').split('\n')) {
      const m = line.match(/^\s*-\s*model_name:\s*["']?([^"'\s]+)["']?\s*$/);
      if (m) models.add(m[1]);
    }
  }
  if (args.includes('--db')) {
    const explicitUrl = process.env.CHAINLAKE_PG_URL;
    const sql = explicitUrl
      ? postgres(explicitUrl, { ssl: 'require', max: 1 })
      : postgres(buildDatabaseUrlFromEnv(), { max: 1 });
    const rows = await sql<{ model: string }[]>`SELECT model FROM ai_shared_models WHERE enabled = 1`;
    await sql.end();
    for (const row of rows) models.add(row.model);
  }
  return [...models];
}

interface ChatBody {
  model: string;
  messages: Record<string, unknown>[];
  stream?: boolean;
  max_tokens?: number;
  temperature?: number;
  tools?: unknown[];
  tool_choice?: unknown;
  stream_options?: Record<string, unknown>;
  [key: string]: unknown;
}

async function postChat(body: ChatBody, signal?: AbortSignal): Promise<Response> {
  return fetch(`${LITELLM_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify(body),
    signal
  });
}

interface StreamRead {
  ok: boolean;
  status: number;
  chunks: Record<string, unknown>[];
  rawSnippet: string;
  ttftMs: number | null;
  totalMs: number;
}

async function readStream(res: Response, signal?: AbortSignal): Promise<StreamRead> {
  const out: StreamRead = { ok: res.ok, status: res.status, chunks: [], rawSnippet: '', ttftMs: null, totalMs: 0 };
  const t0 = Date.now();
  if (!res.ok || !res.body) {
    out.rawSnippet = (await res.text()).slice(0, 500);
    out.totalMs = Date.now() - t0;
    return out;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let firstContent = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (signal?.aborted) break;
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const payload = t.slice(5).trim();
      if (payload === '[DONE]') continue;
      try {
        const chunk = JSON.parse(payload) as Record<string, unknown>;
        out.chunks.push(chunk);
        const delta = (chunk.choices as Array<{ delta?: Record<string, unknown> }> | undefined)?.[0]?.delta;
        if (!firstContent && delta && (typeof delta.content === 'string' || typeof (delta as Record<string, unknown>).reasoning_content === 'string' || typeof (delta as Record<string, unknown>).reasoning === 'string')) {
          firstContent = true;
          out.ttftMs = Date.now() - t0;
        }
      } catch {
        if (!out.rawSnippet) out.rawSnippet = payload.slice(0, 500);
      }
    }
  }
  out.totalMs = Date.now() - t0;
  return out;
}

function deltaOf(chunk: Record<string, unknown>): Record<string, unknown> {
  return ((chunk.choices as Array<{ delta?: Record<string, unknown> }> | undefined)?.[0]?.delta ?? {}) as Record<string, unknown>;
}
function finishOf(chunk: Record<string, unknown>): string | undefined {
  const c = (chunk.choices as Array<{ finish_reason?: unknown }> | undefined)?.[0];
  return typeof c?.finish_reason === 'string' ? c.finish_reason : undefined;
}
function snippet(v: unknown): string {
  return JSON.stringify(v)?.slice(0, 300) ?? '';
}

// Mirrors inferVisionSupport (src/agents/models.ts) so the vision case runs
// exactly for the models the gateway would send images to.
const VISION_RE = /gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-4-vision|o1|o3|claude|gemini|pixtral|qwen.*vl|llama.*vision|glm-4v/i;
const RESPONSES_FAMILY_RE = /luna|spark/i;
const DEEPSEEK_FAMILY_RE = /deepseek/i;
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const clockTool = {
  type: 'function',
  function: { name: 'get_time', description: 'Return the current time.', parameters: { type: 'object', properties: { tz: { type: 'string' } } } }
};
const cityTool = {
  type: 'function',
  function: {
    name: 'lookup_city',
    description: 'Look up a city.',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
  }
};
function deepTool(): unknown {
  // >10 nesting levels: trips the Responses-API schema depth limit the
  // gateway's isResponsesForTools works around (service.ts).
  let schema: Record<string, unknown> = { type: 'string' };
  for (let i = 0; i < 12; i++) schema = { type: 'object', properties: { nested: schema } };
  return { type: 'function', function: { name: 'render_dashboard', description: 'Deep schema probe.', parameters: schema } };
}

type Ctx = { model: string };
const cases: Record<string, (ctx: Ctx) => Promise<CaseResult>> = {
  // 1. streaming text
  'stream-text': async ({ model }) => {
    const res = await postChat({ model, messages: [{ role: 'user', content: 'Reply with exactly: ok' }], stream: true, max_tokens: 64, temperature: 0 }, AbortSignal.timeout(120_000));
    const s = await readStream(res);
    if (!s.ok) return { status: 'FAIL', detail: `HTTP ${s.status}: ${s.rawSnippet}` };
    const text = s.chunks.map((c) => String(deltaOf(c).content ?? '')).join('');
    if (!text.trim()) return { status: 'FAIL', detail: 'stream ended with no content' };
    return { status: 'PASS', detail: `content=${JSON.stringify(text.slice(0, 60))} chunks=${s.chunks.length}` };
  },
  // 2. reasoning stream (also records which field carried it)
  'reasoning-stream': async ({ model }) => {
    const res = await postChat({ model, messages: [{ role: 'user', content: 'Think step by step: what is 17*23? Reply with the number.' }], stream: true, max_tokens: 512, temperature: 0 }, AbortSignal.timeout(120_000));
    const s = await readStream(res);
    if (!s.ok) return { status: 'FAIL', detail: `HTTP ${s.status}: ${s.rawSnippet}` };
    const viaContent = s.chunks.some((c) => typeof deltaOf(c).reasoning_content === 'string' && (deltaOf(c).reasoning_content as string).length > 0);
    const viaLegacy = !viaContent && s.chunks.some((c) => typeof deltaOf(c).reasoning === 'string' && (deltaOf(c).reasoning as string).length > 0);
    if (viaContent) return { status: 'PASS', detail: 'reasoning_content present (no rewrite needed)' };
    if (viaLegacy) return { status: 'PASS', detail: 'only legacy `reasoning` field — rewriteReasoningSseLine still required' };
    return { status: 'FAIL', detail: 'no reasoning delta of either shape (model may be non-reasoning — confirm before deleting compat code)' };
  },
  // 3. tool roundtrip (+ DeepSeek reasoning_content echo split)
  'tool-roundtrip': async ({ model }) => {
    const first = await postChat({ model, messages: [{ role: 'user', content: 'What time is it? Call get_time.' }], tools: [clockTool], tool_choice: 'auto', max_tokens: 512, temperature: 0 }, AbortSignal.timeout(120_000));
    if (!first.ok) return { status: 'FAIL', detail: `leg1 HTTP ${first.status}: ${(await first.text()).slice(0, 300)}` };
    const f = (await first.json()) as { choices?: Array<{ message?: { tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>; reasoning_content?: string } }> };
    const call = f.choices?.[0]?.message?.tool_calls?.[0];
    if (!call) return { status: 'FAIL', detail: `leg1 returned no tool_call: ${snippet(f)}` };
    const reasoning = f.choices?.[0]?.message?.reasoning_content;
    const legs: Array<{ label: string; echoReasoning: boolean }> = [{ label: 'echo', echoReasoning: true }];
    // DeepSeek thinking mode 400s when reasoning is not echoed back with tools.
    if (DEEPSEEK_FAMILY_RE.test(model)) legs.push({ label: 'no-echo', echoReasoning: false });
    const notes: string[] = [];
    for (const leg of legs) {
      const assistant: Record<string, unknown> = { role: 'assistant', content: null, tool_calls: [{ id: call.id, type: 'function', function: call.function }] };
      if (leg.echoReasoning && typeof reasoning === 'string' && reasoning) assistant.reasoning_content = reasoning;
      const second = await postChat({
        model,
        messages: [{ role: 'user', content: 'What time is it? Call get_time.' }, assistant, { role: 'tool', tool_call_id: call.id ?? '', content: '{"time":"12:00"}' }],
        max_tokens: 256, temperature: 0
      }, AbortSignal.timeout(120_000));
      if (!second.ok) {
        notes.push(`${leg.label}: HTTP ${second.status} ${(await second.text()).slice(0, 200)}`);
        continue;
      }
      const sj = (await second.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
      notes.push(`${leg.label}: ok (${snippet(sj.choices?.[0]?.message?.content)})`);
    }
    const failed = notes.some((n) => n.includes('HTTP'));
    if (failed && legs.length === 1) return { status: 'FAIL', detail: notes.join(' | ') };
    // For DeepSeek the no-echo leg documents whether ReasoningLedger echo is still required.
    return { status: failed ? 'FAIL' : 'PASS', detail: notes.join(' | ') };
  },
  // 4. parallel tool calls
  'parallel-tools': async ({ model }) => {
    const res = await postChat({ model, messages: [{ role: 'user', content: 'Look up Paris and Tokyo with lookup_city, one call per city.' }], tools: [cityTool], tool_choice: 'auto', max_tokens: 512, temperature: 0 }, AbortSignal.timeout(120_000));
    if (!res.ok) return { status: 'FAIL', detail: `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}` };
    const j = (await res.json()) as { choices?: Array<{ message?: { tool_calls?: Array<{ function?: { arguments?: string } }> } }> };
    const calls = j.choices?.[0]?.message?.tool_calls ?? [];
    let intact = 0;
    for (const c of calls) {
      try {
        const a = JSON.parse(c.function?.arguments ?? '') as { city?: string };
        if (a.city) intact++;
      } catch { /* truncated args */ }
    }
    if (calls.length >= 2 && intact >= 2) return { status: 'PASS', detail: `${calls.length} calls, all args parse` };
    return { status: 'FAIL', detail: `${calls.length} calls, ${intact} parseable: ${snippet(j)}` };
  },
  // 5. truncation must surface finish_reason length (gateway skips executing cut args)
  truncation: async ({ model }) => {
    const res = await postChat({ model, messages: [{ role: 'user', content: 'Call get_time and explain daylight saving history at length.' }], tools: [clockTool], stream: true, max_tokens: 8, temperature: 0 }, AbortSignal.timeout(120_000));
    const s = await readStream(res);
    if (!s.ok) return { status: 'FAIL', detail: `HTTP ${s.status}: ${s.rawSnippet}` };
    const reasons = s.chunks.map(finishOf).filter(Boolean);
    const last = reasons[reasons.length - 1];
    if (last === 'length') return { status: 'PASS', detail: 'finish_reason=length reached gateway' };
    return { status: 'FAIL', detail: `finish_reason=${last ?? '(none)'} — gateway truncation guard would misfire` };
  },
  // 6. streaming usage on the final chunk (gateway persistModelUsage depends on it)
  usage: async ({ model }) => {
    const res = await postChat({ model, messages: [{ role: 'user', content: 'Say hi.' }], stream: true, max_tokens: 64, temperature: 0, stream_options: { include_usage: true } }, AbortSignal.timeout(120_000));
    const s = await readStream(res);
    if (!s.ok) return { status: 'FAIL', detail: `HTTP ${s.status}: ${s.rawSnippet}` };
    const withUsage = s.chunks.filter((c) => (c as { usage?: unknown }).usage);
    if (withUsage.length) return { status: 'PASS', detail: `usage on final chunk: ${snippet((withUsage[withUsage.length - 1] as { usage: unknown }).usage)}` };
    return { status: 'FAIL', detail: 'no usage object in any chunk — persistModelUsage would record null' };
  },
  // 7. deep tool schema (Responses family only — decides isResponsesForTools future)
  'deep-schema': async ({ model }) => {
    if (!RESPONSES_FAMILY_RE.test(model)) return { status: 'SKIP', detail: 'not a Responses-family model' };
    const res = await postChat({ model, messages: [{ role: 'user', content: 'Say hi.' }], tools: [deepTool()], max_tokens: 64, temperature: 0 }, AbortSignal.timeout(120_000));
    if (res.ok) return { status: 'PASS', detail: 'deep schema accepted — shallow-tool workaround may be removable' };
    return { status: 'FAIL', detail: `HTTP ${res.status}: ${(await res.text()).slice(0, 300)} — workaround still required` };
  },
  // 8. vision passthrough (only models the gateway sends images to)
  vision: async ({ model }) => {
    if (!VISION_RE.test(model)) return { status: 'SKIP', detail: 'gateway never sends images here' };
    const res = await postChat({
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'What is in this image? Reply in 5 words.' }, { type: 'image_url', image_url: { url: TINY_PNG } }] }],
      max_tokens: 64, temperature: 0
    }, AbortSignal.timeout(120_000));
    if (res.ok) return { status: 'PASS', detail: 'image_url accepted' };
    return { status: 'FAIL', detail: `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}` };
  },
  // 9. client disconnect (cannot assert server-side; check LiteLLM logs)
  cancel: async ({ model }) => {
    const ctl = new AbortController();
    const res = await postChat({ model, messages: [{ role: 'user', content: 'Count slowly from 1 to 100.' }], stream: true, max_tokens: 2048, temperature: 0 }, ctl.signal);
    if (res.ok && res.body) {
      await res.body.getReader().read();
      ctl.abort();
    }
    return { status: 'MANUAL', detail: 'stream aborted after first chunk — confirm in LiteLLM logs that upstream spend stopped' };
  },
  // 10. error mapping
  'error-mapping': async ({ model }) => {
    const res = await postChat({ model: `${model}-does-not-exist-xyz`, messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 }, AbortSignal.timeout(60_000));
    if (res.status >= 400 && res.status < 500) return { status: 'PASS', detail: `unknown id -> HTTP ${res.status}: ${(await res.text()).slice(0, 200)}` };
    return { status: 'FAIL', detail: `unknown id -> HTTP ${res.status} (expected 4xx)` };
  },
  // 11. latency (report only — no auto threshold; compare against [agent-ttft] history)
  latency: async ({ model }) => {
    const ttfts: number[] = [];
    const totals: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const res = await postChat({ model, messages: [{ role: 'user', content: 'Reply with exactly: ok' }], stream: true, max_tokens: 16, temperature: 0 }, AbortSignal.timeout(120_000));
      const s = await readStream(res);
      if (!s.ok || s.ttftMs === null) return { status: 'FAIL', detail: `run ${i + 1}: HTTP ${s.status} ${s.rawSnippet}` };
      ttfts.push(s.ttftMs);
      totals.push(s.totalMs);
    }
    const q = (a: number[], p: number): number => a.sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor((p / 100) * a.length))];
    return { status: 'PASS', detail: `ttft median=${q(ttfts, 50)}ms p95=${q(ttfts, 95)}ms | total median=${q(totals, 50)}ms p95=${q(totals, 95)}ms (n=${RUNS})` };
  }
};

const order = ['stream-text', 'reasoning-stream', 'tool-roundtrip', 'parallel-tools', 'truncation', 'usage', 'deep-schema', 'vision', 'cancel', 'error-mapping', 'latency'];
const selected = ONLY ? order.filter((c) => c === ONLY) : order;
if (ONLY && !selected.length) {
  console.error(`Unknown case: ${ONLY}. Known: ${order.join(', ')}`);
  process.exit(2);
}

const models = await loadModels();
if (!models.length) {
  console.error('No models: pass --models, --config, or --db.');
  process.exit(2);
}

const matrix: Record<string, Record<string, CaseResult>> = {};
for (const model of models) {
  matrix[model] = {};
  for (const name of selected) {
    try {
      matrix[model][name] = await cases[name]({ model });
    } catch (error) {
      matrix[model][name] = { status: 'FAIL', detail: `client error: ${error instanceof Error ? error.message : error}` };
    }
    if (!JSON_OUT) console.log(`${matrix[model][name].status.padEnd(6)} ${model} :: ${name} — ${matrix[model][name].detail}`);
  }
}

if (JSON_OUT) {
  console.log(JSON.stringify({ litellm: LITELLM_URL, models, matrix }, null, 2));
} else {
  console.log('\nmodel \\ case\t' + selected.join('\t'));
  for (const model of models) {
    console.log(`${model}\t` + selected.map((c) => matrix[model][c].status).join('\t'));
  }
}
const fails = Object.values(matrix).flatMap((m) => Object.values(m)).filter((r) => r.status === 'FAIL').length;
if (fails) {
  console.error(`\n${fails} FAIL case(s).`);
  process.exit(1);
}
console.log('\nNo FAIL cases.');
