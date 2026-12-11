import { gatewayApiPath, gatewayFetch } from '@/lib/gateway-client';

export interface OrgProviderModel {
  id: string;
  orgProviderId: string;
  name: string;
  model: string;
  /** 'responses' | 'chat-completions' | null (null = LangChain default). */
  endpoint?: string | null;
  isActive: number;
  isDefault: number;
  createdAt: string;
  updatedAt: string;
}

export interface OrgProvider {
  id: string;
  scope: 'org' | 'personal';
  name: string;
  providerType: 'native' | 'openai-compatible';
  /** Catalog slug this native provider was based on (native providers only). */
  nativeProviderSlug?: string;
  baseUrl?: string;
  isActive: boolean;
  /** Whether a credential is configured. Never contains the key itself. */
  hasCredential: boolean;
  models: OrgProviderModel[];
  createdAt: string;
  updatedAt: string;
}

interface GatewayEnvelope<T> {
  success: boolean;
  data: T;
  error?: { message?: string };
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await gatewayFetch(gatewayApiPath(url, url), {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers }
  });
  const payload = (await response.json()) as GatewayEnvelope<T>;
  if (!response.ok || !payload.success)
    throw new Error(payload.error?.message || 'Provider request failed.');
  return payload.data;
}

export function getOrgProviders(scope?: 'org' | 'personal'): Promise<OrgProvider[]> {
  const query = scope ? `?scope=${scope}` : '';
  return request(`/api/org-providers${query}`);
}

/**
 * Probe an OpenAI-compatible `/models` endpoint and return its model ids
 * (Astonish-style auto-discovery for the connect form — no persistence).
 */
export function fetchProviderModels(input: {
  baseUrl: string;
  apiKey?: string;
}): Promise<string[]> {
  return request<{ models: string[] }>('/api/org-providers/fetch-models', {
    method: 'POST',
    body: JSON.stringify(input)
  }).then((data) => data.models);
}

export function createOrgProvider(input: {
  scope: 'org' | 'personal';
  name: string;
  providerType: 'native' | 'openai-compatible';
  /** Catalog slug required when providerType is 'native'. */
  slug?: string;
  baseUrl?: string;
  apiKey?: string;
}): Promise<OrgProvider> {
  return request('/api/org-providers', {
    method: 'POST',
    body: JSON.stringify(input)
  });
}

export function updateOrgProvider(
  id: string,
  patch: { name?: string; baseUrl?: string | null; isActive?: boolean }
): Promise<OrgProvider> {
  return request(`/api/org-providers/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(patch)
  });
}

export function rotateOrgProviderCredential(
  id: string,
  apiKey: string
): Promise<{ id: string; hasCredential: boolean; updatedAt: string }> {
  return request(`/api/org-providers/${id}/credential`, {
    method: 'PUT',
    body: JSON.stringify({ apiKey })
  });
}

export function deleteOrgProvider(id: string): Promise<void> {
  return request(`/api/org-providers/${id}`, { method: 'DELETE' });
}

export function addOrgProviderModel(
  providerId: string,
  input: { name: string; model: string; isDefault?: boolean; endpoint?: string }
): Promise<OrgProviderModel> {
  return request(`/api/org-providers/${providerId}/models`, {
    method: 'POST',
    body: JSON.stringify(input)
  });
}

export function updateOrgProviderModel(
  id: string,
  patch: { name?: string; isActive?: boolean; isDefault?: boolean; endpoint?: string | null }
): Promise<OrgProviderModel> {
  return request(`/api/org-provider-models/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(patch)
  });
}

export function deleteOrgProviderModel(id: string): Promise<void> {
  return request(`/api/org-provider-models/${id}`, { method: 'DELETE' });
}
