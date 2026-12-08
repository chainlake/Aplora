'use client';

/**
 * @deprecated Replaced by `TeamMembersTable`. The previous `MembersCard`
 * was a list-row layout for the Team page (org info card on top,
 * members list, leave-org card at the bottom). The Team page now
 * renders a Supabase Studio–style team table via `TeamMembersTable`,
 * with the org-info form moved to the Organization Settings page.
 * This shim is kept only so any stale import paths still resolve; new
 * callers should import the new component directly.
 */
export { TeamMembersTable as MembersCard } from './team-members-table';
