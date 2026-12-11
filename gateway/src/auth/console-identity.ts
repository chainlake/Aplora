import type { Env, Identity } from '../types';
import { textEncoder } from '../lib/http';

function base64(value: string): Uint8Array {
  const padded =
    value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (item) => item.charCodeAt(0));
}

export async function verifyConsoleIdentity(request: Request, env: Env): Promise<Identity> {
  const token = request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '');
  const [header, payload, signature] = token?.split('.') || [];
  if (!header || !payload || !signature) throw new Error('Missing Console identity assertion.');
  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder().encode(env.CONSOLE_IDENTITY_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    base64(signature).buffer as ArrayBuffer,
    textEncoder().encode(`${header}.${payload}`)
  );
  const data = JSON.parse(new TextDecoder().decode(base64(payload))) as Identity & {
    iss?: string;
    aud?: string;
    platformRole?: unknown;
  };
  // NOTE: `chainlake-console` / `chainlake-gateway` are the signed `iss`/`aud`
  // values of the identity assertion — a wire-level contract between the
  // console and gateway, unrelated to the product name (now SemaQuery).
  // Renaming them breaks every in-flight assertion; leave as-is.
  if (
    !valid ||
    data.iss !== 'chainlake-console' ||
    data.aud !== 'chainlake-gateway' ||
    !data.sub ||
    !data.orgId ||
    !data.connection ||
    data.exp * 1000 < Date.now()
  )
    throw new Error('Invalid or expired Console identity assertion.');
  // Normalize to the API roles every gate compares against ('org:admin' |
  // 'org:member'): minters may carry raw workspace roles ('admin'), which
  // would otherwise fail the `!== 'org:admin'` gates downstream.
  const rawRole =
    typeof data.organizationRole === 'string' ? data.organizationRole.trim().toLowerCase() : '';
  return {
    ...data,
    organizationId: typeof data.organizationId === 'string' ? data.organizationId : undefined,
    organizationRole:
      rawRole === 'org:admin' ||
      rawRole === 'owner' ||
      rawRole === 'admin' ||
      rawRole.endsWith(':admin')
        ? 'org:admin'
        : rawRole
          ? 'org:member'
          : undefined,
    // No platform tier: console assertions can no longer mint platform_admin.
    platformRole: 'user' as const
  };
}
