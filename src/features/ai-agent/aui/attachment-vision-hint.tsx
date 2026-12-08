'use client';

// Warns when the composer holds an image attachment but the selected model
// has no image input modality (gateway would skip the picture with only a
// `status` note). Modalities come from the models.dev catalog via the model
// options; unknown modalities (custom/BYOK rows) never warn — the gateway
// still infers vision from the model name as a fallback.

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useAuiState } from '@assistant-ui/react';

import { Icons } from '@/components/icons';
import type { AgentModelOption } from '../utils/types';

export function AttachmentVisionHint({
  model,
  modelOptions
}: {
  model: string;
  modelOptions: AgentModelOption[];
}): React.ReactElement | null {
  const { t } = useTranslation();
  const hasImageAttachment = useAuiState((s) =>
    (s.composer.attachments ?? []).some(
      (attachment) => attachment != null && attachment.type === 'image'
    )
  );
  const supportsVision = React.useMemo(() => {
    const input = modelOptions.find((option) => option.value === model)?.modalities?.input;
    if (!input) return true;
    return input.includes('image');
  }, [model, modelOptions]);
  if (!hasImageAttachment || supportsVision) return null;
  return (
    <span
      className='aui-attachment-vision-hint flex max-w-56 items-center gap-1 text-xs text-amber-600 dark:text-amber-400'
      role='note'
      title={t('agentV2.noVisionModelHint')}
    >
      <Icons.warning className='size-3.5 shrink-0' />
      <span className='truncate'>{t('agentV2.noVisionModelHint')}</span>
    </span>
  );
}
