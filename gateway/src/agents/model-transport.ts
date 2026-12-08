import type { GatewayAgentModel } from './models';

/**
 * Central inference-transport decision (Batch 4 simplification).
 *
 * Exactly two transports exist — the tier check MUST come before any
 * provider/nativeProviderSlug check (Batch 2 pilot put the LiteLLM branch
 * first and matched `nativeProviderSlug === 'opencode'`, which routed
 * tenant BYOK opencode models into LiteLLM under the platform master key;
 * Batch 3 fixed the order, this module locks it in with tests):
 *
 * - `direct-tenant`: org/personal (BYOK) models call their own provider
 *   with the request-scoped decrypted credential. This includes
 *   tenant-native opencode (straight to Zen, no proxy hop).
 * - `litellm`: everything platform-tier goes through the LiteLLM proxy
 *   under LITELLM_MASTER_KEY. Missing LITELLM_PROXY_URL/MASTER_KEY fails
 *   fast at client construction in createModel — there is deliberately no
 *   legacy fallback transport anymore (Cloudflare AI Gateway removed in
 *   Batch 3) and no rollout switch (D5: cut for simplicity).
 */
export type ModelTransport = 'litellm' | 'direct-tenant';

export function resolveTransport(selected: Pick<GatewayAgentModel, 'tier' | 'nativeProviderSlug'>): ModelTransport {
  if (selected.tier === 'org' || selected.tier === 'personal') return 'direct-tenant';
  return 'litellm';
}
