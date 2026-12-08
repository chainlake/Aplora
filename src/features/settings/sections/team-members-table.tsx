'use client';

import * as React from 'react';
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { useOrgList, orgListQueryKey } from '@/lib/auth/use-org-list';
import { useIsActiveOrgAdmin } from '@/lib/auth/use-active-org-role';
import { useAuthUser } from '@/lib/auth/use-auth-user';
import { focusOnMount } from '@/lib/utils';

import { Icons } from '@/components/icons';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import {
  inviteOrgMember,
  listOrgMembers,
  removeOrgMember,
  updateOrgMemberRole,
  type OrgMember,
  type OrgMemberRole
} from '@/features/organizations/org-admin-service';
import { userFacingError } from '@/lib/user-error';

// Module-level empty array so the `data?.members ?? FALLBACK_MEMBERS` line
// below resolves to the same reference every render when there's no data,
// otherwise the downstream `useMemo` would see a "new" array on every
// render and exhaust the react-hooks/exhaustive-deps lint check (and
// re-filter the list on every render for no reason).
const FALLBACK_MEMBERS: OrgMember[] = [];

/**
 * Team page — backed by chainlake-gateway's org-admin proxy
 * (GET/POST /api/orgs/:id/members, PATCH/DELETE
 * /api/orgs/:id/members/:authorizationId). Only covers inviting an
 * EXISTING Zitadel user by email -- the gateway returns 501 for an email
 * with no matching account, and this UI surfaces that as a real error
 * rather than pretending it might have worked. See org-admin.ts's header
 * comment for why the "brand new user" path isn't built yet.
 *
 * `useIsActiveOrgAdmin()` (true only for org:admin) hides the
 * invite/change-role/remove affordances from org:member. The gateway
 * re-checks every request regardless of what this component decided to
 * render -- this is a display decision, not the security boundary.
 *
 * Role model follows chainlake-gateway's docs/chainlake-permission-model.md
 * §1: org:admin / org:member. There is no org:owner tier (the org creator
 * is just org:admin like any later invitee) and no org:viewer read-only
 * tier (any member can edit org-shared content per §3.4). Every member
 * row goes through the same role dropdown + remove button, including the
 * current user's own row -- an org:admin can demote themselves the same
 * way they'd demote anyone else (the only difference is that demoting
 * yourself hides the org-admin UI from this session immediately, via the
 * orgListQueryKey invalidation below).
 */
function membersQueryOptions(orgId: string | null) {
  return queryOptions({
    queryKey: ['orgs', orgId, 'members'] as const,
    queryFn: () =>
      orgId ? listOrgMembers(orgId) : Promise.resolve({ members: [] as OrgMember[] }),
    enabled: Boolean(orgId),
    staleTime: 30_000
  });
}

export function TeamMembersTable() {
  const { t } = useTranslation();
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  const { isLoaded, organizations } = useOrgList();
  const organization = organizations.find((org) => org.id === activeOrgId);
  const isOrgAdmin = useIsActiveOrgAdmin();
  const { user: currentUser } = useAuthUser();
  const queryClient = useQueryClient();

  const {
    data,
    isLoading: membersLoading,
    error: membersError
  } = useQuery(membersQueryOptions(activeOrgId));
  const members = data?.members ?? FALLBACK_MEMBERS;

  const [inviteOpen, setInviteOpen] = React.useState(false);
  const [confirmRemove, setConfirmRemove] = React.useState<OrgMember | null>(null);
  const [removing, setRemoving] = React.useState(false);
  const [updatingRoleId, setUpdatingRoleId] = React.useState<string | null>(null);
  // Local-state search for the "Filter members" input above the table.
  // The Team page has no sidebar/list that needs to share this, so URL
  // state is overkill -- the Supabase page this is modeled on uses
  // local state too. Substring match against display name OR login name
  // (i.e. email-ish identifier) covers both "name" and "email" filters
  // since the team data here doesn't carry a separate email field.
  const [search, setSearch] = React.useState('');
  const filteredMembers = React.useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return members;
    return members.filter((member) => {
      const name = member.displayName?.toLowerCase() ?? '';
      const login = member.loginName?.toLowerCase() ?? '';
      return name.includes(q) || login.includes(q);
    });
  }, [members, search]);

  function invalidateMembers() {
    return queryClient.invalidateQueries({ queryKey: ['orgs', activeOrgId, 'members'] });
  }

  async function handleRoleChange(member: OrgMember, role: OrgMemberRole) {
    if (!activeOrgId || !member.authorizationId || member.role === role) return;
    setUpdatingRoleId(member.authorizationId);
    try {
      await updateOrgMemberRole(activeOrgId, member.authorizationId, role);
      const name = member.displayName || member.loginName || t('team.roleMember');
      toast.success(
        role === 'org:admin'
          ? t('team.roleUpdatedAdmin', { name })
          : t('team.roleUpdatedMember', { name })
      );
      await invalidateMembers();
      // If the changed member is the person doing the changing (an
      // org:admin can demote/promote themselves), also invalidate
      // orgListQueryKey -- useOrgList()/useIsActiveOrgAdmin() (which the
      // audit log card and other org-admin-gated UI read from) has its
      // own 60s staleTime and won't otherwise pick this up until it
      // naturally expires. Found via real testing: an org:admin -> member
      // role change took about a minute to be reflected in the UI without
      // this. Other members' role changes don't need this -- only the
      // acting user's own admin status matters for what THIS session's
      // UI shows.
      if (member.userId === currentUser?.id) {
        await queryClient.invalidateQueries({ queryKey: orgListQueryKey });
      }
    } catch (error) {
      toast.error(userFacingError(error, t('team.roleUpdateError')));
    } finally {
      setUpdatingRoleId(null);
    }
  }

  async function handleRemove() {
    if (!activeOrgId || !confirmRemove?.authorizationId) return;
    setRemoving(true);
    try {
      await removeOrgMember(activeOrgId, confirmRemove.authorizationId);
      toast.success(t('team.removeSuccess'));
      setConfirmRemove(null);
      await invalidateMembers();
    } catch (error) {
      toast.error(userFacingError(error, t('team.removeError')));
    } finally {
      setRemoving(false);
    }
  }

  if (!isLoaded) {
    return <div className='text-muted-foreground text-body'>{t('team.loading')}</div>;
  }
  if (!organization) {
    return <div className='text-muted-foreground text-body'>{t('team.notSelected')}</div>;
  }

  return (
    <div className='space-y-4'>
      {/* The Settings shell renders the "Team" heading above this table, so
          the inner header is just the actions row -- search input on the
          left, invite action on the right, matching Supabase's Team page.
          The space-y-4 above only separates this row from the table below
          (space-y never adds margin above the first child). */}
      <div className='flex items-center gap-2'>
        <div className='relative max-w-xs flex-1'>
          <Icons.search className='text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2' />
          <Input
            type='search'
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t('team.filterPlaceholder')}
            aria-label={t('team.filterPlaceholder')}
            className='h-7 pl-8 text-xs md:text-xs'
          />
        </div>
        {isOrgAdmin ? (
          <Button size='sm' onClick={() => setInviteOpen(true)} className='ml-auto shrink-0'>
            {t('team.inviteMember')}
          </Button>
        ) : null}
      </div>

      {membersError ? (
        <div className='border-destructive/30 bg-destructive/5 rounded-lg border p-4'>
          <p className='text-destructive text-sm font-medium'>{t('team.errorTitle')}</p>
          <p className='text-muted-foreground text-body'>{userFacingError(membersError)}</p>
        </div>
      ) : membersLoading ? (
        <p className='text-muted-foreground text-body'>{t('common.loading')}</p>
      ) : members.length === 0 ? (
        <p className='text-muted-foreground text-body'>{t('team.noMembers')}</p>
      ) : filteredMembers.length === 0 ? (
        <div className='text-muted-foreground bg-card rounded-lg border p-6 text-center text-body'>
          {t('team.noMatch', { search })}
        </div>
      ) : (
        /* bg-card: in light mode resolves to oklch(1 0 0) = pure white,
           in dark mode resolves to the dark --card token. The table
           container previously had no explicit bg, so it inherited the
           page background (oklch(0.994 0 0) — the OKLCH round-trip of
           #FDFDFD) and the header row's transparent-on-transparent made
           the rows feel washed out against the off-white page surface.
           Pinning bg-card makes the table sit visibly above the page
           without a heavy shadow. */
        <div className='bg-card overflow-x-auto rounded-lg border'>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('team.colMember')}</TableHead>
                <TableHead>{t('team.colRole')}</TableHead>
                {isOrgAdmin ? <TableHead className='w-10' /> : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredMembers.map((member) => {
                const isSelf = member.userId === currentUser?.id;
                return (
                  /* py-3 + px-2 on the cells (vs the Table component's
                     default p-2) bumps vertical row padding from 8px to
                     12px, giving ~56-60px rows against the 32px avatar
                     -- matches the more spacious look on the Supabase
                     reference page without overcrowding on smaller
                     viewports. */
                  <TableRow key={member.authorizationId ?? member.userId}>
                    <TableCell className='py-3'>
                      <div className='flex items-center gap-3'>
                        <Avatar className='size-8'>
                          <AvatarImage
                            src={member.avatarUrl ?? ''}
                            alt={member.displayName ?? ''}
                          />
                          <AvatarFallback>
                            {(member.displayName || member.loginName || '?')
                              .slice(0, 2)
                              .toUpperCase()}
                          </AvatarFallback>
                        </Avatar>
                        <div className='min-w-0'>
                          <p className='truncate text-body font-normal'>
                            {member.displayName || member.loginName || member.userId}
                            {isSelf ? (
                              <span className='text-muted-foreground ml-1.5 text-xs'>
                                {t('team.you')}
                              </span>
                            ) : null}
                          </p>
                          {member.loginName && member.loginName !== member.displayName ? (
                            <p className='text-muted-foreground truncate text-body'>
                              {member.loginName}
                            </p>
                          ) : null}
                        </div>
                      </div>
                    </TableCell>
                    <TableCell className='py-3'>
                      {isOrgAdmin && !isSelf && member.authorizationId ? (
                        <Select
                          value={member.role === 'org:admin' ? 'org:admin' : 'org:member'}
                          onValueChange={(value) =>
                            handleRoleChange(member, value as OrgMemberRole)
                          }
                          disabled={updatingRoleId === member.authorizationId}
                        >
                          <SelectTrigger size='sm' className='w-32 text-body'>
                            <SelectValue>
                              {(value: string | null) =>
                                value === 'org:admin' ? t('team.roleAdmin') : t('team.roleMember')
                              }
                            </SelectValue>
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value='org:member'>{t('team.roleMember')}</SelectItem>
                            <SelectItem value='org:admin'>{t('team.roleAdmin')}</SelectItem>
                          </SelectContent>
                        </Select>
                      ) : (
                        <Badge variant='outline'>
                          {member.role === 'org:admin' ? t('team.roleAdmin') : t('team.roleMember')}
                        </Badge>
                      )}
                    </TableCell>
                    {isOrgAdmin ? (
                      <TableCell className='py-3'>
                        {!isSelf && member.authorizationId ? (
                          <Button
                            variant='ghost'
                            size='icon'
                            className='size-8'
                            aria-label={t('team.removeMemberTitle')}
                            onClick={() => setConfirmRemove(member)}
                          >
                            <Icons.close className='size-4' />
                          </Button>
                        ) : null}
                      </TableCell>
                    ) : null}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}

      <InviteMemberDialog
        open={inviteOpen}
        onOpenChange={setInviteOpen}
        onInvited={() => {
          setInviteOpen(false);
          invalidateMembers();
        }}
        orgId={activeOrgId}
      />

      <ConfirmDeleteDialog
        open={confirmRemove !== null}
        onOpenChange={(open) => !open && setConfirmRemove(null)}
        title={t('team.removeMemberTitle')}
        description={(() => {
          const memberName =
            confirmRemove?.displayName || confirmRemove?.loginName || t('team.thisPerson');
          const desc = t('team.removeMemberDesc', {
            name: memberName,
            org: organization.name
          });
          const parts = desc.split(organization.name);
          return (
            <>
              {parts[0]}
              <strong>{organization.name}</strong>
              {parts[1]}
            </>
          );
        })()}
        confirmLabel={t('common.remove')}
        loadingLabel={t('common.removing')}
        loading={removing}
        onConfirm={() => void handleRemove()}
      />
    </div>
  );
}

function InviteMemberDialog({
  open,
  onOpenChange,
  onInvited,
  orgId
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onInvited: () => void;
  orgId: string | null;
}) {
  const { t } = useTranslation();
  const [email, setEmail] = React.useState('');
  const [role, setRole] = React.useState<OrgMemberRole>('org:member');
  const [submitting, setSubmitting] = React.useState(false);

  React.useEffect(() => {
    if (!open) {
      setEmail('');
      setRole('org:member');
    }
  }, [open]);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!orgId || !email.trim()) return;
    setSubmitting(true);
    try {
      await inviteOrgMember(orgId, email.trim(), role);
      toast.success(t('team.inviteSuccess', { email: email.trim() }));
      onInvited();
    } catch (error) {
      toast.error(userFacingError(error, t('team.inviteError')));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('team.inviteTitle')}</DialogTitle>
          <DialogDescription>{t('team.inviteDesc')}</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className='space-y-4'>
          <div className='space-y-1.5'>
            <Label htmlFor='invite-email'>{t('team.inviteEmail')}</Label>
            <Input
              id='invite-email'
              type='email'
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder={t('team.inviteEmailPlaceholder')}
              disabled={submitting}
              ref={focusOnMount}
            />
          </div>
          <div className='space-y-1.5'>
            <Label htmlFor='invite-role'>{t('team.inviteRole')}</Label>
            <Select
              value={role}
              onValueChange={(value) => setRole(value as OrgMemberRole)}
              disabled={submitting}
            >
              <SelectTrigger id='invite-role' className='w-full'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='org:member'>{t('team.roleMember')}</SelectItem>
                <SelectItem value='org:admin'>{t('team.roleAdmin')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <DialogFooter>
            <Button type='submit' disabled={submitting || !email.trim()}>
              {submitting ? t('team.inviting') : t('team.sendInvite')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
