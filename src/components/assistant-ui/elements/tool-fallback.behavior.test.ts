/**
 * Behaviour lock for the tool-call fallback surface.
 *
 * tool-fallback.aui.tsx is vendored from upstream assistant-ui with
 * product deltas (i18n, chips, Trace density, round retry). This suite
 * pins the composition contract that thread.aui.tsx's SqlToolCallRow
 * depends on, plus the localised strings and chip extraction — without a
 * DOM harness, following the repo's source-reading test pattern.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(HERE, 'tool-fallback.aui.tsx'), 'utf8');
const THREAD_SRC = readFileSync(join(HERE, 'thread.aui.tsx'), 'utf8');
const EN = JSON.parse(readFileSync(join(HERE, '../../../locales/en.json'), 'utf8')) as Record<
  string,
  Record<string, string>
>;
const ZH = JSON.parse(readFileSync(join(HERE, '../../../locales/zh.json'), 'utf8')) as Record<
  string,
  Record<string, string>
>;

describe('tool fallback export surface (SqlToolCallRow contract)', () => {
  it('exposes the composable parts plus the memoised default', () => {
    for (const part of [
      'Root',
      'Trigger',
      'Content',
      'Args',
      'Result',
      'Error',
      'Retry',
      'Approval'
    ]) {
      assert.match(
        SRC,
        new RegExp(`ToolFallback\\.${part}\\s*=`),
        `missing ToolFallback.${part} wiring`
      );
    }
    assert.match(SRC, /const ToolFallback = memo\(/, 'default export must stay memoised');
    assert.match(SRC, /export function toolCallChips/, 'chip extractor must stay exported');
    assert.match(SRC, /export function useToolFallbackText/, 'i18n hook must stay exported');
  });

  it('passes chips, retry-on-failed and approval wiring in one place', () => {
    assert.match(SRC, /chips=\{toolCallChips\(argsText, result\)\}/, 'trigger lost its chips');
    assert.match(
      SRC,
      /\{isFailed \? <ToolFallbackRetryButton \/> : null\}/,
      'retry must render on failed rows'
    );
    assert.match(SRC, /respondToApproval=\{respondToApproval\}/, 'approval wiring dropped');
  });

  it('SqlToolCallRow falls back to the generic row without SQL', () => {
    assert.match(
      THREAD_SRC,
      /if \(!sql\) return <ToolFallback \{\.\.\.props\} \/>/,
      'SQL-less rows must use the generic fallback'
    );
    assert.match(THREAD_SRC, /<ToolFallback\.Root/, 'SQL rows must compose from fallback parts');
    assert.match(THREAD_SRC, /<ToolFallback\.Retry \/>/, 'SQL rows must keep the retry slot');
  });
});

describe('tool fallback localised strings exist in both locales', () => {
  const keys = [
    'toolRunning',
    'toolWaiting',
    'toolCancelled',
    'toolFailed',
    'toolUsed',
    'toolCancelledReason',
    'toolError',
    'toolResult',
    'approvalCancelledBeforeDecision',
    'approvalExpiredBeforeDecision',
    'approvalAnswered',
    'approvalAllowed',
    'approvalDismissed',
    'approvalDenied',
    'approvalAutomatic',
    'toolAllow',
    'toolAllowAlways',
    'toolDeny',
    'toolDenyAlways',
    'toolSend',
    'toolDismiss',
    'toolConfirm',
    'toolBack',
    'toolTypeAnswer',
    'toolOrTypeAnswer',
    'toolAddNote',
    'toolAnswer',
    'toolNote',
    'questionTitle',
    'questionProgress'
  ];
  for (const key of keys) {
    it(`agentV2.${key}`, () => {
      assert.match(SRC, new RegExp(`t\\('agentV2\\.${key}'`), `hook does not read ${key}`);
      assert.ok(EN.agentV2?.[key], `en.json missing agentV2.${key}`);
      assert.ok(ZH.agentV2?.[key], `zh.json missing agentV2.${key}`);
    });
  }
});

describe('question dock contract (opencode parity)', () => {
  it('renders a labelled header with progress pips and a minimize toggle', () => {
    assert.match(SRC, /aria-label=\{dockTitle\}/, 'dock group needs the computed title label');
    assert.match(SRC, /aria-current=\{index === firstOpenIndex \? 'step' : undefined\}/, 'pips must mark the current step');
    assert.match(SRC, /scrollIntoView\(\{ block: 'nearest' \}\)/, 'pips must scroll to their question');
    assert.match(SRC, /aria-expanded=\{!minimized\}/, 'minimize toggle must expose state');
  });

  it('uses native radio/checkbox inputs grouped per question', () => {
    assert.match(
      SRC,
      /<input\s+type=\{question\.multiple \? 'checkbox' : 'radio'\}/,
      'options must be native inputs for keyboard + SR semantics'
    );
    assert.match(SRC, /name=\{question\.id\}/, 'radio groups must share the question id');
    assert.match(SRC, /role=\{question\.multiple \? 'group' : 'radiogroup'\}/, 'question blocks keep group semantics');
  });

  it('wires the shortcut layer: digits, Escape, mod+Enter', () => {
    assert.match(SRC, /onKeyDown=\{onDockKeyDown\}/, 'dock root must own the shortcut layer');
    assert.ok(SRC.includes('/^[1-9]$/'), 'digits 1-9 must toggle first-open options');
    assert.match(SRC, /aria-keyshortcuts='Escape'/, 'dismiss must advertise Escape');
    assert.match(SRC, /aria-keyshortcuts='Meta\+Enter Control\+Enter'/, 'send must advertise mod+Enter');
    assert.match(SRC, /<Kbd>Esc<\/Kbd>/, 'dismiss needs a visible key hint');
    assert.match(SRC, /<Kbd>⏎<\/Kbd>/, 'send needs a visible key hint');
  });

  it('keeps the approval state machine untouched', () => {
    assert.match(SRC, /const toggle = \(question: ToolApprovalQuestion/, 'toggle logic must stay');
    assert.match(SRC, /const send = \(\) => \{\s+if \(locked \|\| !complete\) return;/, 'send guard must stay');
    assert.match(SRC, /onSend\(Object\.fromEntries\(questions\.map/, 'send payload shape must stay');
  });
});
