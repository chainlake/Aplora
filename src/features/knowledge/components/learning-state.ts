import type { KnowledgeStatus } from '../api/types.ts';

export type LearningState = 'learning' | 'learned' | 'failed' | 'ephemeral';

/**
 * Plan 017: Volume/Catalog/KB mental model, display-only.
 *
 * Maps the Gateway file status onto the learning lifecycle: an uploaded
 * file is Volume storage first; binding/learning makes it retrievable
 * knowledge. `processing` = Learning, `ready` = Learned, `failed` = Failed
 * (retry lives in Knowledge), `ephemeral` = session-only. No Gateway change.
 */
export function learningStateFor(status: KnowledgeStatus): LearningState {
  if (status === 'processing') return 'learning';
  if (status === 'failed') return 'failed';
  if (status === 'ephemeral') return 'ephemeral';
  return 'learned';
}
