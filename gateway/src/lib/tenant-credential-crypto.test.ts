// Unit tests for tenant credential envelope encryption (task §2.2).
//
// The three required assertions:
//   1. decrypt(encrypt(x)) === x  (round trip)
//   2. decrypting with the WRONG master key throws (it does NOT return garbage
//      plaintext — AES-GCM authenticates the ciphertext/tag)
//   3. encrypting the same plaintext twice yields different ciphertext
//      (because a fresh random IV is used every time)

import { describe, expect, test } from 'bun:test';

import { decryptTenantCredential, encryptTenantCredential } from './tenant-credential-crypto';
import type { Env } from '../types';

// A base64-encoded 32-byte key (like `openssl rand -base64 32`).
const KEY_A = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const KEY_B = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVoxMjM0NTY=';

function makeEnv(key: string): Env {
  return { TENANT_CREDENTIAL_ENCRYPTION_KEY: key } as Env;
}

describe('tenant credential envelope encryption', () => {
  test('decrypt(encrypt(x)) returns the original plaintext', async () => {
    const env = makeEnv(KEY_A);
    const secret = 'sk-1234567890abcdef-SECRET-API-KEY';
    const { ciphertext, iv } = await encryptTenantCredential(env, secret);
    const roundTrip = await decryptTenantCredential(env, ciphertext, iv);
    expect(roundTrip).toBe(secret);
  });

  test('the stored ciphertext is not the plaintext', async () => {
    const env = makeEnv(KEY_A);
    const secret = 'sk-visible-in-plaintext-98765';
    const { ciphertext } = await encryptTenantCredential(env, secret);
    expect(ciphertext).not.toContain(secret);
    // The plaintext string (or any substring) must not appear base64-encoded.
    expect(ciphertext.includes(Buffer.from(secret, 'utf-8').toString('base64'))).toBe(false);
  });

  test('decrypting with the wrong master key throws (no garbage plaintext)', async () => {
    const secret = 'sk-wrong-key-guard';
    const { ciphertext, iv } = await encryptTenantCredential(makeEnv(KEY_A), secret);
    // Authenticated decryption with a different key must fail loudly.
    await expect(decryptTenantCredential(makeEnv(KEY_B), ciphertext, iv)).rejects.toThrow();
  });

  test('encrypting the same plaintext twice yields different ciphertext (random IV)', async () => {
    const env = makeEnv(KEY_A);
    const secret = 'sk-same-input-twice';
    const first = await encryptTenantCredential(env, secret);
    const second = await encryptTenantCredential(env, secret);
    expect(first.ciphertext).not.toBe(second.ciphertext);
    expect(first.iv).not.toBe(second.iv);
  });

  test('decrypting a tampered ciphertext throws', async () => {
    const env = makeEnv(KEY_A);
    const secret = 'sk-tamper-guard';
    const { ciphertext, iv } = await encryptTenantCredential(env, secret);
    const bytes = Uint8Array.from(Buffer.from(ciphertext, 'base64'));
    bytes[bytes.length - 1] ^= 0xff; // flip a bit in the ciphertext
    await expect(decryptTenantCredential(env, Buffer.from(bytes).toString('base64'), iv)).rejects.toThrow();
  });

  test('missing master key throws a clear error', async () => {
    const env = {} as Env;
    await expect(encryptTenantCredential(env, 'sk-x')).rejects.toThrow(/encryption key is not configured/);
  });
});
