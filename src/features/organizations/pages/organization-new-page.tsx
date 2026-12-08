'use client';

import * as React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { Icons } from '@/components/icons';
import PageContainer from '@/components/layout/page-container';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useRouter } from '@/spa/router';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { orgListQueryKey, type OrgSummary } from '@/lib/auth/use-org-list';
import { focusOnMount } from '@/lib/utils';
import { createOrg } from '@/features/organizations/org-admin-service';
import { userFacingError } from '@/lib/user-error';

/**
 * "New organization" — Batch 6 (Phase 2 Part B frontend), backed by
 * chainlake-gateway's POST /api/orgs (Batch 5's src/api/org-admin.ts).
 *
 * Who can submit this is enforced server-side (canCreateOrg() in that
 * file) -- platform_admin, or anyone already org:admin of at least
 * one org. An earlier draft of this page fetched the caller's
 * capabilities and used the result to conditionally render a helper
 * line under the name field. That helper line showed after the
 * capabilities network call resolved, which Mike caught on a fresh
 * page load: the text appeared "a few seconds after refresh" instead
 * of with the rest of the form. The text itself ("you can change
 * this later") is general-purpose -- the platform-admin-vs-not
 * distinction never affected the wording, only whether the line
 * showed -- so we just render it unconditionally and drop the
 * capabilities query + `Icons.buildingCommunity` glyph entirely.
 * Server-side 403 is still the source of truth for authorization.
 *
 * Why this DOESN'T poll GET /api/orgs/mine to confirm the org exists
 * before navigating (an earlier version of this file did, and was wrong
 * -- found via real testing: it made creation take 15s+ and still
 * sometimes showed a "still finishing" message afterward): by the time
 * POST /api/orgs returns 200, chainlake-gateway's handleCreateOrg has
 * ALREADY synchronously completed AddOrganization + CreateProjectGrant +
 * CreateAuthorization (granting the caller org:admin) against Zitadel --
 * see that function's own return statement. The new org and this user's
 * org:admin grant are real, confirmed facts at that point, not something
 * that still needs verifying. GET /api/orgs/mine reads from a SEPARATE,
 * asynchronously-materialized Zitadel projection that can legitimately
 * lag behind the write by tens of seconds on this instance -- polling
 * that lagging read path to "confirm" a write we already know succeeded
 * was solving the wrong problem, and only added latency without adding
 * correctness. Instead: merge the known-correct OrgSummary directly into
 * the query cache (queryClient.setQueryData) and navigate immediately,
 * the same way Supabase's org creation feels instant. The cache entry is
 * self-consistent with reality from the moment it's written; the next
 * time orgListQueryKey naturally refetches (staleTime expiry, or a full
 * reload) it'll reconcile with Zitadel's projection once that's caught
 * up, silently, with no user-facing wait or message needed for that.
 */
export default function NewOrganizationPage() {
  const { t } = useTranslation();
  const router = useRouter();
  const queryClient = useQueryClient();
  const setActiveOrgId = useActiveOrgStore((state) => state.setActiveOrgId);
  const [name, setName] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      toast.error(t('org.new.nameMissing'));
      return;
    }
    setSubmitting(true);
    try {
      const result = await createOrg(trimmed);
      // The creator always gets org:admin on a brand-new org --
      // handleCreateOrg's CreateAuthorization call (already awaited,
      // already succeeded by the time we're here) does this
      // unconditionally, so this isn't a guess.
      // Timestamps are "now" — the row was just written with NOW() for
      // both columns (see chainlake-gateway's createOrgAndGrantAdmin).
      const now = new Date().toISOString();
      const newOrg: OrgSummary = {
        id: result.organizationId,
        name: result.name,
        role: 'org:admin',
        createdAt: now,
        updatedAt: now
      };
      queryClient.setQueryData<OrgSummary[]>(orgListQueryKey, (existing) => {
        const withoutDuplicate = (existing ?? []).filter((org) => org.id !== newOrg.id);
        return [...withoutDuplicate, newOrg];
      });
      setActiveOrgId(newOrg.id, { explicit: true });
      toast.success(t('org.new.created', { name: newOrg.name }));
      router.push('/');
    } catch (error) {
      toast.error(userFacingError(error, t('org.new.createError')));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <PageContainer pageTitle='' pageDescription=''>
      {/* 40px top margin to give the card breathing room from the header's
         bottom border (matches Supabase's WizardLayout `my-10`, which
         compiles to the same `calc(var(--spacing) * 10)` since Tailwind v4
         exposes `--spacing` as the spacing-unit token; `mt-10` is the
         token-based equivalent here). */}
      <div className='mx-auto mt-10 w-full max-w-[32rem]'>
        {/* Form-style Card surface -- mirrors Supabase's NewOrgForm Panel
           layout: header carries border-b, content sections separated by
           border-b, footer pinned to exactly 48px with no double-border
           against the container. Implemented as page-level classNames
           rather than a global Card variant because 13 other call sites
           (password-card, profile-card, etc.) intentionally use
           `<Card className='border-0 bg-transparent shadow-none'>` to
           opt out of Card's visual surface, and a global `border-b` on
           CardHeader would break them. `pb-0` on the container cancels
           the global `py-6` bottom padding so the footer sits flush
           against the container's own 1px bottom border (otherwise
           footer-region visual height would be 48px footer + 24px
           container padding-bottom = 72px, not the 48px Mike asked
           for). */}
        <Card className='rounded-md pb-0 shadow-xs'>
          {/* `border-b` here is picked up by the existing
             `[.border-b]:pb-6` rule in CardHeader, so the
             header-vs-content gap stays correct. */}
          <CardHeader className='border-b'>
            <CardTitle>{t('org.new.title')}</CardTitle>
            <CardDescription>{t('org.new.desc')}</CardDescription>
          </CardHeader>
          <form onSubmit={handleSubmit}>
            {/* CardContent doesn't have a `[.border-b]:pb-6` rule like
               the other two Card subcomponents, so the pb-6 has to be
               written explicitly when we add a border-b here. */}
            <CardContent className='space-y-4 border-b pb-6'>
              <div className='space-y-1.5'>
                <Label htmlFor='new-org-name'>{t('org.new.nameLabel')}</Label>
                <Input
                  id='new-org-name'
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={t('org.new.namePlaceholder')}
                  disabled={submitting}
                  ref={focusOnMount}
                />
              </div>
              <p className='text-muted-foreground text-body leading-relaxed'>{t('org.new.hint')}</p>
            </CardContent>
            {/* CardFooter: NO `border-t` (would sit only `py-6` / 24px
               above the container's own bottom border and read as a
               doubled line, while the header's border-b has the full
               `gap-6 + content` distance to the container's top
               border and reads cleanly). NO `[.border-t]:pt-6` either
               since the selector doesn't match without `border-t`.
               `h-12` (48px exact, not min-h) so the footer height is
               deterministic regardless of the buttons' h-7 inside.
               `flex items-center` (the CardFooter default) vertically
               centers the buttons inside the 48px track. */}
            <CardFooter className='h-12 justify-between'>
              <Button
                type='button'
                variant='outline'
                onClick={() => router.push('/organizations')}
                disabled={submitting}
              >
                {t('common.cancel')}
              </Button>
              <Button type='submit' disabled={submitting || !name.trim()}>
                {submitting ? <Icons.spinner className='mr-1.5 size-3.5 animate-spin' /> : null}
                {submitting ? t('org.new.creating') : t('org.new.create')}
              </Button>
            </CardFooter>
          </form>
        </Card>
      </div>
    </PageContainer>
  );
}
