import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { stripActivitySubject, stripMarkdownEmphasis } from './activity-title.ts';

describe('activity titles open with the action', () => {
  it('drops the subject and planning preamble', () => {
    // Live case: summaries read "Agent plans to inspect …" because the
    // gateway's summarizer was told to summarize "an AI agent's thinking".
    assert.equal(
      stripActivitySubject('Agent plans to inspect A0105a.xls schema and sample to map columns'),
      'Inspect A0105a.xls schema and sample to map columns'
    );
    assert.equal(
      stripActivitySubject('The agent is going to check the column mapping'),
      'Check the column mapping'
    );
    assert.equal(stripActivitySubject('Assistant will build the dashboard'), 'Build the dashboard');
    assert.equal(stripActivitySubject('Model needs to compare the totals'), 'Compare the totals');
  });

  it('handles first-person and already-clean labels', () => {
    assert.equal(stripActivitySubject('I will inspect the schema'), 'Inspect the schema');
    assert.equal(stripActivitySubject("I'm going to query the table"), 'Query the table');
    assert.equal(stripActivitySubject('checking the mapping'), 'Checking the mapping');
    assert.equal(stripActivitySubject('Inspecting the schema'), 'Inspecting the schema');
  });

  it('strips wrapping quotes and trailing periods, and rejects empty labels', () => {
    assert.equal(stripActivitySubject('"Comparing the totals."'), 'Comparing the totals');
    assert.equal(stripActivitySubject('   '), '');
    assert.equal(stripActivitySubject('Agent plans to'), '');
    assert.equal(stripActivitySubject('Agent'), '');
  });

  it('keeps snake_case identifiers while stripping real emphasis', () => {
    // Live case: a trace title "… from bsc_dex_swap" rendered as
    // "… from bscdexswap" because the title cleaner deleted every `_`.
    assert.equal(
      stripMarkdownEmphasis('Querying max block number from bsc_dex_swap'),
      'Querying max block number from bsc_dex_swap'
    );
    assert.equal(
      stripMarkdownEmphasis('select * from chainlake.bsc_dex_swap where block_number > 1'),
      'select * from chainlake.bsc_dex_swap where block_number > 1'
    );
    assert.equal(
      stripMarkdownEmphasis('**Planning** block-bounded queries'),
      'Planning block-bounded queries'
    );
    assert.equal(
      stripMarkdownEmphasis('_Establishing_ one-hour block range'),
      'Establishing one-hour block range'
    );
    assert.equal(
      stripMarkdownEmphasis('Check __bold__ and *italic* and ~~strike~~ text'),
      'Check bold and italic and strike text'
    );
  });
});
