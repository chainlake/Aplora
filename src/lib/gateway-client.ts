'use client';

import { notifyQuotaExceeded } from '@/lib/quota-exceeded';

export type GatewayTokenGetter = () => Promise<string | null>;
export type GatewayOrgIdGetter = () => string | null;

declare global {
  interface Window {
    chainlakeGatewayBaseUrl?: string;
  }
}

let tokenGetter: GatewayTokenGetter | undefined;
let orgIdGetter: GatewayOrgIdGetter | undefined;

export function configureGatewayClient(getToken: GatewayTokenGetter | undefined): void {
  tokenGetter = getToken;
}

/**
 * Wires the client-selected "active org" (see use-active-org.ts) into every
 * gateway request as X-Org-Id. The gateway independently verifies the
 * caller actually belongs to this org before trusting it — see
 * browser-identity.ts's resolveOrg() on the gateway side. This function
 * existing at all is the front-end half of that design; without it every
 * request would fall back to the gateway's "exactly one org grant" case
 * only, breaking as soon as a user belongs to more than one org.
 */
export function configureGatewayOrgId(getOrgId: GatewayOrgIdGetter | undefined): void {
  orgIdGetter = getOrgId;
}

export function configureGatewayBaseUrl(baseUrl: string | undefined): void {
  if (typeof window === 'undefined') return;
  window.chainlakeGatewayBaseUrl = baseUrl?.replace(/\/$/, '') || undefined;
}

export function gatewayApiUrl(path: string): string {
  const baseUrl = typeof window === 'undefined' ? undefined : window.chainlakeGatewayBaseUrl;
  return baseUrl ? `${baseUrl}${path}` : path;
}

export function gatewayApiPath(directPath: string, _legacyPath = directPath): string {
  // The standalone gateway serves the direct paths on the same origin.
  // The old legacy fallback (`/api/data-explorer/*`, unrewritten
  // `/api/ai-settings/catalog/*`) only existed for the retired Cloudflare
  // route layout; using it here made AI Settings and the SQL editor 404.
  return directPath;
}

export async function gatewayFetch(
  path: string,
  init: RequestInit = {},
  opts?: { orgId?: string | null }
): Promise<Response> {
  const headers = new Headers(init.headers);
  // Same-origin builds (standalone console behind nginx) have no base URL,
  // but every /api request still needs the OIDC Bearer token. Never gate
  // this on `baseUrl`.
  if (tokenGetter) {
    const token = await tokenGetter();
    if (!token) throw new Error('Your session has expired. Please sign in again.');
    headers.set('Authorization', `Bearer ${token}`);
  }
  // An explicit `orgId` overrides the ambient active-org getter — this is
  // what lets cross-org surfaces (e.g. the All Organizations list's
  // per-card project counts, mirroring Supabase's OrganizationCard) ask
  // about org B while org A is still active, without switching the global
  // active org as a side effect. Pass `orgId: null` to omit the header
  // entirely. Omitted `opts` preserves the old behavior exactly.
  const orgId = opts && 'orgId' in opts ? opts.orgId : orgIdGetter?.();
  if (orgId) headers.set('X-Org-Id', orgId);
  const response = await fetch(gatewayApiUrl(path), { ...init, headers, cache: 'no-store' });
  if (response.status === 402) {
    // Usage-billing hard enforcement: surface the upgrade prompt without
    // touching the caller's own error handling (which still sees the raw
    // 402 response). Never throws -- a broken notification must not break
    // the underlying request.
    void response
      .clone()
      .json()
      .then((body: unknown) => {
        const error = (
          body as {
            error?: { code?: unknown; message?: unknown; meter?: unknown; plan?: unknown };
          } | null
        )?.error;
        if (error && error.code === 'quota_exceeded') {
          notifyQuotaExceeded({
            message: typeof error.message === 'string' ? error.message : '',
            ...(typeof error.meter === 'string' ? { meter: error.meter } : {}),
            ...(typeof error.plan === 'string' ? { plan: error.plan } : {})
          });
        }
      })
      .catch(() => {});
  }
  return response;
}
