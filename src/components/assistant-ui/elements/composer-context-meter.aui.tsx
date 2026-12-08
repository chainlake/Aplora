/**
 * Composer context meter: official `ComposerContext` ring (thread-level
 * cumulative usage) with an official `ContextBreakdown` of the measured
 * input/output split appended under its fixed segments.
 *
 * Data honesty contract (see the assistant-ui Context recipe):
 * - `messages` (ring) and the breakdown segments are MEASURED: cumulative
 *   input/output tokens reduced over every assistant message carrying
 *   gateway-attached `usage` metadata. Steps without usage contribute zero.
 * - `system` / `tools` are fixed per-turn estimates, not measurements: the
 *   runtime never meters by category. Values below were measured against
 *   the live gateway on 2026-11-07 (system prompt ~25.6K chars, tool schemas
 *   ~74K chars) and rounded coarsely on purpose; re-measure if the prompt
 *   or toolset changes materially. The breakdown panel only ever shows the
 *   measured input/output split plus headroom.
 * - Renders nothing when no turn has reported usage yet (legacy path,
 *   mid-stream) or when the model window is unknown — a meter with a
 *   guessed window would lie, so absence is the honest state.
 */
import { useMemo, type FC } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuiState } from '@assistant-ui/react';
import { getThreadMessageTokenUsage } from '@assistant-ui/ai-sdk';
import { ComposerContext } from './composer-context.aui';
import { ContextBreakdown } from './context-breakdown.aui';

/** Coarse per-turn fixed costs, in thousands of tokens (see contract above). */
const SYSTEM_TOKENS_K = 7;
const TOOLS_TOKENS_K = 18;

export const ComposerContextMeter: FC<{ windowTokens?: number }> = ({ windowTokens }) => {
  const { t } = useTranslation();
  const messages = useAuiState((s) => s.thread.messages);
  const measured = useMemo(() => {
    let input = 0;
    let output = 0;
    let seen = false;
    for (const message of messages) {
      const usage = getThreadMessageTokenUsage(message);
      if (!usage) continue;
      seen = true;
      input += usage.inputTokens ?? 0;
      output += usage.outputTokens ?? 0;
    }
    return seen ? { input, output } : undefined;
  }, [messages]);

  if (!measured || !windowTokens || windowTokens <= 0) return null;

  const messagesK = Math.round((measured.input + measured.output) / 1000);
  const windowK = Math.max(1, Math.round(windowTokens / 1000));

  return (
    <ComposerContext
      usage={{
        system: SYSTEM_TOKENS_K,
        tools: TOOLS_TOKENS_K,
        messages: messagesK,
        total: windowK
      }}
      footer={<ComposerContextMeasuredBreakdown windowTokens={windowTokens} />}
    />
  );
};

/**
 * Measured input/output breakdown for the meter hover panel, thread-level
 * cumulative to match the ring. Rendered by the caller inside the panel.
 */
export const ComposerContextMeasuredBreakdown: FC<{ windowTokens: number }> = ({
  windowTokens
}) => {
  const { t } = useTranslation();
  const messages = useAuiState((s) => s.thread.messages);
  const measured = useMemo(() => {
    let input = 0;
    let output = 0;
    for (const message of messages) {
      const usage = getThreadMessageTokenUsage(message);
      if (!usage) continue;
      input += usage.inputTokens ?? 0;
      output += usage.outputTokens ?? 0;
    }
    return { input, output };
  }, [messages]);

  return (
    <ContextBreakdown
      limit={windowTokens}
      segments={[
        { label: t('agentV2.contextInputTotal'), tokens: measured.input, tint: 'bg-foreground/80' },
        {
          label: t('agentV2.contextOutputTotal'),
          tokens: measured.output,
          tint: 'bg-foreground/40'
        }
      ]}
    />
  );
};
