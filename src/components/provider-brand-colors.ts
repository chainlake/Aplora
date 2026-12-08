'use client';

/**
 * UI-006 single source of truth for vendor brand colors.
 * Vendor brand hues are an approved DESIGN.md appendix-A exemption
 * (they are trademarks, not theme colors): keep the hex, keep it once.
 * Black-branded providers use currentColor so they invert in dark mode.
 */
export const PROVIDER_BRAND_COLORS: Record<string, string> = {
  anthropic: '#D97757',
  'github-copilot': '#6e40c9',
  google: '#4285F4',
  deepseek: '#4D6BFE',
  openrouter: '#7C3AED'
};
