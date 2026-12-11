import { describe, expect, test } from 'bun:test';

import { resolveTenantModelCallConfig, type GatewayAgentModel } from './models';
import type { Env } from '../types';

function envFor(providerType: string): Env {
  const db = {
    prepare(sql: string) {
      return {
        bind: () => ({
          first: async () => {
            if (sql.includes('FROM org_providers')) return { providerType };
            if (sql.includes('FROM tenant_provider_credentials')) return null;
            return null;
          }
        })
      };
    }
  };
  return { DB: db } as unknown as Env;
}

function model(): GatewayAgentModel {
  return {
    id: 'm1',
    name: 'qwen3:8b',
    provider: 'Local Ollama',
    providerBaseUrl: 'http://ollama.test:11434/v1',
    model: 'qwen3:8b',
    isDefault: true,
    tier: 'org',
    orgProviderId: 'p1',
    providerScope: 'org',
    vision: false,
    free: false
  };
}

describe('resolveTenantModelCallConfig', () => {
  test('allows an authless OpenAI-compatible provider (e.g. Ollama)', async () => {
    await expect(
      resolveTenantModelCallConfig(envFor('openai-compatible'), model())
    ).resolves.toEqual({
      apiKey: '',
      baseUrl: 'http://ollama.test:11434/v1',
      providerType: 'openai-compatible'
    });
  });

  test('continues requiring credentials for native catalog providers', async () => {
    await expect(resolveTenantModelCallConfig(envFor('native'), model())).rejects.toThrow(
      'has no configured credential'
    );
  });
});
