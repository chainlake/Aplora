/**
 * bench-serialization.mjs
 *
 * Measures the duration of every synchronous operation inside reasoningAwareFetch
 * and the tool-result JSON.stringify that feed into ToolMessage.content, across
 * a simulated multi-round ReAct loop with realistic payload sizes.
 *
 * This script reproduces the exact code paths from service.ts without any
 * network calls.  Run with:
 *
 *   node scripts/bench-serialization.mjs
 *
 * Output is a JSON array (one object per round) printed to stdout, plus a
 * summary table printed to stderr.
 */

// ---------------------------------------------------------------------------
// Minimal replica of the code paths under test
// ---------------------------------------------------------------------------

/** Replica of ReasoningLedger.apply() from service.ts */
function ledgerApply(messages, byToolCallId) {
  return messages.map((message) => {
    if (!message || typeof message !== 'object') return message;
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) return message;
    if (typeof message.reasoning_content === 'string' && message.reasoning_content) return message;
    const toolCallIds = message.tool_calls
      .map(call => call?.id)
      .filter(Boolean);
    const reasoning = toolCallIds.map(id => byToolCallId.get(id)).find(Boolean);
    if (!reasoning) return message;
    return { ...message, reasoning_content: reasoning };
  });
}

/**
 * Single timing run of the reasoningAwareFetch synchronous block.
 * Receives the JSON string exactly as LangChain would produce it (no
 * reasoning_content yet), applies the ledger, and re-serializes.
 * Returns { parse_ms, apply_ms, stringify_ms, syncBlock_ms, bodyBefore, bodyAfter }.
 */
function measureFetchBlock(bodyStr, byToolCallId) {
  const t0 = performance.now();
  const body = JSON.parse(bodyStr);
  const t1 = performance.now();

  if (Array.isArray(body.messages) && body.messages.length) {
    body.messages = ledgerApply(body.messages, byToolCallId);
  }
  const t2 = performance.now();

  const newBodyStr = JSON.stringify(body);
  const t3 = performance.now();

  return {
    parse_ms: t1 - t0,
    apply_ms: t2 - t1,
    stringify_ms: t3 - t2,
    syncBlock_ms: t3 - t0,
    bodyBefore_bytes: bodyStr.length,
    bodyAfter_bytes: newBodyStr.length,
  };
}

// ---------------------------------------------------------------------------
// Realistic data generators
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `You are an expert SQL analyst for blockchain data.
Available databases include ethereum, bitcoin, polygon, arbitrum.
Always verify table existence before querying. Use LIMIT clauses. Write read-only SELECT queries.
When uncertain about column names, inspect the schema first.
Provide final answers in clear, structured markdown with data highlights.
`.repeat(12); // ~3 KB

const TOOL_DEFS = [
  { type: 'function', function: { name: 'list_databases', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'list_tables', parameters: { type: 'object', properties: { database: { type: 'string' } }, required: ['database'] } } },
  { type: 'function', function: { name: 'get_table_schema', parameters: { type: 'object', properties: { database: { type: 'string' }, table: { type: 'string' } }, required: ['database', 'table'] } } },
  { type: 'function', function: { name: 'run_select_query', parameters: { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] } } },
  { type: 'function', function: { name: 'render_chart', parameters: { type: 'object', properties: { sql: { type: 'string' }, chartType: { type: 'string', enum: ['bar', 'line', 'area', 'pie', 'donut', 'scatter'] }, title: { type: 'string' }, xAxis: { type: 'string' }, yAxis: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] } }, required: ['sql', 'chartType', 'xAxis', 'yAxis'] } } },
  { type: 'function', function: { name: 'get_current_time', parameters: { type: 'object', properties: {} } } },
];

/** Generate a realistic query result JSON string (what ToolMessage.content holds). */
function makeQueryResult(rows, cols) {
  const columns = cols.map((name, i) => ({
    name,
    type: i % 3 === 0 ? 'String' : i % 3 === 1 ? 'UInt64' : 'Float64',
  }));
  const data = Array.from({ length: rows }, (_, row) =>
    Object.fromEntries(
      cols.map((name, col) => {
        if (col % 3 === 0) return [name, `0x${(row * 31337 + col).toString(16).padStart(40, '0')}`];
        if (col % 3 === 1) return [name, 18000000 + row * 13 + col];
        return [name, (row * 0.001 + col * 0.1).toFixed(8)];
      })
    )
  );
  return JSON.stringify({ columns, rows: data, rowCount: rows });
}

/** Generate realistic reasoning content (~689 tokens ≈ 2.8 KB). */
function makeReasoning(round) {
  return `Round ${round} reasoning: I need to examine the blockchain data carefully. ` +
    `Let me start by understanding the user's question about gas usage patterns. ` +
    `The ethereum.transactions table should have the relevant fields including gas_used, ` +
    `gas_price, block_number, and from_address. I need to aggregate by from_address ` +
    `and calculate the total gas spent per wallet. The time window requested is 7 days. ` +
    `I should use toDate() or toDateTime() for date filtering. The LIMIT 100 will cap results. ` +
    `After getting the data, I'll need to render a bar chart with wallet addresses on x-axis ` +
    `and total gas on y-axis. Let me think about the SQL carefully to avoid any syntax errors. ` +
    `ClickHouse uses backticks for identifiers and has specific date functions. `.repeat(7);
}

// ---------------------------------------------------------------------------
// Scenario builder
// ---------------------------------------------------------------------------

/**
 * Build the simulation state for a scenario and run N rounds.
 * Returns an array of per-round measurements.
 *
 * @param {object} opts
 * @param {number} opts.rounds     Number of ReAct rounds to simulate
 * @param {number} opts.queryRows  Rows per run_select_query result
 * @param {string[]} opts.queryCols Column names for query results
 * @param {number} opts.parallelTools  Parallel tool calls per round (1 or 3)
 * @param {string} opts.label      Human-readable scenario name
 */
function runScenario({ rounds, queryRows, queryCols, parallelTools, label }) {
  process.stderr.write(`\n▶ Scenario: ${label}\n`);

  // Shared state (mirrors in-memory structures in service.ts)
  const byToolCallId = new Map();   // ReasoningLedger backing store
  const messages = [                // history array (LangChain BaseMessage[] analogue)
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: 'Show me the top 10 most active wallets by total gas spent in the last 7 days. Create a bar chart.' },
  ];

  const results = [];

  for (let round = 1; round <= rounds; round++) {
    // ── 1. Simulate JSON.stringify(result) per tool call (sync, no await) ────
    const toolResultDiags = [];
    for (let t = 0; t < parallelTools; t++) {
      const resultJson = makeQueryResult(queryRows, queryCols);
      const ts0 = performance.now();
      // The actual operation in service.ts:  JSON.stringify(result)
      // Here the result is already a string, so we measure parsing the object
      // and re-serializing (same cost as parsing+serializing a real result object)
      const resultObj = JSON.parse(resultJson);
      const ts1 = performance.now();
      const serialized = JSON.stringify(resultObj);
      const ts2 = performance.now();
      toolResultDiags.push({
        toolName: 'run_select_query',
        result_bytes: serialized.length,
        // parse (simulating the round-trip from object to JSON) + stringify
        stringify_ms: ts2 - ts1,
        parse_ms: ts1 - ts0,
      });
    }

    // ── 2. Build the messages array as LangChain would serialize it ────────
    //    (reasoning_content is absent – LangChain drops it)
    const reasoning = makeReasoning(round);
    const callIds = Array.from({ length: parallelTools }, (_, i) => `call_${round}_${i}`);

    // Record reasoning in the "ledger"
    for (const id of callIds) byToolCallId.set(id, reasoning);

    // AIMessage (as LangChain serializes it, without reasoning_content)
    const aiMsg = {
      role: 'assistant',
      content: '',
      tool_calls: callIds.map((id, i) => ({
        id,
        type: 'function',
        function: {
          name: 'run_select_query',
          arguments: JSON.stringify({ sql: `SELECT from_address, SUM(gas_used * gas_price) AS total_gas FROM ethereum.transactions WHERE toDate(block_time) >= today() - 7 GROUP BY from_address ORDER BY total_gas DESC LIMIT ${100 + i * 10}` }),
        },
      })),
      // reasoning_content intentionally absent (LangChain drops it)
    };
    messages.push(aiMsg);

    // ToolMessages
    for (let t = 0; t < parallelTools; t++) {
      messages.push({
        role: 'tool',
        tool_call_id: callIds[t],
        content: makeQueryResult(queryRows, queryCols),
        name: 'run_select_query',
      });
    }

    // ── 3. Build the request body (as LangChain would; no reasoning_content) ─
    const requestBody = {
      model: 'deepseek-r1',
      messages: [...messages],
      tools: TOOL_DEFS,
      stream: true,
    };
    const bodyStr = JSON.stringify(requestBody);

    // ── 4. Measure reasoningAwareFetch synchronous block ──────────────────────
    //    Exactly: JSON.parse → ledger.apply → JSON.stringify
    const fetchDiag = measureFetchBlock(bodyStr, byToolCallId);

    // ── 5. Summary for this round ────────────────────────────────────────────
    const longestSync = Math.max(
      fetchDiag.syncBlock_ms,
      ...toolResultDiags.map(d => d.stringify_ms)
    );

    const roundResult = {
      scenario: label,
      round,
      fetch_bodyBefore_bytes: fetchDiag.bodyBefore_bytes,
      fetch_bodyAfter_bytes: fetchDiag.bodyAfter_bytes,
      /** parse only – synchronous */
      fetch_parse_ms: +fetchDiag.parse_ms.toFixed(4),
      /** apply only – synchronous */
      fetch_apply_ms: +fetchDiag.apply_ms.toFixed(4),
      /** stringify only – synchronous */
      fetch_stringify_ms: +fetchDiag.stringify_ms.toFixed(4),
      /** The full uninterrupted synchronous block in reasoningAwareFetch */
      fetch_syncBlock_ms: +fetchDiag.syncBlock_ms.toFixed(4),
      toolResults: toolResultDiags.map(d => ({
        tool: d.toolName,
        result_bytes: d.result_bytes,
        stringify_ms: +d.stringify_ms.toFixed(4),
      })),
      toolResult_total_stringify_ms: +toolResultDiags.reduce((a, d) => a + d.stringify_ms, 0).toFixed(4),
      /** Longest single uninterrupted synchronous segment this round */
      longestSyncSegment_ms: +longestSync.toFixed(4),
      note_sync: 'All measured operations are synchronous (no await). fetch_syncBlock_ms = parse+apply+stringify with no await between them.',
    };
    results.push(roundResult);

    process.stderr.write(
      `  Round ${round}: body ${(fetchDiag.bodyBefore_bytes / 1024).toFixed(1)}→${(fetchDiag.bodyAfter_bytes / 1024).toFixed(1)} KB` +
      `  syncBlock=${fetchDiag.syncBlock_ms.toFixed(3)} ms` +
      `  (parse=${fetchDiag.parse_ms.toFixed(3)} apply=${fetchDiag.apply_ms.toFixed(3)} stringify=${fetchDiag.stringify_ms.toFixed(3)})` +
      `  toolStringify=${toolResultDiags.reduce((a, d) => a + d.stringify_ms, 0).toFixed(3)} ms` +
      `  longestSync=${longestSync.toFixed(3)} ms\n`
    );
  }

  return results;
}

// ---------------------------------------------------------------------------
// Run both scenarios
// ---------------------------------------------------------------------------

const LIGHT_COLS = ['user_address', 'tx_count', 'total_gas'];
const HEAVY_COLS = [
  'from_address', 'block_number', 'gas_used', 'gas_price',
  'total_gas_eth', 'tx_hash', 'block_time', 'nonce',
  'to_address', 'value_eth', 'status', 'contract_address',
  'input_data_length', 'max_fee_per_gas', 'priority_fee',
];

process.stderr.write('=== bench-serialization.mjs ===\n');
process.stderr.write('Measuring synchronous CPU cost of reasoningAwareFetch and ToolMessage serialization.\n');
process.stderr.write('All timed segments are confirmed synchronous (no await inside).\n');

const lightResults = runScenario({
  label: 'LIGHT (3 rounds, 20 rows, 3 cols, 1 tool/round)',
  rounds: 3,
  queryRows: 20,
  queryCols: LIGHT_COLS,
  parallelTools: 1,
});

const heavyResults = runScenario({
  label: 'HEAVY (6 rounds, 100 rows, 15 cols, 3 tools/round)',
  rounds: 6,
  queryRows: 100,
  queryCols: HEAVY_COLS,
  parallelTools: 3,
});

// Also test extreme case: 200-row result, 6 rounds (worst case seen in production)
const extremeResults = runScenario({
  label: 'EXTREME (5 rounds, 100 rows, 15 cols, 3 tools/round – matches production failure)',
  rounds: 5,
  queryRows: 100,
  queryCols: HEAVY_COLS,
  parallelTools: 3,
});

const all = [...lightResults, ...heavyResults, ...extremeResults];

// ── Summary table ──────────────────────────────────────────────────────────
process.stderr.write('\n=== SUMMARY ===\n');
process.stderr.write('scenario | round | bodyBefore KB | bodyAfter KB | syncBlock ms | longestSync ms\n');
process.stderr.write('---------|-------|--------------|--------------|--------------|----------------\n');
for (const r of all) {
  process.stderr.write(
    `${r.scenario.split(' ')[0].padEnd(8)} | ${String(r.round).padStart(5)} | ` +
    `${(r.fetch_bodyBefore_bytes / 1024).toFixed(1).padStart(12)} | ` +
    `${(r.fetch_bodyAfter_bytes / 1024).toFixed(1).padStart(12)} | ` +
    `${r.fetch_syncBlock_ms.toFixed(3).padStart(12)} | ` +
    `${r.longestSyncSegment_ms.toFixed(3).padStart(14)}\n`
  );
}

// ── Answer the core question ───────────────────────────────────────────────
const heavyMax = Math.max(...heavyResults.map(r => r.fetch_syncBlock_ms));
const heavyLongest = Math.max(...heavyResults.map(r => r.longestSyncSegment_ms));

process.stderr.write(`\n=== CORE QUESTION ANSWER ===\n`);
process.stderr.write(`Longest single synchronous block (HEAVY scenario): ${heavyLongest.toFixed(3)} ms\n`);
process.stderr.write(`Expected CF Workers CPU limit (Free plan): 10 ms\n`);
process.stderr.write(`\n`);
if (heavyLongest > 10) {
  process.stderr.write(`RESULT: Longest sync segment EXCEEDS 10ms CF Workers Free limit.\n`);
  process.stderr.write(`"Runtime check delay" hypothesis is SUPPORTED: a single non-preemptible sync block\n`);
  process.stderr.write(`can overshoot the limit before the runtime gets to check.\n`);
} else if (heavyLongest > 1) {
  process.stderr.write(`RESULT: Longest sync segment is ${heavyLongest.toFixed(3)} ms — significant but below 10ms limit individually.\n`);
  process.stderr.write(`Cumulative sync work across all rounds: ${heavyResults.reduce((a, r) => a + r.fetch_syncBlock_ms, 0).toFixed(3)} ms\n`);
  process.stderr.write(`"Runtime check delay" hypothesis is PARTIALLY supported: repeated sync blocks accumulate.\n`);
} else {
  process.stderr.write(`RESULT: Longest sync segment is only ${heavyLongest.toFixed(3)} ms.\n`);
  process.stderr.write(`JSON serialization alone cannot explain cpuTimeMs: 2534.\n`);
  process.stderr.write(`Primary culprit is more likely async scheduling overhead (streaming chunks × event loop ticks).\n`);
}

// ── Machine-readable JSON output ───────────────────────────────────────────
process.stdout.write(JSON.stringify(all, null, 2) + '\n');
