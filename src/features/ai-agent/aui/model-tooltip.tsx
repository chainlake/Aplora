'use client';

// Model hover card: Model / Provider / Inputs (when known) / Context
// (when known) / Updated (when known). Rows without data stay hidden, so
// custom BYOK models the catalog cannot match still get a useful card.
// The Updated date comes from the models.dev metadata.

import * as React from 'react';
import { useTranslation } from 'react-i18next';

import type { AgentModelOption } from '../utils/types';

function TooltipRow({ name, value }: { name: string; value: string }) {
  return (
    <div className='flex h-5 min-w-0 items-center gap-4 text-xs'>
      <span className='text-muted-foreground shrink-0'>{name}</span>
      <span className='ml-auto min-w-0 truncate text-right'>{value}</span>
    </div>
  );
}

const INPUT_ORDER = ['text', 'image', 'audio', 'video', 'pdf'];

export function ModelTooltipContent({ option }: { option: AgentModelOption }) {
  const { t, i18n } = useTranslation();
  const inputLabel = React.useCallback(
    (value: string) => {
      switch (value) {
        case 'text':
          return t('agentV2.modelInputText');
        case 'image':
          return t('agentV2.modelInputImage');
        case 'audio':
          return t('agentV2.modelInputAudio');
        case 'video':
          return t('agentV2.modelInputVideo');
        case 'pdf':
          return t('agentV2.modelInputPdf');
        default:
          return value;
      }
    },
    [t]
  );

  const inputs = React.useMemo(() => {
    const raw = option.modalities?.input;
    if (!raw || raw.length === 0) return undefined;
    const ordered = [
      ...INPUT_ORDER.filter((key) => raw.includes(key)),
      ...raw.filter((key) => !INPUT_ORDER.includes(key))
    ];
    return ordered.map(inputLabel).join(', ');
  }, [option.modalities, inputLabel]);

  // Catalog dates are ISO (`2026-09-10`); show the date part only.
  const updated = option.lastUpdated?.split('T')[0];

  return (
    <div className='flex w-44 flex-col gap-1'>
      <TooltipRow name={t('agentV2.modelTooltipModel')} value={option.label} />
      {option.meta ? (
        <TooltipRow name={t('agentV2.modelTooltipProvider')} value={option.meta} />
      ) : null}
      {inputs ? <TooltipRow name={t('agentV2.modelTooltipInputs')} value={inputs} /> : null}
      {typeof option.contextLimit === 'number' ? (
        <TooltipRow
          name={t('agentV2.modelTooltipContext')}
          value={option.contextLimit.toLocaleString(i18n.language)}
        />
      ) : null}
      {updated ? <TooltipRow name={t('agentV2.modelTooltipUpdated')} value={updated} /> : null}
    </div>
  );
}
