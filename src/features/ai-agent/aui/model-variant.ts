'use client';

// Per-model thinking-strength (variant) selection, mirroring opencode's
// model.variant store: the choice is persisted per model id, `default`
// means "no override" (the gateway's AGENT_REASONING_EFFORT applies), and
// an explicit value is only offered when the catalog lists more than one
// option for the current model.

import * as React from 'react';

import type { AgentModelOption } from '../utils/types';

const STORAGE_PREFIX = 'chainlake:agent-variant:';

function readStored(modelId: string): string {
  try {
    return window.localStorage.getItem(`${STORAGE_PREFIX}${modelId}`) || 'default';
  } catch {
    return 'default';
  }
}

export function useModelVariant(modelId: string, options: AgentModelOption[]) {
  const current = options.find((option) => option.value === modelId);
  const catalogOptions = current?.reasoningEffortOptions ?? [];
  // Same rule as opencode's composer (options().length > 1): a single
  // option is not a choice, so no selector UI.
  const show = catalogOptions.length > 1;

  const [stored, setStored] = React.useState<string>(() => readStored(modelId));
  React.useEffect(() => {
    setStored(readStored(modelId));
  }, [modelId]);

  const set = React.useCallback(
    (next: string) => {
      try {
        window.localStorage.setItem(`${STORAGE_PREFIX}${modelId}`, next);
      } catch {
        // Storage unavailable (private mode): keep it in memory only.
      }
      setStored(next);
    },
    [modelId]
  );

  const variant = stored || 'default';
  return {
    show,
    options: catalogOptions,
    /** 'default' or the explicit effort value (for the picker label). */
    variant,
    /** Undefined when default — omitted from the request body. */
    effective: variant === 'default' ? undefined : variant,
    set
  };
}
