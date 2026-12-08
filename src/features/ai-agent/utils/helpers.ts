import { Icons } from '@/components/icons';
import type { AgentModel } from './api';
import type { AgentMessage, AgentModelOption, AgentThread } from './types';
import { resolveProviderSlug } from '../aui/provider-logo';
import { stripActivitySubject, stripMarkdownEmphasis } from './activity-title';

export { stripActivitySubject };

export function createUserMessage(content: string): AgentMessage {
  const now = new Date();
  return {
    id: 'user-' + Date.now().toString(),
    role: 'user',
    content,
    createdAt: now.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit'
    }),
    createdAtFull: now.toISOString()
  };
}

export function createAssistantMessage(): AgentMessage {
  const now = new Date();
  return {
    id: 'assistant-' + Date.now().toString(),
    role: 'assistant',
    content: '',
    createdAt: now.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit'
    }),
    createdAtFull: now.toISOString(),
    pending: true
  };
}

export function getThreadSummary(thread: AgentThread) {
  const firstUserMessage = thread.messages.find((message) => message.role === 'user');
  const fallbackMessage = thread.messages[thread.messages.length - 1];

  return firstUserMessage?.content ?? fallbackMessage?.content ?? thread.title;
}

/**
 * Frontend fallback for the Claude-style trace title: the first sentence of
 * a thinking round with markdown noise stripped. Used only while the gateway
 * does not ship a model-generated `summary` (which takes precedence in the
 * thread renderer). Returns '' when there is nothing worth titling.
 */
export function thinkingSummary(text: string, maxLength = 90): string {
  if (!text) return '';
  const clean = stripMarkdownEmphasis(
    text
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/^>\s?/gm, '')
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
  );
  const lines = clean
    .split(/\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return '';
  // Skip throat-clearing openers ("Let me check…", "我来先看一下…") and
  // filler fragments — the first substantive sentence reads much closer to
  // a Claude-style abstractive title than the literal head of the text.
  const opener =
    /^(let me|i(['’]ll| will| need to| should| want to| have to| can)|i['’]m going to|okay[,，.]?\s*|好的[，,。]?\s*|我(来|将|需要|应该|先)|首先[，,。]?\s*|让我)/i;
  let lineIndex = 0;
  while (
    lineIndex < lines.length - 1 &&
    lineIndex < 3 &&
    (opener.test(lines[lineIndex]) || lines[lineIndex].length < 12)
  ) {
    lineIndex += 1;
  }
  const firstLine = lines[lineIndex];
  const sentence = firstLine.match(/^(.+?[。！？!?])(\s|$)/);
  const title = stripActivitySubject(
    (sentence ? sentence[1] : firstLine).replace(/\s+/g, ' ').trim()
  );
  if (!title) return '';
  return title.length > maxLength ? `${title.slice(0, maxLength).trimEnd()}…` : title;
}

export function focusAndSelectInput(input: HTMLInputElement | null) {
  if (!input) return;
  window.requestAnimationFrame(() => {
    input.focus();
    input.select();
  });
}

/**
 * Latest-badge window, mirroring opencode's catalog rule (luxon's
 * diffNow().as("months") used an average month; keep the same window).
 */
const LATEST_WINDOW_MS = 6 * 30.436875 * 24 * 60 * 60 * 1000;

/**
 * Newest model per (provider, family) among releases inside the Latest
 * window. Models without a parseable releaseDate never qualify — same
 * as opencode's `latest` derivation in providers/models/models.tsx.
 */
function computeLatestIds(models: AgentModel[]): Set<string> {
  const now = Date.now();
  const recent = models.filter((model) => {
    if (!model.releaseDate) return false;
    const released = Date.parse(model.releaseDate);
    return Number.isFinite(released) && Math.abs(now - released) < LATEST_WINDOW_MS;
  });
  const byProvider = new Map<string, AgentModel[]>();
  for (const model of recent) {
    const key = model.provider.toLowerCase();
    byProvider.set(key, [...(byProvider.get(key) ?? []), model]);
  }
  const ids = new Set<string>();
  for (const group of byProvider.values()) {
    const byFamily = new Map<string | undefined, AgentModel[]>();
    for (const model of group) {
      byFamily.set(model.family, [...(byFamily.get(model.family) ?? []), model]);
    }
    for (const family of byFamily.values()) {
      const newest = family.toSorted(
        (a, b) => Date.parse(b.releaseDate as string) - Date.parse(a.releaseDate as string)
      )[0];
      if (newest) ids.add(newest.id);
    }
  }
  return ids;
}

/**
 * Maps raw AgentModel records to the {value, label, Icon} shape the model
 * pickers expect. Shared by the full-page view and the docked panel so
 * model selection looks and behaves identically in both places.
 */
export function createModelOptions(models: AgentModel[]): AgentModelOption[] {
  const iconByProvider: Record<string, AgentModelOption['Icon']> = {
    openai: Icons.sparkles,
    anthropic: Icons.sparkles,
    deepseek: Icons.sparkles,
    'opencode-go': Icons.sparkles
  };
  const latestIds = computeLatestIds(models);

  return models.map((model) => ({
    value: model.id,
    label: model.name,
    Icon: iconByProvider[model.provider.toLowerCase()] ?? Icons.sparkles,
    meta: model.provider,
    logoSlug: resolveProviderSlug(model.provider, model.nativeProviderSlug),
    tier: model.tier,
    free: model.free,
    latest: latestIds.has(model.id),
    cost: model.cost,
    modalities: model.modalities,
    reasoning: model.reasoning,
    reasoningEffortOptions: model.reasoningEffortOptions,
    contextLimit: model.contextLimit,
    lastUpdated: model.lastUpdated
  }));
}
