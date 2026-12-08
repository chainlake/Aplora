export interface SharedAiModel {
  id: string;
  name: string;
  provider: string;
  providerAlias: string | null;
  providerModelId: string | null;
  model: string;
  enabled: number;
  isDefault: number;
  createdAt: string;
  updatedAt: string;
}

export interface OrganizationAiModel {
  id: string;
  name: string;
  provider: string;
  model: string;
  sharedEnabled: number;
  sharedDefault: number;
  organizationEnabled: number | null;
  organizationDefault: number | null;
}

export interface CreateSharedAiModel {
  name: string;
  /** Platform-level provider model ID. Mutually exclusive with orgProviderModelId. */
  providerModelId?: string;
  /** Org-level provider model ID. Mutually exclusive with providerModelId. */
  orgProviderModelId?: string;
  enabled: boolean;
  isDefault: boolean;
}

export interface AiProviderDefinition {
  id: string;
  name: string;
  slug: string;
  providerType: 'native' | 'openai-compatible';
  baseUrl: string | null;
  credentialAlias: string | null;
  cloudflareProviderId: string | null;
  isActive: number;
}
export interface AiProviderModel {
  id: string;
  providerId: string;
  name: string;
  model: string;
  isActive: number;
  providerName: string;
  providerSlug: string;
  providerAlias: string | null;
}

export interface NativeAiProvider {
  id: string;
  name: string;
  slug: string;
  isActive: number;
  sortOrder: number;
}
