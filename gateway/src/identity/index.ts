import type { Env } from '../types';
import { BetterAuthIdentityProvider } from './better-auth-provider';
import { ZitadelIdentityProvider } from './zitadel-provider';
import type { IdentityProvider } from './types';

export * from './types';
export { BetterAuthIdentityProvider } from './better-auth-provider';
export { ZitadelIdentityProvider } from './zitadel-provider';

/**
 * Provider selection is env-driven. better-auth is the default (self-hosted,
 * no external IdP); Zitadel stays as the legacy rollback path.
 */
export function authProviderKind(env: Env): 'zitadel' | 'better-auth' {
  return env.AUTH_PROVIDER === 'zitadel' ? 'zitadel' : 'better-auth';
}

const providers = {
  zitadel: new ZitadelIdentityProvider(),
  'better-auth': new BetterAuthIdentityProvider()
} satisfies Record<'zitadel' | 'better-auth', IdentityProvider>;

export function getIdentityProvider(env: Env): IdentityProvider {
  return providers[authProviderKind(env)];
}
