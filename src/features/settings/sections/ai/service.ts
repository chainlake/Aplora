import type {
  CreateSharedAiModel,
  OrganizationAiModel,
  AiProviderDefinition,
  AiProviderModel,
  NativeAiProvider,
  SharedAiModel
} from './types';
import { gatewayApiPath, gatewayFetch } from '@/lib/gateway-client';

function gatewayPath(path: string): string {
  if (path.startsWith('/api/ai-settings/catalog/'))
    return path.replace('/api/ai-settings/catalog/', '/api/ai-catalog/');
  return path;
}

interface GatewayEnvelope<T> {
  success: boolean;
  data: T;
  error?: { message?: string };
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await gatewayFetch(gatewayApiPath(gatewayPath(url), url), {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers }
  });
  const payload = (await response.json()) as GatewayEnvelope<T>;
  if (!response.ok || !payload.success)
    throw new Error(payload.error?.message || 'AI Settings request failed.');
  return payload.data;
}

export function getSharedAiModels(): Promise<SharedAiModel[]> {
  return request('/api/ai-settings/shared-models');
}
export function createSharedAiModel(model: CreateSharedAiModel): Promise<SharedAiModel> {
  return request('/api/ai-settings/shared-models', {
    method: 'POST',
    body: JSON.stringify(model)
  });
}
export function updateSharedAiModel(
  id: string,
  // `model` is accepted by PATCH purely for routing-key propagation
  // when a referenced provider-model id is edited (gateway allows it
  // with UNIQUE protection); all other callers pass name/enabled/flags.
  patch: Partial<Pick<CreateSharedAiModel, 'name' | 'enabled' | 'isDefault'>> & { model?: string }
): Promise<SharedAiModel> {
  return request(`/api/ai-settings/shared-models/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(patch)
  });
}
export function deleteSharedAiModel(id: string): Promise<void> {
  return request(`/api/ai-settings/shared-models/${id}`, { method: 'DELETE' });
}
export function getOrganizationAiModels(): Promise<OrganizationAiModel[]> {
  return request('/api/ai-settings/organization-models');
}
export function updateOrganizationAiModel(
  modelId: string,
  enabled: boolean,
  isDefault: boolean
): Promise<OrganizationAiModel[]> {
  return request('/api/ai-settings/organization-models', {
    method: 'PUT',
    body: JSON.stringify({ modelId, enabled, isDefault })
  });
}
export function getAiProviders(): Promise<AiProviderDefinition[]> {
  return request('/api/ai-settings/catalog/providers');
}
export function createAiProvider(input: Record<string, unknown>): Promise<AiProviderDefinition> {
  return request('/api/ai-settings/catalog/providers', {
    method: 'POST',
    body: JSON.stringify(input)
  });
}
export function updateAiProvider(
  id: string,
  input: Record<string, unknown>
): Promise<AiProviderDefinition> {
  return request(`/api/ai-settings/catalog/providers/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(input)
  });
}
export function deleteAiProvider(id: string, cascade = false): Promise<void> {
  return request(`/api/ai-settings/catalog/providers/${id}${cascade ? '?cascade=true' : ''}`, {
    method: 'DELETE'
  });
}
export function getAiProviderModels(): Promise<AiProviderModel[]> {
  return request('/api/ai-settings/catalog/provider-models');
}
export function createAiProviderModel(input: Record<string, unknown>): Promise<AiProviderModel> {
  return request('/api/ai-settings/catalog/provider-models', {
    method: 'POST',
    body: JSON.stringify(input)
  });
}
export function updateAiProviderModel(
  id: string,
  input: Record<string, unknown>
): Promise<AiProviderModel> {
  return request(`/api/ai-settings/catalog/provider-models/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(input)
  });
}
export function deleteAiProviderModel(id: string): Promise<void> {
  return request(`/api/ai-settings/catalog/provider-models/${id}`, {
    method: 'DELETE'
  });
}
export function getNativeAiProviders(): Promise<NativeAiProvider[]> {
  return request('/api/ai-settings/catalog/native-providers');
}
export function createNativeAiProvider(input: Record<string, unknown>): Promise<NativeAiProvider> {
  return request('/api/ai-settings/catalog/native-providers', {
    method: 'POST',
    body: JSON.stringify(input)
  });
}
export function updateNativeAiProvider(
  id: string,
  input: Record<string, unknown>
): Promise<NativeAiProvider> {
  return request(`/api/ai-settings/catalog/native-providers/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(input)
  });
}
export function deleteNativeAiProvider(id: string): Promise<void> {
  return request(`/api/ai-settings/catalog/native-providers/${id}`, { method: 'DELETE' });
}
