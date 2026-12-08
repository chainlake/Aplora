import type { Env } from '../types';

/**
 * Public product URL (Batch 3 of the console→app migration, D2).
 * Every user-facing absolute link the gateway emits (email buttons,
 * Google account-linking landing pages) is built from this, so the next
 * domain move is a one-line ConfigMap change instead of another
 * scattered string replacement.
 *
 * Set via `APP_BASE_URL` in gateway-config.yaml. The fallback is the NEW
 * domain (not the old one): if ops ever drops the var, links must point
 * at the live product entry, never at a 301.
 */
export const DEFAULT_APP_BASE_URL = 'https://app.example.com';

export function appBaseUrl(env: Pick<Env, 'APP_BASE_URL'>): string {
  const configured = env.APP_BASE_URL?.trim().replace(/\/+$/, '');
  return configured || DEFAULT_APP_BASE_URL;
}
