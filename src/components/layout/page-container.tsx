import React from 'react';
import { useTranslation } from 'react-i18next';
import { Heading } from '../ui/heading';
import { AgentPanelTrigger } from '@/features/ai-agent/components/agent-panel';
import { cn } from '@/lib/utils';

function PageSkeleton() {
  return (
    <div className='flex flex-1 animate-pulse flex-col gap-4 p-4 md:px-6'>
      <div className='flex items-center justify-between'>
        <div>
          <div className='bg-muted mb-2 h-8 w-48 rounded' />
          <div className='bg-muted h-4 w-96 rounded' />
        </div>
      </div>
      <div className='bg-muted mt-6 h-40 w-full rounded-lg' />
      <div className='bg-muted h-40 w-full rounded-lg' />
    </div>
  );
}

export default function PageContainer({
  children,
  isLoading = false,
  access = true,
  accessFallback,
  pageTitle,
  pageDescription,
  pageHeaderIcon,
  pageHeaderAction,
  contained = false,
  className
}: {
  children: React.ReactNode;
  isLoading?: boolean;
  access?: boolean;
  accessFallback?: React.ReactNode;
  pageTitle?: string;
  pageDescription?: string;
  /** Rendered immediately to the left of the title (e.g. `ContentSidebarToggle`).
   * This is the one place every `PageContainer` page renders its header, at a
   * fixed position under the content card top — so a per-page collapse
   * toggle belongs here, not re-implemented inside each page's own body,
   * where its position would drift with in-page breadcrumbs/nav state. */
  pageHeaderIcon?: React.ReactNode;
  pageHeaderAction?: React.ReactNode;
  /** Wrap the header + content in a centered `max-w-[1200px]` column with
   *  generous responsive side padding and top breathing room (matching
   *  Supabase's page layout — `mx-auto`, `px-4 lg:px-6 xl:px-10`), instead
   *  of the content running edge-to-edge with a thin fixed gutter. Opt-in
   *  and off by default so this doesn't reflow every existing
   *  `PageContainer` consumer (Dashboards, Models, etc.) — turn it on
   *  per-page where the cramped edge-to-edge look is the actual complaint
   *  (Org Home's pages, so far). */
  contained?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  if (!access) {
    return (
      <div className='flex flex-1 items-center justify-center p-4 md:px-6'>
        {accessFallback ?? (
          <div className='text-muted-foreground text-center text-lg'>
            {t('common.noAccessPage')}
          </div>
        )}
      </div>
    );
  }

  const content = isLoading ? <PageSkeleton /> : children;

  const hasHeader = pageTitle || pageHeaderAction || pageHeaderIcon;

  return (
    <div
      className={cn(
        'relative flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-clip',
        !contained && 'px-4 pt-2 pb-4 md:px-6 md:pt-4',
        className
      )}
    >
      {/* `pageHeaderIcon` is expected to be a `ContentSidebarToggle` already
          carrying its own `absolute top-1.5 left-1.5 z-10` positioning (see
          the call sites in static-console-shell.tsx) — a small inset from
          the true corner so the button's natural rounded-md hover (Button's
          default ghost/icon style) reads as a compact pill, not an
          edge-to-edge filled box. For an `absolute` child, the offset
          resolves against the nearest positioned ancestor's PADDING edge,
          which (with zero border) is the same as this div's true outer
          edge regardless of its own padding — so this still lands at the
          same on-screen spot as Explorer's and the AI Agent page's toggle
          (which use the same left-1.5/top-1.5 inset) whenever the Tier2
          sidebar is the same width. Org Home pages don't pass this prop
          anymore (their nav moved into the Primary Rail, not a Tier2
          panel), so it's a no-op there. */}
      {pageHeaderIcon}
      <div
        className={cn(contained && 'mx-auto w-full max-w-[1200px] px-4 pt-8 pb-4 lg:px-6 xl:px-10')}
      >
        {hasHeader && (
          // `mb-8` (32px) title-to-content rhythm — matches Supabase's
          // PageLayout (`pb-8` on the header when there is no tab nav) and
          // the two custom shells that bypass this container
          // (OrganizationSettingsLayout, AccountSettingsLayout, both
          // `mb-8`), so every page header in the app sits on the same
          // spacing. Pages must NOT add their own top margin to the first
          // content row to "fix" this locally.
          <div
            className={cn('mb-8 flex items-start justify-between gap-4', pageHeaderIcon && 'pl-11')}
          >
            <div className='flex items-center gap-2'>
              <Heading title={pageTitle ?? ''} description={pageDescription ?? ''} />
            </div>
            <div className='flex shrink-0 items-center gap-2'>
              {/* Per-page Ask AI entry (MotherDuck-style): same drawer as the
                  rail row. Null on the agent page and without workspace
                  context (AgentPanelTrigger's own rule), so pages that
                  shouldn't offer it simply render nothing here. */}
              <AgentPanelTrigger variant='default' />
              {pageHeaderAction}
            </div>
          </div>
        )}
        {content}
      </div>
    </div>
  );
}
