// Envelope encryption for Org/Personal provider credentials (tenant providers).
//
// Uses the Cloudflare Workers native Web Crypto API (crypto.subtle) — AES-GCM.
// The master key comes from the Worker secret env.TENANT_CREDENTIAL_ENCRYPTION_KEY
// (base64-encoded 32 bytes). It is never generated or hard-coded in code.
//
// Security properties (enforced by construction):
//   - A fresh random 96-bit IV is generated for every encryption, so encrypting
//     the same plaintext twice yields different ciphertext.
//   - Decrypting with the wrong master key fails (AES-GCM authenticates the
//     ciphertext and tag), it never returns garbage plaintext.
//   - Plaintext credentials only ever live in process memory during a single
//     LLM call; they are never logged, cached, or returned to clients.
//
// The master key CryptoKey is imported once per request (Workers are stateless;
// there is no shared module cache to benefit from). Importing a fresh key per
// call is negligible for the low call volume of credential decryption.

import type { Env } from '../types';

function toBytes(value: string): ArrayBuffer {
  const chars = atob(value);
  const bytes = new Uint8Array(chars.length);
  for (let index = 0; index < chars.length; index += 1) {
    bytes[index] = chars.charCodeAt(index);
  }
  return bytes.buffer as ArrayBuffer;
}

/** Import the base64-encoded master key as a raw AES-GCM CryptoKey. */
async function importMasterKey(env: Env): Promise<CryptoKey> {
  const encoded = env.TENANT_CREDENTIAL_ENCRYPTION_KEY?.trim();
  if (!encoded) {
    throw new Error('Tenant credential encryption key is not configured.');
  }
  let raw: ArrayBuffer;
  try {
    raw = toBytes(encoded);
  } catch {
    throw new Error('Tenant credential encryption key is not valid base64.');
  }
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

function toBase64(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < view.length; offset += chunkSize) {
    binary += String.fromCharCode(...view.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function fromBase64(value: string): ArrayBuffer {
  return toBytes(value);
}

/**
 * Encrypt a plaintext provider credential. Returns the base64 ciphertext and a
 * fresh random base64 96-bit IV. Caller stores both in D1 and discards the
 * plaintext.
 */
export async function encryptTenantCredential(
  env: Env,
  plaintext: string
): Promise<{ ciphertext: string; iv: string }> {
  const key = await importMasterKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12)); // 96-bit IV
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(plaintext)
  );
  return { ciphertext: toBase64(ciphertext), iv: toBase64(iv) };
}

/**
 * Decrypt a stored credential. Throws when the ciphertext was produced with a
 * different master key (authentication failure), when the IV/ciphertext are
 * malformed, or when the master key is missing.
 */
export async function decryptTenantCredential(
  env: Env,
  ciphertext: string,
  iv: string
): Promise<string> {
  const key = await importMasterKey(env);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64(iv) },
    key,
    fromBase64(ciphertext)
  );
  return new TextDecoder().decode(plaintext);
}
