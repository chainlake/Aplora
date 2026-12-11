// Barrel for the permission module. Lets callers do
//   import { canView, canMutateResource, ... } from '../permissions';
// instead of reaching into individual files.
//
// Note: there is no platform tier anymore (org admins are the top of the
// hierarchy). Admin gates live in src/auth/organization-admin.ts. See
// docs/chainlake-permission-model.md.

export * from './types';
export * from './can-view';
export * from './can-mutate';
export * from './can-promote';
export * from './resource-permissions';
export * from './promotion-requests';
export * from './capabilities';
export * from './org-admin-gate';
export * from './scope-change-hooks';
export * from './promotion-request-guards';
