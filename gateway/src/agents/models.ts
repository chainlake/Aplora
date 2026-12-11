import { decryptTenantCredential } from '../lib/tenant-credential-crypto';
import { getModelsDevCatalog, lookupMetadata } from './model-catalog';
import type { Env, Identity } from '../types';

/**
 * Resolve the credential + base URL needed to actually call an org/personal
 * (tenant) model. Decryption happens here, at the moment of the LLM call — the
 * plaintext key never leaves the current request's memory.
 */
export async function resolveTenantModelCallConfig(
  env: Env,
  model: GatewayAgentModel,
  opts?: { requireBaseUrl?: boolean }
): Promise<{ apiKey: string; baseUrl?: string; providerType: string }> {
  if (!model.orgProviderId)
    throw new Error(`Tenant model ${model.name} has no provider reference.`);
  const provider = await env.DB.prepare(
    'SELECT provider_type AS providerType FROM org_providers WHERE id = ? LIMIT 1'
  )
    .bind(model.orgProviderId)
    .first<{ providerType: string }>();
  if (!provider) throw new Error(`Provider for model ${model.name} was not found.`);
  const credential = await env.DB.prepare(
    'SELECT ciphertext, iv FROM tenant_provider_credentials WHERE org_provider_id = ? LIMIT 1'
  )
    .bind(model.orgProviderId)
    .first<{ ciphertext: string; iv: string }>();
  if (!credential) {
    // Ollama and other self-hosted OpenAI-compatible servers commonly run
    // without authentication. The connect form intentionally permits an
    // empty key; don't surface it in the model picker only to reject every
    // send here. Native catalog providers still require their credential.
    if (provider.providerType === 'openai-compatible') {
      const baseUrl = model.providerBaseUrl?.replace(/\/$/, '') || undefined;
      if (!baseUrl && opts?.requireBaseUrl !== false) {
        throw new Error(
          `The provider for model ${model.name} has no base URL configured. Set one on the provider (AI Settings → provider → edit).`
        );
      }
      return { apiKey: '', baseUrl, providerType: provider.providerType };
    }
    throw new Error(`The provider for model ${model.name} has no configured credential.`);
  }
  const apiKey = await decryptTenantCredential(env, credential.ciphertext, credential.iv);
  const baseUrl = model.providerBaseUrl?.replace(/\/$/, '') || undefined;
  // Tenant-native providers with no base URL of their own (e.g. opencode,
  // called straight at Zen) carry none — the route implies the upstream.
  if (!baseUrl && opts?.requireBaseUrl !== false) {
    throw new Error(
      `The provider for model ${model.name} has no base URL configured. Set one on the provider (AI Settings → provider → edit).`
    );
  }
  return { apiKey, baseUrl, providerType: provider.providerType };
}

export type GatewayModelTier = 'platform' | 'org' | 'personal';

export interface GatewayAgentModel {
  id: string;
  name: string;
  provider: string;
  providerAlias?: string;
  providerBaseUrl?: string;
  model: string;
  isDefault: boolean;
  /** Which tier this model belongs to. Enables grouping in the UI dropdown and
   * routes credential resolution to the right store at LLM call time. */
  tier: GatewayModelTier;
  /** For org/personal tiers: the org_providers.id to look up the credential. */
  orgProviderId?: string;
  /** For org/personal tiers: the org_providers.scope. */
  providerScope?: 'org' | 'personal';
  /** For org/personal tiers: the org_providers.native_provider_slug, when the
   * provider was connected from the native catalog. Drives tenant-direct
   * call paths (e.g. tenant-native-opencode straight to Zen). */
  nativeProviderSlug?: string;
  /** For org/personal tiers: per-model endpoint override ('responses' |
   * 'chat-completions'); undefined means chat-completions default. */
  endpoint?: string;
  /** Plan 008: whether the model accepts vision (image) inputs. Resolved
   * in `gatewayAgentModels`: the models.dev catalog modalities win when the
   * row matches (authoritative, tracks new families automatically);
   * otherwise the name-pattern fallback below applies (custom/BYOK rows
   * the catalog cannot match). No vision column exists — tenant rows
   * never set this directly. */
  vision?: boolean;
  // P0 model-picker metadata (opencode parity), enriched from the
  // models.dev catalog. All optional: unknown for custom/self-hosted
  // models the catalog cannot match (the picker renders only the rows
  // it has, same as opencode's conditional tooltip rows).
  /** USD per million tokens. */
  cost?: { input: number; output: number };
  modalities?: { input: string[]; output: string[] };
  reasoning?: boolean;
  /** Thinking-strength options; absent/empty = no selector UI. */
  reasoningEffortOptions?: string[];
  /** `limit.context` from the catalog. */
  contextLimit?: number;
  family?: string;
  /** ISO `release_date` from the catalog (drives the Latest badge). */
  releaseDate?: string;
  /** `last_updated` from the catalog (shown as Updated). */
  lastUpdated?: string;
  /** Platform-funded (free to the org user) vs tenant BYOK. Product
   * decision, documented: platform tier routes through the LiteLLM proxy;
   * org/personal tiers bill the customer's own key. */
  free: boolean;
}

interface OrgProviderRow {
  id: string;
  scope: 'org' | 'personal';
  ownerUserId: string | null;
  name: string;
  providerType: string;
  baseUrl: string | null;
  nativeProviderSlug: string | null;
  isActive: number;
}

interface OrgProviderModelRow {
  id: string;
  orgProviderId: string;
  name: string;
  model: string;
  endpoint: string | null;
  isActive: number;
  isDefault: number;
}

/**
 * Default chat-completions base URLs for native catalog providers, keyed by
 * catalog slug. The catalog table carries no URL column and the connect form
 * doesn't ask for one on native providers, so without this every native
 * provider except direct-Zen ones (e.g. opencode, no base URL of its own)
 * fails at call time
 * with "no base URL configured". An explicit per-provider base_url always
 * wins — these are fallbacks only. Slugs with no single public endpoint
 * (azure-openai, amazon-bedrock, google-vertex-ai: per-resource URLs) and
 * non-OpenAI-protocol APIs are deliberately absent — those still require a
 * manual base URL on the provider row.
 */
const NATIVE_DEFAULT_BASE_URLS: Record<string, string> = {
  deepseek: 'https://api.deepseek.com',
  openai: 'https://api.openai.com/v1',
  groq: 'https://api.groq.com/openai/v1',
  mistral: 'https://api.mistral.ai/v1',
  cerebras: 'https://api.cerebras.ai/v1',
  xai: 'https://api.x.ai/v1',
  perplexity: 'https://api.perplexity.ai',
  openrouter: 'https://openrouter.ai/api/v1',
  'google-ai-studio': 'https://generativelanguage.googleapis.com/v1beta/openai/'
};

/** Catalog-slug default base URL, or undefined when the slug has none. Exported for tests. */
export function nativeDefaultBaseUrl(slug: string | null | undefined): string | undefined {
  if (!slug) return undefined;
  return NATIVE_DEFAULT_BASE_URLS[slug.toLowerCase()];
}
const VISION_MODEL_PATTERN =
  /gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-4-vision|o1|o3|claude|gemini|pixtral|qwen.*vl|llama.*vision|glm-4v/i;

/**
 * Plan 008 (agent attachments P2): well-known vision-capable model
 * families. Fallback inference only — `gatewayAgentModels` prefers the
 * models.dev catalog modalities whenever the row matches, so this pattern
 * only decides for custom/BYOK rows the catalog cannot see. Explicit
 * `vision` flags win wherever present. Default is false —
 * text-only models (notably the DeepSeek chat defaults) must never
 * receive image parts.
 */

export function inferVisionSupport(modelName: string): boolean {
  return VISION_MODEL_PATTERN.test(modelName || '');
}

async function orgAndPersonalModels(env: Env, ctx?: Identity): Promise<GatewayAgentModel[]> {
  if (!ctx?.organizationId) return [];
  const orgId = ctx.organizationId;
  const result: GatewayAgentModel[] = [];

  // org-level providers (visible to the whole org).
  const orgProviders = await env.DB.prepare(
    `SELECT id, scope, owner_user_id AS ownerUserId, name, provider_type AS providerType,
            base_url AS baseUrl, native_provider_slug AS nativeProviderSlug, is_active AS isActive
       FROM org_providers WHERE org_id = ? AND scope = 'org' AND is_active = 1`
  )
    .bind(orgId)
    .all<OrgProviderRow>();

  // personal-level providers owned by this user.
  const personalProviders = await env.DB.prepare(
    `SELECT id, scope, owner_user_id AS ownerUserId, name, provider_type AS providerType,
            base_url AS baseUrl, native_provider_slug AS nativeProviderSlug, is_active AS isActive
       FROM org_providers WHERE org_id = ? AND scope = 'personal' AND owner_user_id = ? AND is_active = 1`
  )
    .bind(orgId, ctx.sub)
    .all<OrgProviderRow>();

  const providers = [...orgProviders.results, ...personalProviders.results];
  for (const provider of providers) {
    const models = await env.DB.prepare(
      `SELECT id, org_provider_id AS orgProviderId, name, model, endpoint, is_active AS isActive,
              is_default AS isDefault
         FROM org_provider_models WHERE org_provider_id = ? AND is_active = 1`
    )
      .bind(provider.id)
      .all<OrgProviderModelRow>();
    for (const model of models.results) {
      result.push({
        id: model.id,
        name: model.name,
        provider: provider.name,
        // Explicit per-provider base_url wins; native catalog providers fall
        // back to the well-known default for their slug (the connect form
        // never asks for one on native providers).
        providerBaseUrl:
          provider.baseUrl || nativeDefaultBaseUrl(provider.nativeProviderSlug) || undefined,
        model: model.model,
        isDefault: Boolean(model.isDefault),
        tier: provider.scope,
        orgProviderId: provider.id,
        providerScope: provider.scope,
        nativeProviderSlug: provider.nativeProviderSlug || undefined,
        endpoint: model.endpoint || undefined,
        vision: inferVisionSupport(model.model),
        // Metadata + free are attached centrally in gatewayAgentModels
        // (needs the models.dev catalog); tenant BYOK is never free.
        free: false
      });
    }
  }
  return result;
}

export async function gatewayAgentModels(env: Env, ctx?: Identity): Promise<GatewayAgentModel[]> {
  // 1) Platform models, filtered by the org's opt-out settings (unchanged).
  // The second join resolves the underlying provider slug for catalog
  // matching (m.provider is itself a slug for platform-native rows, kept
  // as the fallback when no provider-model link exists).
  const shared = await env.DB.prepare(
    'SELECT m.id, m.name, m.provider, m.provider_alias AS providerAlias, p.base_url AS providerBaseUrl, m.model, m.is_default AS isDefault, m.provider_model_id AS providerModelId, p2.slug AS providerSlug FROM ai_shared_models m LEFT JOIN ai_providers p ON p.slug = m.provider LEFT JOIN ai_provider_models pm ON pm.id = m.provider_model_id LEFT JOIN ai_providers p2 ON p2.id = pm.provider_id WHERE m.enabled = 1 ORDER BY m.is_default DESC, m.name'
  ).all<{
    id: string;
    name: string;
    provider: string;
    providerAlias: string | null;
    providerBaseUrl: string | null;
    model: string;
    isDefault: number;
    providerModelId: string | null;
    providerSlug: string | null;
  }>();
  const settings = ctx?.organizationId
    ? await env.DB.prepare(
        'SELECT model_id AS modelId, enabled, is_default AS isDefault FROM ai_organization_model_settings WHERE organization_id = ?'
      )
        .bind(ctx.organizationId)
        .all<{ modelId: string; enabled: number; isDefault: number }>()
    : { results: [] as { modelId: string; enabled: number; isDefault: number }[] };
  const byModel = new Map(settings.results.map((setting) => [setting.modelId, setting]));
  const platformAvailable = shared.results.filter((model) => byModel.get(model.id)?.enabled !== 0);
  const platformModels: GatewayAgentModel[] = platformAvailable.map((model) => ({
    ...model,
    providerAlias: model.providerAlias || undefined,
    providerBaseUrl: model.providerBaseUrl || undefined,
    isDefault: false,
    tier: 'platform' as const,
    vision: inferVisionSupport(model.model),
    // Free is computed in the enrichment pass below (tier === platform).
    free: true
  }));

  // 2) org + personal tenant models.
  const tenantModels = await orgAndPersonalModels(env, ctx);

  const allModels = [...platformModels, ...tenantModels];
  if (!allModels.length) return [];

  // 3) Default selection priority:
  //    user's personal default > org default (org override or org tenant
  //    default) > platform default.
  const personalDefault = tenantModels.find((m) => m.tier === 'personal' && m.isDefault);
  const orgTenantDefault = tenantModels.find((m) => m.tier === 'org' && m.isDefault);
  const organizationDefaultPlatform = platformAvailable.find(
    (model) => byModel.get(model.id)?.isDefault === 1
  );
  const platformDefault = platformAvailable.find((model) => model.isDefault === 1);

  const defaultId =
    personalDefault?.id ||
    orgTenantDefault?.id ||
    organizationDefaultPlatform?.id ||
    platformDefault?.id ||
    allModels[0]?.id;

  // 4) P0 model-picker metadata (opencode parity): one catalog load for
  // every row; models the catalog cannot match keep undefined fields
  // (the picker renders only the rows it knows). The join helpers
  // (providerSlug/providerModelId) never leave the API.
  const catalog = await getModelsDevCatalog(env);
  return allModels.map((model) => {
    const withJoin = model as GatewayAgentModel & {
      providerSlug?: string | null;
      providerModelId?: string | null;
    };
    const catalogProvider =
      model.tier === 'platform'
        ? withJoin.providerSlug || model.provider
        : model.nativeProviderSlug;
    const metadata = lookupMetadata(catalog, catalogProvider, model.model) ?? {};
    const { providerSlug: _slug, providerModelId: _link, ...rest } = withJoin;
    // Plan 008: the catalog modalities are authoritative for vision — the
    // name-pattern fallback misses newer image-capable families (e.g.
    // deepseek v4/v4.1) and would silently skip their pictures. Only when
    // the catalog knows nothing (custom/BYOK rows) does the regex decide.
    const catalogInput = metadata.modalities?.input;
    const vision = Array.isArray(catalogInput) ? catalogInput.includes('image') : rest.vision;
    return { ...rest, ...metadata, vision, isDefault: model.id === defaultId };
  });
}

export async function resolveGatewayAgentModel(
  env: Env,
  ctx: Identity,
  id?: string
): Promise<GatewayAgentModel> {
  const models = await gatewayAgentModels(env, ctx);
  const selected =
    models.find((model) => model.id === id) || models.find((model) => model.isDefault) || models[0];
  if (!selected) throw new Error('No AI models are enabled for this organization.');
  return selected;
}
