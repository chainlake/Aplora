/**
 * Constants for the "Create a new organization" form (Supabase-style shell).
 *
 * Ported from Supabase Studio's `NewOrg/OrganizationDetailsFields.tsx` (kind /
 * size) and `NewOrg/NewOrgForm.tsx` (plan tiers). Values are collected in the
 * UI only — kind / size / plan / spendCap are held here for the future
 * chainlake-gateway backend to persist (see organization-new-page.tsx for
 * details).
 */

export const ORG_KIND_TYPES = {
  PERSONAL: 'Personal',
  EDUCATIONAL: 'Educational',
  STARTUP: 'Startup',
  AGENCY: 'Agency',
  COMPANY: 'Company',
  UNDISCLOSED: 'N/A'
} as const;

export const ORG_KIND_DEFAULT = 'PERSONAL';

export type OrgKind = keyof typeof ORG_KIND_TYPES;

export const ORG_SIZE_TYPES = {
  '1': '1 - 10',
  '10': '10 - 49',
  '50': '50 - 99',
  '100': '100 - 299',
  '300': 'More than 300'
} as const;

export const ORG_SIZE_DEFAULT = '1';

export type OrgSize = keyof typeof ORG_SIZE_TYPES;

export const PLAN_OPTIONS = {
  FREE: 'Free',
  PRO: 'Pro',
  TEAM: 'Team'
} as const;

export const PLAN_DEFAULT = 'FREE';

export type OrgPlan = keyof typeof PLAN_OPTIONS;
