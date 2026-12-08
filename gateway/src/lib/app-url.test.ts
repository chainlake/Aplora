// Batch 3 (console→app migration, D2): every user-facing absolute link
// the gateway emits derives from APP_BASE_URL, defaulting to the new
// product entry. These tests pin the new domain for email buttons and
// the Google account-linking landing page.
import { describe, expect, test } from 'bun:test';

import { appBaseUrl, DEFAULT_APP_BASE_URL } from './app-url';
import { googleLinkFailureUrl, googleLinkSuccessUrl } from '../api/connected-accounts';
import { memberRemovedHtml, orgInviteHtml, passwordChangedHtml, roleChangedHtml } from './email-templates';
import type { Env } from '../types';

describe('appBaseUrl', () => {
  test('defaults to the new product entry when unset', () => {
    expect(appBaseUrl({} as Env)).toBe('https://app.example.com');
    expect(DEFAULT_APP_BASE_URL).toBe('https://app.example.com');
  });

  test('honors APP_BASE_URL and trims a trailing slash', () => {
    expect(appBaseUrl({ APP_BASE_URL: 'https://app.example.com/' } as Env)).toBe(
      'https://app.example.com'
    );
  });

  test('blank APP_BASE_URL falls back to the new domain, never the old one', () => {
    expect(appBaseUrl({ APP_BASE_URL: '   ' } as Env)).not.toContain('console.example.com');
  });
});

describe('gateway user-facing links point at the new domain', () => {
  const env = { APP_BASE_URL: 'https://app.example.com' } as Env;

  test('email buttons link to the product entry', () => {
    for (const html of [
      passwordChangedHtml('Ada'),
      orgInviteHtml('Ada', 'Acme', 'org:member'),
      roleChangedHtml('Ada', 'Acme', 'org:admin'),
      memberRemovedHtml('Ada', 'Acme')
    ]) {
      expect(html).toContain('https://app.example.com');
      expect(html).not.toContain('console.example.com');
    }
  });

  test('Google account-linking landing URLs use the new domain', () => {
    expect(googleLinkSuccessUrl(env)).toBe(
      'https://app.example.com/account/connected-accounts/callback?status=success'
    );
    expect(googleLinkFailureUrl(env)).toBe(
      'https://app.example.com/account/connected-accounts/callback?status=error'
    );
  });
});
