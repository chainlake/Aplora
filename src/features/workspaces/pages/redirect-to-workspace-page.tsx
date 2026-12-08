'use client';

import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { hadStoredActiveOrgAtBoot, useActiveOrgStore } from '@/lib/auth/use-active-org';
import { useOrgList } from '@/lib/auth/use-org-list';
import { useBootstrap } from '@/lib/bootstrap';
import { useRouter } from '@/spa/router';
import { Icons } from '@/components/icons';

/**
 * Root `/` redirect (workspace flattening: replaces RedirectToProjectPage).
 *
 * Waits for useOrgList() to resolve (which triggers personal-workspace
 * auto-provisioning server-side for brand-new users), picks a target
 * workspace the same way the workspace guard does (currently active org
 * if still valid, else the server's landing verdict
 * `bootstrap.resolvedOrgId`, else the first org), syncs the store, and
 * lands straight on the AI Agent page -- no "create your first project"
 * step exists anymore. Only falls back to `/organizations` when there is
 * genuinely no workspace at all (auto-provisioning itself failed).
 *
 * Error model: a failed org-list fetch must NEVER read as "zero
 * workspaces" -- without the explicit error branch the page would
 * misdirect to /organizations instead of surfacing the failure.
 */
export default function RedirectToWorkspacePage() {
  const { t } = useTranslation();
  const router = useRouter();
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  const setActiveOrgId = useActiveOrgStore((state) => state.setActiveOrgId);
  const bootstrap = useBootstrap();
  const { isLoaded: orgsLoaded, organizations } = useOrgList();
  const actioned = useRef(false);

  // Whether this browser profile ever picked an org -- captured at boot
  // before any auto-sync could write. False on a fresh device, and ONLY
  // then does the server's landing verdict outrank the local guess. A
  // returning device keeps its stored choice untouched.
  const hadStoredOrg = hadStoredActiveOrgAtBoot;
  const explicitPick = useActiveOrgStore((state) => state.explicitPick);
  const serverOrgId =
    bootstrap.data?.resolvedOrgId &&
    organizations.some((org) => org.id === bootstrap.data.resolvedOrgId)
      ? bootstrap.data.resolvedOrgId
      : undefined;
  const resolvedOrgId =
    activeOrgId &&
    organizations.some((org) => org.id === activeOrgId) &&
    (hadStoredOrg || explicitPick)
      ? activeOrgId
      : (serverOrgId ?? organizations[0]?.id);

  useEffect(() => {
    if (!resolvedOrgId || resolvedOrgId === activeOrgId) return;
    setActiveOrgId(resolvedOrgId);
  }, [resolvedOrgId, activeOrgId, setActiveOrgId]);

  useEffect(() => {
    if (actioned.current) return;
    if (bootstrap.isPending) return;
    if (!orgsLoaded) return;

    if (!resolvedOrgId) {
      // Genuinely no workspace at all -- nowhere useful to land except
      // the workspaces picker/creation flow.
      actioned.current = true;
      router.replace('/organizations');
      return;
    }

    if (resolvedOrgId !== activeOrgId) return;

    actioned.current = true;
    router.replace(`/w/${resolvedOrgId}/agent`);
  }, [bootstrap.isPending, orgsLoaded, resolvedOrgId, activeOrgId, router]);

  if (bootstrap.isError && orgsLoaded && !resolvedOrgId) {
    return (
      <div className='flex min-h-dvh flex-col items-center justify-center gap-3 p-6 text-center'>
        <p className='text-sm font-medium'>{t('org.list.loadError')}</p>
        <p className='text-muted-foreground max-w-sm text-xs'>{t('org.list.loadErrorHint')}</p>
        <button
          type='button'
          onClick={() => window.location.reload()}
          className='rounded-md bg-foreground px-4 py-2 text-sm font-medium text-background hover:bg-foreground/90'
        >
          {t('common.retry')}
        </button>
      </div>
    );
  }

  return (
    <div className='flex min-h-dvh items-center justify-center'>
      <Icons.spinner className='size-5 animate-spin text-muted-foreground' />
    </div>
  );
}
