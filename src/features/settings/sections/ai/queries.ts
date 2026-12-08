import { queryOptions } from '@tanstack/react-query';
import {
  getAiProviderModels,
  getAiProviders,
  getNativeAiProviders,
  getOrganizationAiModels,
  getSharedAiModels
} from './service';

export const aiSettingsKeys = {
  all: ['ai-settings'] as const,
  shared: () => [...aiSettingsKeys.all, 'shared-models'] as const,
  organization: () => [...aiSettingsKeys.all, 'organization-models'] as const,
  providers: () => [...aiSettingsKeys.all, 'providers'] as const,
  providerModels: () => [...aiSettingsKeys.all, 'provider-models'] as const,
  nativeProviders: () => [...aiSettingsKeys.all, 'native-providers'] as const
};

export const sharedAiModelsQueryOptions = () =>
  queryOptions({
    queryKey: aiSettingsKeys.shared(),
    queryFn: getSharedAiModels
  });
export const organizationAiModelsQueryOptions = () =>
  queryOptions({
    queryKey: aiSettingsKeys.organization(),
    queryFn: getOrganizationAiModels
  });
export const aiProvidersQueryOptions = () =>
  queryOptions({
    queryKey: aiSettingsKeys.providers(),
    queryFn: getAiProviders
  });
export const aiProviderModelsQueryOptions = () =>
  queryOptions({
    queryKey: aiSettingsKeys.providerModels(),
    queryFn: getAiProviderModels
  });

export const nativeAiProvidersQueryOptions = () =>
  queryOptions({
    queryKey: aiSettingsKeys.nativeProviders(),
    queryFn: getNativeAiProviders
  });
