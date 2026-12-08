import type { Env } from '../types';
import { LogtoIdentityProvider } from './logto-provider';
import { ZitadelIdentityProvider } from './zitadel-provider';
import type { IdentityProvider } from './types';

export * from './types';
export { LogtoIdentityProvider } from './logto-provider';
export { ZitadelIdentityProvider } from './zitadel-provider';

/**
 * Provider selection is intentionally env-driven so the Zitadel path stays
 * available as a rollback until Logto reaches feature parity.
 */
export function authProviderKind(env: Env): 'zitadel' | 'logto' {
  return env.AUTH_PROVIDER === 'logto' ? 'logto' : 'zitadel';
}

const providers = {
  zitadel: new ZitadelIdentityProvider(),
  logto: new LogtoIdentityProvider()
} satisfies Record<'zitadel' | 'logto', IdentityProvider>;

export function getIdentityProvider(env: Env): IdentityProvider {
  return providers[authProviderKind(env)];
}
