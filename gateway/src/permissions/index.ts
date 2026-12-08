// Barrel for the permission module. Lets callers do
//   import { canView, canMutateResource, ... } from '../permissions';
// instead of reaching into individual files.
//
// Note: there is intentionally no `./platform-operator` re-export here. The
// Zitadel Project Role `platform_admin` is checked directly via
// `Identity.platformRole`, and each API handler that needs it uses
// `requirePlatformAdmin` from src/auth/platform-admin.ts. See
// docs/chainlake-permission-model.md §3.3.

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
