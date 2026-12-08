import { z } from 'zod';

import {
  ORG_KIND_DEFAULT,
  ORG_SIZE_DEFAULT,
  PLAN_DEFAULT,
  ORG_KIND_TYPES,
  ORG_SIZE_TYPES,
  PLAN_OPTIONS
} from '@/features/organizations/constants/organization-new';

/**
 * Validation for the "Create a new organization" form. Mirrors Supabase's
 * `organizationDetailsSchema` extended with `plan` and `spend_cap`.
 */
export const organizationNewSchema = z.object({
  name: z.string().trim().min(1, 'Organization name is required'),
  kind: z.enum(Object.keys(ORG_KIND_TYPES) as [keyof typeof ORG_KIND_TYPES], {
    error: 'Select an organization type'
  }),
  size: z.enum(Object.keys(ORG_SIZE_TYPES) as [keyof typeof ORG_SIZE_TYPES]),
  plan: z.enum(Object.keys(PLAN_OPTIONS) as [keyof typeof PLAN_OPTIONS]),
  spendCap: z.boolean()
});

export type OrganizationNewFormValues = z.infer<typeof organizationNewSchema>;

export function organizationNewDefaultValues(): OrganizationNewFormValues {
  return {
    name: '',
    kind: ORG_KIND_DEFAULT,
    size: ORG_SIZE_DEFAULT,
    plan: PLAN_DEFAULT,
    spendCap: true
  };
}
