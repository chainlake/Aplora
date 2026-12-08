'use client';

import type { ThreadSuggestion } from '@assistant-ui/react';

import type { I18nKey } from '@/lib/i18n-keys';
import type { AgentMessage } from '../utils/types';

type TFn = (key: I18nKey) => string;

/**
 * Follow-up suggestions are intentionally disabled: the suggestion surface
 * after an assistant reply has been removed from the product, so this
 * module is a fail-closed stub (always empty). The signatures are kept so
 * both runtime adapters (legacy + official) keep compiling without churn.
 */
export function buildFollowupSuggestions(_messages: AgentMessage[], _t: TFn): ThreadSuggestion[] {
  return [];
}

/**
 * Single suggestion source for the thread store: always empty now that
 * follow-ups are removed. Both surfaces (full page + docked panel) share
 * it via the runtime adapter.
 */
export function resolveThreadSuggestions(
  _messages: AgentMessage[],
  _welcome: ThreadSuggestion[],
  _t: TFn
): ThreadSuggestion[] {
  return [];
}
