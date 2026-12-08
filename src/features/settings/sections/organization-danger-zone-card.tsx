'use client';

import * as React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import { useRouter } from '@/spa/router';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { orgListQueryKey, useOrgList, type OrgSummary } from '@/lib/auth/use-org-list';
import { useIsActiveOrgAdmin } from '@/lib/auth/use-active-org-role';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { deleteOrg } from '@/features/organizations/org-admin-service';
import { userFacingError } from '@/lib/user-error';

/**
 * Organization Danger Zone — permanent, immediate deletion. Sibling to
 * account-deletion-card.tsx's "Danger zone" (same title/section
 * treatment), but deliberately simpler: no 30-day grace period, no
 * pending/scheduled state, no cancel step. Confirmed with Mike this is
 * the intended difference from account deletion -- and it matches how
 * Zitadel itself behaves for DeleteOrganization as of v2.37.0+ (fully
 * deleted, not archived), so there's no soft-delete state to even
 * represent here.
 *
 * `useIsActiveOrgAdmin()` gates whether this card renders at all --
 * deleting the org is org:admin-only (org:member cannot do it). Unlike
 * OrganizationDetailsCard (visible to everyone, edit-disabled for
 * non-admins), deletion is destructive enough that non-admins shouldn't
 * see the button rendered and disabled; they just don't see this section.
 * The gateway independently re-checks `org:admin` on every request
 * regardless (see handleDeleteOrg's `requireOrgAdmin` gate) -- this is a
 * display decision, not the actual security boundary.
 *
 * Confirmation asks the admin to type the organization's own NAME,
 * not a generic literal like account-deletion-card.tsx's "DELETE" --
 * an admin may manage more than one organization, so a name-specific
 * confirmation (GitHub/Vercel/Supabase's own convention for deleting a
 * named resource) protects against confirming the wrong one, which a
 * fixed "DELETE" string wouldn't.
 */
export function OrganizationDangerZoneCard() {
  const { t } = useTranslation();
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  const setActiveOrgId = useActiveOrgStore((state) => state.setActiveOrgId);
  const isOrgAdmin = useIsActiveOrgAdmin();
  const { organizations } = useOrgList();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [confirmOpen, setConfirmOpen] = React.useState(false);

  const organization = organizations.find((org) => org.id === activeOrgId);
  const isOnlyOrg = organizations.length <= 1;

  if (!isOrgAdmin || !organization) return null;

  async function handleDeleted() {
    setConfirmOpen(false);
    const remaining = organizations.filter((org) => org.id !== activeOrgId);
    queryClient.setQueryData<OrgSummary[]>(orgListQueryKey, remaining);
    if (remaining.length > 0) {
      setActiveOrgId(remaining[0].id, { explicit: true });
      router.push('/');
    } else {
      // No orgs left at all -- send to the new-org flow rather than a
      // home page that has nothing org-scoped left to show.
      setActiveOrgId(null);
      router.push('/organizations/new');
    }
  }

  return (
    <Card className='border-0 bg-transparent shadow-none'>
      <CardHeader className='px-0 pt-0'>
        <CardTitle className='text-destructive'>{t('orgDanger.title')}</CardTitle>
        <CardDescription className='mt-1'>{t('orgDanger.desc')}</CardDescription>
      </CardHeader>
      <CardContent className='px-0'>
        <div className='border-destructive/30 bg-destructive/5 flex items-center justify-between gap-4 rounded-lg border p-4'>
          <div>
            <p className='text-body font-normal'>{t('orgDanger.deleteTitle')}</p>
            <p className='text-muted-foreground mt-0.5 text-body leading-relaxed'>
              {isOnlyOrg ? t('orgDanger.deleteDescOnlyOrg') : t('orgDanger.deleteDesc')}
            </p>
          </div>
          <Button
            type='button'
            variant='destructive'
            size='sm'
            onClick={() => setConfirmOpen(true)}
            disabled={isOnlyOrg}
            className='shrink-0'
          >
            {t('orgDanger.deleteButton')}
          </Button>
        </div>
      </CardContent>

      <DeleteOrgDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        orgId={organization.id}
        orgName={organization.name}
        onDeleted={handleDeleted}
      />
    </Card>
  );
}

function DeleteOrgDialog({
  open,
  onOpenChange,
  orgId,
  orgName,
  onDeleted
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orgId: string;
  orgName: string;
  onDeleted: () => void;
}) {
  const { t } = useTranslation();
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function handleConfirm() {
    setSubmitting(true);
    setError(null);
    try {
      await deleteOrg(orgId);
      toast.success(t('orgDanger.deleted', { name: orgName }));
      onDeleted();
    } catch (submitError) {
      setError(userFacingError(submitError, t('orgDanger.deleteError')));
    } finally {
      setSubmitting(false);
    }
  }

  const labelParts = t('orgDanger.confirmLabel', { name: orgName }).split(orgName);

  return (
    <ConfirmDeleteDialog
      open={open}
      onOpenChange={submitting ? undefined : onOpenChange}
      onClosed={() => setError(null)}
      title={<span className='text-destructive'>{t('orgDanger.dialogTitle')}</span>}
      description={
        <>
          {t('orgDanger.dialogDescA')}
          <span className='font-semibold'>{t('orgDanger.dialogDescBold')}</span>
          {t('orgDanger.dialogDescB')}
          <span className='font-semibold'>{orgName}</span>
          {t('orgDanger.dialogDescC')}
        </>
      }
      confirmLabel={t('orgDanger.scheduleButton')}
      loadingLabel={t('orgDanger.deleting')}
      loading={submitting}
      error={error}
      requireText={orgName}
      requireLabel={
        <>
          {labelParts[0]}
          <span className='font-mono font-semibold'>{orgName}</span>
          {labelParts[1]}
        </>
      }
      onConfirm={() => void handleConfirm()}
    />
  );
}
