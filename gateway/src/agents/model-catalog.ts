import type { Env } from '../types';

/**
 * P0 model-picker metadata (opencode parity).
 *
 * Upstream is the models.dev catalog (`https://models.opencode.ai/api.json`,
 * same source opencode itself syncs from): per-model cost, modalities,
 * reasoning flag + effort options (thinking-strength selector), context
 * limit, family and release date. The console stores no such metadata of
 * its own — platform/tenant rows only carry admin-entered name/model
 * strings — so `gatewayAgentModels` enriches responses lazily from here.
 *
 * Freshness model mirrors the upstream behavior the UI already expects
 * ("sometimes the list looks different"): one catalog fetch per cold
 * window (24h TTL), served from the `ai_models_dev_cache` single row.
 * Metadata is display-only and best-effort — every failure path degrades
 * to `undefined` fields, never to a failed `/ai-chat/models` response.
 */

export const MODELS_DEV_API_URL = 'https://models.opencode.ai/api.json';
export const MODELS_DEV_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
// Bump the suffix whenever the slim projection gains fields — otherwise a
// fresh cache row from an older deploy keeps serving payloads without them
// (e.g. lastUpdated) until the TTL expires.
const MODELS_DEV_CACHE_ID = 'catalog-v3';
const FETCH_TIMEOUT_MS = 10_000;

/** Console native slugs that differ from the models.dev provider id. */
const PROVIDER_ALIASES: Record<string, string> = {
  'google-ai-studio': 'google',
  'google-vertex-ai': 'google-vertex',
  'azure-openai': 'azure'
};

export interface CatalogModelMetadata {
  /** USD per million tokens. */
  cost?: { input: number; output: number };
  modalities?: { input: string[]; output: string[] };
  reasoning?: boolean;
  /** Thinking-strength options (`reasoning_options` of type `effort`).
   * Absent/empty = no selector UI (same rule as opencode's composer). */
  reasoningEffortOptions?: string[];
  contextLimit?: number;
  family?: string;
  /** ISO date from the catalog (`release_date`). */
  releaseDate?: string;
  /** `last_updated` from the catalog (shown as Updated). */
  lastUpdated?: string;
  /** Provider wire shape (`provider.shape` in models.dev, e.g. `responses`/`completions`). */
  providerShape?: string;
}

/** Slim projection of one models.dev model entry (only what we serve). */
interface SlimModel {
  name?: string;
  family?: string;
  release_date?: string;
  last_updated?: string;
  reasoning?: boolean;
  reasoning_options?: Array<{ type?: string; values?: Array<string | null> }>;
  cost?: { input?: number; output?: number };
  limit?: { context?: number };
  modalities?: { input?: string[]; output?: string[] };
  canonical_model_id?: string;
  /** Wire shape (`provider.shape`, e.g. `responses`/`completions`). Preserved for routing. */
  providerShape?: string;
}

/** providerId -> modelId -> slim entry. */
export type SlimCatalog = Record<string, Record<string, SlimModel>>;

/** Map a console provider slug to the models.dev provider id. Exported for tests. */
export function resolveCatalogProviderId(slug: string | null | undefined): string | undefined {
  if (!slug) return undefined;
  const key = slug.trim().toLowerCase();
  if (!key) return undefined;
  return PROVIDER_ALIASES[key] ?? key;
}

/** Find a catalog entry by exact id, then by `canonical_model_id` suffix. Exported for tests. */
export function matchCatalogModel(
  catalog: SlimCatalog | null | undefined,
  providerId: string | null | undefined,
  modelId: string | null | undefined
): SlimModel | undefined {
  if (!catalog || !providerId || !modelId) return undefined;
  const providerKey = Object.keys(catalog).find((key) => key.toLowerCase() === providerId.trim().toLowerCase());
  if (!providerKey) return undefined;
  const models = catalog[providerKey];
  if (!models || typeof models !== 'object') return undefined;
  const want = modelId.trim().toLowerCase();
  if (!want) return undefined;
  const exactKey = Object.keys(models).find((key) => key.toLowerCase() === want);
  if (exactKey) return models[exactKey];
  // Tenant rows often store the bare model id while the catalog keys a
  // provider-scoped variant — `canonical_model_id` ("anthropic/claude-...")
  // bridges the two without fuzzy name matching (a wrong match is worse
  // than no metadata, so names are deliberately never compared).
  const canonicalKey = Object.keys(models).find((key) => {
    const canonical = models[key]?.canonical_model_id;
    if (typeof canonical !== 'string') return false;
    const suffix = canonical.split('/').pop()?.toLowerCase();
    return suffix === want;
  });
  return canonicalKey ? models[canonicalKey] : undefined;
}

/** Project a catalog entry onto the served metadata shape. Exported for tests. */
export function extractMetadata(entry: SlimModel | null | undefined): CatalogModelMetadata {
  if (!entry || typeof entry !== 'object') return {};
  const metadata: CatalogModelMetadata = {};
  const input = entry.cost?.input;
  const output = entry.cost?.output;
  if (typeof input === 'number' && Number.isFinite(input) && typeof output === 'number' && Number.isFinite(output)) {
    metadata.cost = { input, output };
  }
  const inMod = Array.isArray(entry.modalities?.input) ? entry.modalities.input.filter((v): v is string => typeof v === 'string' && v.length > 0) : [];
  const outMod = Array.isArray(entry.modalities?.output) ? entry.modalities.output.filter((v): v is string => typeof v === 'string' && v.length > 0) : [];
  if (inMod.length > 0 || outMod.length > 0) metadata.modalities = { input: inMod, output: outMod };
  if (typeof entry.reasoning === 'boolean') metadata.reasoning = entry.reasoning;
  const effort = Array.isArray(entry.reasoning_options)
    ? entry.reasoning_options.find((option) => option?.type === 'effort')
    : undefined;
  const effortValues = Array.isArray(effort?.values)
    ? effort.values.filter((v): v is string => typeof v === 'string' && v.length > 0)
    : [];
  if (effortValues.length > 0) metadata.reasoningEffortOptions = effortValues;
  const context = entry.limit?.context;
  if (typeof context === 'number' && Number.isFinite(context)) metadata.contextLimit = context;
  if (typeof entry.family === 'string' && entry.family.length > 0) metadata.family = entry.family;
  if (typeof entry.release_date === 'string' && entry.release_date.length > 0) metadata.releaseDate = entry.release_date;
  if (typeof entry.last_updated === 'string' && entry.last_updated.length > 0) metadata.lastUpdated = entry.last_updated;
  if (typeof entry.providerShape === 'string' && entry.providerShape.length > 0) metadata.providerShape = entry.providerShape;
  return metadata;
}

/** Match + extract in one step. Returns undefined when nothing is known. */
export function lookupMetadata(
  catalog: SlimCatalog | null | undefined,
  providerSlug: string | null | undefined,
  modelId: string | null | undefined
): CatalogModelMetadata | undefined {
  const resolved = resolveCatalogProviderId(providerSlug);
  if (!resolved) return undefined;
  const entry = matchCatalogModel(catalog, resolved, modelId);
  if (!entry) return undefined;
  return extractMetadata(entry);
}

/**
 * Resolve the wire shape for a model id across the entire catalog (provider-
 * agnostic). Used for routing: `responses` → Responses API, `completions`/`chat`
 * → chat completions, `undefined` → caller decides fallback.
 * First tries an exact / canonical-suffix match; if that entry has no shape,
 * falls back to any model sharing the same family that does carry a shape
 * (e.g. `openai/gpt-6-luna` itself has no provider.shape but `aixy/…`
 * does, and both share `family=gpt-luna`). Case-insensitive.
 */
export function resolveProviderShape(
  catalog: SlimCatalog | null | undefined,
  modelId: string | null | undefined
): string | undefined {
  if (!catalog || !modelId) return undefined;
  const want = modelId.trim().toLowerCase();
  if (!want) return undefined;
  let family: string | undefined;
  // Pass 1: direct match with shape.
  for (const models of Object.values(catalog)) {
    if (!models || typeof models !== 'object') continue;
    for (const [key, entry] of Object.entries(models as Record<string, SlimModel>)) {
      const matchesKey = key.toLowerCase() === want;
      const canonical = typeof entry.canonical_model_id === 'string' ? entry.canonical_model_id.split('/').pop()?.toLowerCase() : undefined;
      const matchesCanonical = canonical === want;
      if (!matchesKey && !matchesCanonical) continue;
      if (typeof entry.providerShape === 'string' && entry.providerShape) return entry.providerShape;
      if (!family && typeof entry.family === 'string' && entry.family) family = entry.family;
    }
  }
  // Pass 2: family fallback — any model in the same family that carries a shape.
  if (family) {
    const famLower = family.toLowerCase();
    for (const models of Object.values(catalog)) {
      if (!models || typeof models !== 'object') continue;
      for (const entry of Object.values(models as Record<string, SlimModel>)) {
        if (typeof entry.family === 'string' && entry.family.toLowerCase() === famLower && typeof entry.providerShape === 'string' && entry.providerShape) {
          return entry.providerShape;
        }
      }
    }
  }
  return undefined;
}

/** Validate an already-slim cached payload (stored shape has no `models` wrapper). */
function asSlimCatalog(raw: unknown): SlimCatalog | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const catalog = raw as Record<string, unknown>;
  const keys = Object.keys(catalog);
  if (keys.length === 0) return null;
  for (const providerModels of Object.values(catalog)) {
    if (!providerModels || typeof providerModels !== 'object' || Array.isArray(providerModels)) return null;
    for (const model of Object.values(providerModels as Record<string, unknown>)) {
      if (!model || typeof model !== 'object' || Array.isArray(model)) return null;
    }
  }
  return catalog as SlimCatalog;
}

function slimCatalog(raw: unknown): SlimCatalog | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const catalog: SlimCatalog = {};
  for (const [providerId, provider] of Object.entries(raw as Record<string, unknown>)) {
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) continue;
    const models = (provider as { models?: unknown }).models;
    if (!models || typeof models !== 'object' || Array.isArray(models)) continue;
    const slimModels: Record<string, SlimModel> = {};
    for (const [modelId, model] of Object.entries(models as Record<string, unknown>)) {
      if (!model || typeof model !== 'object' || Array.isArray(model)) continue;
      const m = model as Record<string, unknown>;
      const slim: SlimModel = {};
      if (typeof m['name'] === 'string') slim.name = m['name'];
      if (typeof m['family'] === 'string') slim.family = m['family'];
      if (typeof m['release_date'] === 'string') slim.release_date = m['release_date'];
      if (typeof m['last_updated'] === 'string') slim.last_updated = m['last_updated'];
      if (typeof m['reasoning'] === 'boolean') slim.reasoning = m['reasoning'];
      if (Array.isArray(m['reasoning_options'])) slim.reasoning_options = m['reasoning_options'] as SlimModel['reasoning_options'];
      const cost = m['cost'];
      if (cost && typeof cost === 'object' && !Array.isArray(cost)) {
        const c = cost as Record<string, unknown>;
        if (typeof c['input'] === 'number' && typeof c['output'] === 'number') {
          slim.cost = { input: c['input'], output: c['output'] };
        }
      }
      const limit = m['limit'];
      if (limit && typeof limit === 'object' && !Array.isArray(limit) && typeof (limit as Record<string, unknown>)['context'] === 'number') {
        slim.limit = { context: (limit as Record<string, unknown>)['context'] as number };
      }
      const modalities = m['modalities'];
      if (modalities && typeof modalities === 'object' && !Array.isArray(modalities)) {
        const mo = modalities as Record<string, unknown>;
        const strings = (v: unknown): string[] =>
          Array.isArray(v) ? v.filter((item): item is string => typeof item === 'string') : [];
        slim.modalities = { input: strings(mo['input']), output: strings(mo['output']) };
      }
      if (typeof m['canonical_model_id'] === 'string') slim.canonical_model_id = m['canonical_model_id'];
      const provider = m['provider'];
      if (provider && typeof provider === 'object' && !Array.isArray(provider)) {
        const shape = (provider as Record<string, unknown>)['shape'];
        if (typeof shape === 'string' && shape.length > 0) slim.providerShape = shape;
      }
      slimModels[modelId] = slim;
    }
    if (Object.keys(slimModels).length > 0) catalog[providerId] = slimModels;
  }
  return Object.keys(catalog).length > 0 ? catalog : null;
}

/**
 * Read the cached slim catalog without attempting a refresh (fast path for
 * request routing). Returns the cached row even if stale, or null when no
 * row exists / is corrupt. Never triggers a network fetch.
 */
export async function getSlimCatalogFromCache(env: Env): Promise<SlimCatalog | null> {
  try {
    const row = await env.DB.prepare(
      'SELECT payload_json AS payloadJson FROM ai_models_dev_cache WHERE id = ?'
    )
      .bind(MODELS_DEV_CACHE_ID)
      .first<{ payloadJson: string }>();
    if (!row?.payloadJson) return null;
    return asSlimCatalog(JSON.parse(row.payloadJson));
  } catch {
    return null;
  }
}

/**
 * Load the slim catalog, refreshing from upstream when the cache row is
 * missing or older than the TTL. Never throws — returns null when no
 * metadata is available (stale row included: a failed refresh still
 * serves the previous snapshot).
 */
export async function getModelsDevCatalog(
  env: Env,
  fetchImpl: typeof fetch = fetch
): Promise<SlimCatalog | null> {
  let stale: SlimCatalog | null = null;
  let staleAt = 0;
  try {
    const row = await env.DB.prepare(
      'SELECT payload_json AS payloadJson, fetched_at AS fetchedAt FROM ai_models_dev_cache WHERE id = ?'
    )
      .bind(MODELS_DEV_CACHE_ID)
      .first<{ payloadJson: string; fetchedAt: string }>();
    if (row?.payloadJson) {
      try {
        const parsed = asSlimCatalog(JSON.parse(row.payloadJson));
        if (parsed) {
          stale = parsed;
          staleAt = Date.parse(row.fetchedAt) || 0;
          if (Date.now() - staleAt < MODELS_DEV_CACHE_TTL_MS) return parsed;
        }
      } catch {
        // Corrupt cache row: fall through to a live refresh.
      }
    }
  } catch {
    // Cache table missing (pre-migration) or unreadable: try live, else null.
  }

  try {
    const response = await fetchImpl(MODELS_DEV_API_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) return stale;
    const catalog = slimCatalog(await response.json());
    if (!catalog) return stale;
    try {
      const now = new Date().toISOString();
      await env.DB.prepare(
        'INSERT INTO ai_models_dev_cache (id, payload_json, fetched_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, fetched_at = excluded.fetched_at'
      )
        .bind(MODELS_DEV_CACHE_ID, JSON.stringify(catalog), now)
        .run();
    } catch {
      // Cache write is best-effort; the fetched catalog is still served.
    }
    return catalog;
  } catch {
    return stale;
  }
}
