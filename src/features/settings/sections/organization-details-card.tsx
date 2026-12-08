'use client';

import * as React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { orgListQueryKey, useOrgList } from '@/lib/auth/use-org-list';
import { useIsActiveOrgAdmin } from '@/lib/auth/use-active-org-role';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput
} from '@/components/ui/input-group';
import { renameOrg } from '@/features/organizations/org-admin-service';
import { userFacingError } from '@/lib/user-error';

/**
 * Organization details — Batch 6 (Phase 2 Part B frontend). Name is now
 * editable for org:admin (via chainlake-gateway's PATCH /api/orgs/:id,
 * Batch 5's src/api/org-admin.ts), same "server has the final say" model
 * as the new-org page: `useIsActiveOrgAdmin()` hides the edit affordance
 * for non-admins, but the gateway independently re-checks admin status on
 * every request regardless of what this component decided to show.
 */
export function OrganizationDetailsCard() {
  const { t } = useTranslation();
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  const { isLoaded, organizations } = useOrgList();
  const isOrgAdmin = useIsActiveOrgAdmin();
  const queryClient = useQueryClient();
  const [copiedOrgId, setCopiedOrgId] = React.useState(false);
  const copyTimerRef = React.useRef<number | null>(null);

  const organization = organizations.find((org) => org.id === activeOrgId);

  const [name, setName] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const hydratedRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    if (!organization) return;
    if (hydratedRef.current === organization.id) return;
    setName(organization.name);
    hydratedRef.current = organization.id;
  }, [organization]);

  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const copyToClipboard = async (value: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedOrgId(true);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedOrgId(false), 2000);
    } catch {
      // Clipboard access can fail (permissions / non-secure context).
    }
  };

  async function handleRename(event: React.FormEvent) {
    event.preventDefault();
    if (!organization) return;
    const trimmed = name.trim();
    if (!trimmed || trimmed === organization.name) return;
    setSaving(true);
    try {
      await renameOrg(organization.id, trimmed);
      toast.success(t('orgDetails.renamedSuccess'));
      await queryClient.invalidateQueries({ queryKey: orgListQueryKey });
    } catch (error) {
      toast.error(userFacingError(error, t('orgDetails.renameError')));
      setName(organization.name);
    } finally {
      setSaving(false);
    }
  }

  if (!isLoaded) {
    return <div className='text-muted-foreground text-body'>{t('orgDetails.loading')}</div>;
  }

  if (!organization) {
    return <div className='text-muted-foreground text-body'>{t('orgDetails.notSelected')}</div>;
  }

  return (
    <div className='space-y-8 pt-8'>
      <h2 className='text-base font-semibold'>{t('orgDetails.title')}</h2>
      <div className='overflow-hidden rounded-lg border bg-card'>
        <SettingsField label={t('orgDetails.orgName')}>
          {isOrgAdmin ? (
            <form onSubmit={handleRename} className='flex w-full items-center gap-2'>
              <InputGroup className='w-full'>
                <InputGroupInput
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  disabled={saving}
                  aria-label={t('orgDetails.orgName')}
                />
              </InputGroup>
              <Button
                type='submit'
                size='sm'
                variant='outline'
                disabled={saving || !name.trim() || name.trim() === organization.name}
              >
                {saving ? t('common.saving') : t('common.save')}
              </Button>
            </form>
          ) : (
            <div className='text-muted-foreground w-full truncate text-body'>
              {organization.name}
            </div>
          )}
        </SettingsField>
        <SettingsField label={t('orgDetails.orgId')}>
          <InputGroup className='w-full'>
            <InputGroupInput
              value={organization.id}
              readOnly
              tabIndex={-1}
              aria-label={t('orgDetails.orgId')}
              // Fully inert display value: the Copy button beside it is the
              // only interaction. preventDefault on mousedown stops focus
              // and text selection (user-select alone doesn't cover input
              // value dragging); tabIndex -1 keeps it out of tab order.
              onMouseDown={(e) => e.preventDefault()}
              className='bg-muted/40 text-muted-foreground cursor-not-allowed font-mono text-xs select-none'
            />
            <InputGroupAddon align='inline-end'>
              <InputGroupButton
                variant='outline'
                size='xs'
                onClick={() => copyToClipboard(organization.id)}
                disabled={!organization.id}
                aria-label={t('orgDetails.copyIdAria')}
                className='rounded-md text-xs'
              >
                {copiedOrgId ? (
                  <Icons.check className='size-3.5' />
                ) : (
                  <Icons.copy className='size-3.5' />
                )}
                {copiedOrgId ? t('common.copied') : t('common.copy')}
              </InputGroupButton>
            </InputGroupAddon>
          </InputGroup>
        </SettingsField>
        {!isOrgAdmin ? (
          <div className='border-border/60 border-t px-4 py-3'>
            <p className='text-muted-foreground text-body leading-relaxed'>
              {t('orgDetails.notAdminNote')}
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function SettingsField({
  label,
  description,
  children
}: {
  label: React.ReactNode;
  description?: React.ReactNode;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className='flex flex-wrap items-start gap-4 border-b border-border/60 px-4 py-3 last:border-b-0 sm:flex-nowrap sm:gap-6'>
      <div className='flex min-w-0 flex-1 flex-col'>
        <label className='text-body font-normal leading-tight'>{label}</label>
        {description ? (
          <p className='text-muted-foreground mt-0.5 text-body leading-tight'>{description}</p>
        ) : null}
      </div>
      <div className='flex w-[23rem] shrink-0 justify-end'>{children}</div>
    </div>
  );
}
