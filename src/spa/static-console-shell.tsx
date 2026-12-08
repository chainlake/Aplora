import { useQuery } from '@tanstack/react-query';
import { Suspense, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Navigate, Route, Routes } from 'react-router-dom';
import { cn } from '@/lib/utils';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { useIsActiveOrgAdmin } from '@/lib/auth/use-active-org-role';
import { useOrgList } from '@/lib/auth/use-org-list';
import { WorkspaceProvider } from '@/features/workspaces/context/workspace-provider';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';

import AppSidebar from '@/components/layout/app-sidebar';
import PageContainer from '@/components/layout/page-container';
import { PrimaryRail } from '@/components/layout/primary-rail';
import { QuotaExceededDialog } from '@/components/quota-exceeded-dialog';
import {
  ContentSidebarToggle,
  useTreeSidebarShortcut
} from '@/components/layout/content-sidebar-toggle';
import {
  PRIMARY_RAIL_COLLAPSED_WIDTH,
  PRIMARY_RAIL_EXPANDED_WIDTH,
  usePrimaryNavStore
} from '@/lib/primary-nav-store';
import { Skeleton } from '@/components/ui/skeleton';
import { SidebarProvider } from '@/components/ui/sidebar';
import { MobileBottomNav } from '@/components/layout/mobile-bottom-nav';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { KBarLazyHost } from '@/components/kbar/kbar-lazy-host';
import { capabilitiesQueryOptions, type Capabilities } from '@/lib/capabilities';
import { useNotificationStream } from '@/features/notifications/utils/notification-stream';
import { useBootstrap } from '@/lib/bootstrap';
import { ErrorBoundary } from '@/components/error-boundary';
import { lazyRoute } from '@/spa/lazy-route';
import { AgentPanelInset, AgentPanelProvider, useAgentPanel } from '@/features/ai-agent/components/agent-panel';
import { usePushPanelStore } from '@/lib/push-panel-store';
import {
  METADATA_SIDEBAR_WIDTH,
  useMetadataSidebarStore
} from '@/lib/metadata-sidebar-store';
import { DashboardDragProvider } from '@/features/dashboards/components/dashboard-drag-provider';
import { SettingsLayout } from '@/features/settings/components/settings-layout';

const OrganizationsListPage = lazyRoute(
  () => import('@/features/organizations/pages/organizations-list-page')
);
const NewOrganizationPage = lazyRoute(
  () => import('@/features/organizations/pages/organization-new-page')
);
const RedirectToWorkspacePage = lazyRoute(
  () => import('@/features/workspaces/pages/redirect-to-workspace-page')
);

const AiAgentPage = lazyRoute(() => import('@/features/ai-agent/components/ai-agent-page'));
const AgentSessionsPage = lazyRoute(
  () => import('@/features/ai-agent/components/agent-sessions-page')
);
const CatalogPage = lazyRoute(() =>
  import('@/features/catalog/components/catalog-page').then((module) => ({
    default: module.CatalogPage
  }))
);
const DataSourcesPage = lazyRoute(() =>
  import('@/features/data-sources/components/data-sources-page').then((module) => ({
    default: module.DataSourcesPage
  }))
);
const DashboardListing = lazyRoute(() =>
  import('@/features/dashboards/components/dashboard-listing').then((module) => ({
    default: module.DashboardListing
  }))
);
const DashboardDetail = lazyRoute(() =>
  import('@/features/dashboards/components/dashboard-detail').then((module) => ({
    default: module.DashboardDetail
  }))
);
const KnowledgePage = lazyRoute(() =>
  import('@/features/knowledge/components/knowledge-page').then((module) => ({
    default: module.KnowledgePage
  }))
);
const KnowledgeFilePage = lazyRoute(() =>
  import('@/features/knowledge/components/knowledge-file-page').then((module) => ({
    default: module.KnowledgeFilePage
  }))
);
const ModelListing = lazyRoute(() =>
  import('@/features/models/components/model-listing').then((module) => ({
    default: module.ModelListing
  }))
);
const DataPrepListing = lazyRoute(() =>
  import('@/features/data-prep/components/data-prep-listing').then((module) => ({
    default: module.DataPrepListing
  }))
);
const DataPrepNewHandler = lazyRoute(() =>
  import('@/features/data-prep/components/data-prep-new-handler').then((module) => ({
    default: module.DataPrepNewHandler
  }))
);
const NotebookPage = lazyRoute(() =>
  import('@/features/notebooks/components/notebook-page').then((module) => ({
    default: module.NotebookPage
  }))
);
const NotebooksListing = lazyRoute(() =>
  import('@/features/notebooks/components/notebooks-listing').then((module) => ({
    default: module.NotebooksListing
  }))
);
const ModelDetail = lazyRoute(() =>
  import('@/features/models/components/model-detail').then((module) => ({
    default: module.ModelDetail
  }))
);
const ModelCanvas = lazyRoute(() =>
  import('@/features/models/components/model-canvas').then((module) => ({
    default: module.ModelCanvas
  }))
);
const ModelNewForm = lazyRoute(() =>
  import('@/features/models/components/model-new-form').then((module) => ({
    default: module.ModelNewForm
  }))
);
const ChartDetail = lazyRoute(() =>
  import('@/features/dashboards/components/chart-detail').then((module) => ({
    default: module.ChartDetail
  }))
);
const LogsPage = lazyRoute(() => import('@/features/logs/pages/logs-page'));
const NotificationsPage = lazyRoute(
  () => import('@/features/notifications/components/notifications-page')
);
const AccountPreferencesPage = lazyRoute(() =>
  import('@/features/settings/sections/profile-card').then((module) => ({
    default: module.ProfileCard
  }))
);
const AccountSecurityPage = lazyRoute(
  () => import('@/features/settings/pages/account-security-page')
);
const AccountAuditPage = lazyRoute(() => import('@/features/settings/pages/account-audit-page'));
const BillingPage = lazyRoute(() =>
  import('@/features/billing/components/billing-page').then((module) => ({
    default: module.BillingPage
  }))
);
const ConnectedAccountsCallbackPage = lazyRoute(
  () => import('@/features/settings/pages/account-connected-accounts-callback-page')
);
const OrganizationDetailsCard = lazyRoute(() =>
  import('@/features/settings/sections/organization-details-card').then((module) => ({
    default: module.OrganizationDetailsCard
  }))
);
const TeamMembersTable = lazyRoute(() =>
  import('@/features/settings/sections/team-members-table').then((module) => ({
    default: module.TeamMembersTable
  }))
);
const OrganizationAuditLogCard = lazyRoute(() =>
  import('@/features/settings/sections/organization-audit-log-card').then((module) => ({
    default: module.OrganizationAuditLogCard
  }))
);
const OrganizationDangerZoneCard = lazyRoute(() =>
  import('@/features/settings/sections/organization-danger-zone-card').then((module) => ({
    default: module.OrganizationDangerZoneCard
  }))
);
const OrganizationSecurityCard = lazyRoute(() =>
  import('@/features/organizations/components/organization-security-card').then((module) => ({
    default: module.OrganizationSecurityCard
  }))
);
const OrganizationSsoPlaceholder = lazyRoute(() =>
  import('@/features/organizations/components/organization-sso-placeholder').then((module) => ({
    default: module.OrganizationSsoPlaceholder
  }))
);
const OrganizationAuditLogDrainsPlaceholder = lazyRoute(() =>
  import('@/features/organizations/components/organization-audit-log-drains-placeholder').then(
    (module) => ({ default: module.OrganizationAuditLogDrainsPlaceholder })
  )
);
const OrganizationDocumentsPlaceholder = lazyRoute(() =>
  import('@/features/organizations/components/organization-documents-placeholder').then(
    (module) => ({ default: module.OrganizationDocumentsPlaceholder })
  )
);
const AiConnectionsPage = lazyRoute(() =>
  import('@/features/settings/sections/ai/ai-connections-page').then((module) => ({
    default: module.AiConnectionsPage
  }))
);
export default function StaticConsoleShell(): React.ReactElement {
  useTreeSidebarShortcut();
  const { t } = useTranslation();
  const railState = usePrimaryNavStore((s) => s.state);
  // Phone (<768px): Primary Rail is replaced by MobileBottomNav, so the
  // `--primary-rail-width` offset (used by Tier2's overlay) collapses to 0.
  // The Primary Rail renders on every page (MotherDuck/Claude-style:
  // one nav everywhere, including settings and organizations areas).
  // Phone (<768px) replaces it with MobileBottomNav, so the
  // `--primary-rail-width` offset (used by Tier2's overlay) collapses to 0.
  // Tablet (768-1023px) forces the icon-only 48px rail even when the
  // persisted state is expanded (same rule as primary-rail.tsx) — the var
  // must match the RENDERED width or overlay drawers float detached.
  const { isPhone, isTablet } = useBreakpoint();
  const railWidthPx = isPhone
    ? 0
    : railState === 'expanded' && !isTablet
      ? PRIMARY_RAIL_EXPANDED_WIDTH
      : PRIMARY_RAIL_COLLAPSED_WIDTH;
  // Databricks-style content card: the Tier2 + main row below renders as
  // one uniform bg-card panel (rounded-lg, inner dividers only). All four
  // gutters are 4px — there is no app header anymore, so the top no longer
  // sits flush under chrome. The rail supplies its own 12px right gutter,
  // so the stage carries no left padding while the rail is present;
  // without a rail (phone) the stage owns the left gutter instead.
  const noRail = isPhone;
  // Notification SSE stream — one mount for the whole app. This used to
  // live in the header's NotificationCenter (which rendered on every page);
  // the header is gone, so the shell owns it directly.
  useNotificationStream();
  return (
    <KBarLazyHost>
      <SidebarProvider defaultOpen>
        <AgentPanelProvider>
          <div
            className='flex h-screen w-full flex-col overflow-hidden'
            style={{ '--primary-rail-width': `${railWidthPx}px` } as React.CSSProperties}
          >
            <a
              href='#main-content'
              className='bg-background text-foreground focus-visible:ring-ring sr-only z-50 rounded-md px-3 py-2 text-sm shadow-md focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus-visible:ring-2 focus-visible:outline-none'
            >
              {t('common.skipToContent')}
            </a>
            {/* Global upgrade prompt for usage-billing hard enforcement
                (opened by gatewayFetch 402s, mounted once for the app). */}
            <QuotaExceededDialog />
            <div className='flex min-h-0 min-w-0 flex-1'>
              {/* Primary Rail: borderless, blends into the page (bg-sidebar
                  on both). Rows run full-bleed inside the rail's own 12px
                  gutters — see primary-rail.tsx. */}
              {!isPhone && <PrimaryRail />}
              <div
                className={cn(
                  'flex min-w-0 flex-1 flex-col pt-2 pr-2 pb-2',
                  noRail ? 'pl-2 md:pl-3' : 'pl-0'
                )}
              >
                {/*
                  Batch 1/2 (folders): the dashboard tree drag-and-drop
                  context has to wrap the AppSidebar AND the main content
                  area, so a drag from the listing page can land in a
                  sidebar folder and vice versa. The provider no-ops when
                  there is no active project (`/projects` etc.) so the
                  remainder of the app does not pay the cost.
                */}
                <DashboardDragProvider>
                  {/* The one content card: Tier2 + main share a single
                      floating panel (rounded-lg = DESIGN §2.3, raised
                      shadow instead of a border — opencode parity, D16:
                      separation is shadow-vs-stage, not border-vs-page).
                      overflow-hidden clips the card's rounded corners;
                      the Tier2 overlay drawer is `fixed` so it still
                      floats above. */}
                  <PushedContentCard>
                    <RoutesInner />
                  </PushedContentCard>
                </DashboardDragProvider>
              </div>
            </div>
            {/* Phone bottom tabs — the rail's replacement below 768px,
              rendered on every page (settings / organizations included). */}
            {isPhone && <MobileBottomNav />}
          </div>
        </AgentPanelProvider>
      </SidebarProvider>
    </KBarLazyHost>
  );
}

function PushedContentCard({ children }: { children: React.ReactNode }): React.ReactElement {
  const { isOpen, isOverlay, width, mode } = useAgentPanel();
  const activePushPanel = usePushPanelStore((s) => s.activePushPanel);
  const metadataOpen = useMetadataSidebarStore((s) => s.isOpen);

  const effectiveOpen = isOpen || activePushPanel !== null || metadataOpen;

  useEffect(() => {
    if (isOverlay) return;
    const timer = window.setTimeout(() => window.dispatchEvent(new Event('resize')), 320);
    return () => window.clearTimeout(timer);
  }, [effectiveOpen, isOverlay, width, metadataOpen]);

  // Card-level push (NOT on the inner content): the margin lives on the
  // card itself so the agent panel floats BESIDE it with an 8px page-bg
  // seam — two independent opencode-style floating cards. +8 covers the
  // viewport edge AND the inter-card gap in one (the card carries no right
  // gutter of its own; the stage's own 8px right padding sits behind the
  // panel). Only the docked side panel pushes; float/full are overlays,
  // and narrow viewports never push. Same 300ms margin transition as the
  // panel's width so the two move as one.
  const marginRight =
    effectiveOpen && !isOverlay
      ? (isOpen && mode === 'side' ? width + 8 : 0) +
        (metadataOpen ? METADATA_SIDEBAR_WIDTH : 0)
      : 0;

  return (
    <div
      className='bg-card flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-lg shadow-md transition-[margin-right] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]'
      style={marginRight ? { marginRight: `${marginRight}px` } : undefined}
    >
      <AppSidebar />
      <AgentPanelInset className='min-w-0 min-h-0'>{children}</AgentPanelInset>
    </div>
  );
}

function RoutesInner(): React.ReactElement {
  const capabilitiesQuery = useQuery(capabilitiesQueryOptions());
  // Org-level landing bootstrap (F2): one round trip for orgs +
  // capabilities + agent slices, seeded into the canonical query entries
  // so every hook below reads cache.
  useBootstrap();
  return (
    <Routes>
      <Route
        path='/'
        element={
          <Suspense fallback={<WorkspaceRouteSkeleton />}>
            <RedirectToWorkspacePage />
          </Suspense>
        }
      />

      {/* Workspace-scoped pages (workspace flattening): a single `/w/:orgId`
          subtree replaces both `/p/:projectId/*` and
          `/organizations/:orgId/*`. `:orgId` in the URL (a workspace id) is
          the source of truth for which workspace these pages are about; see
          WorkspaceProvider's own header comment for the validation +
          store-sync + MFA wall it applies before rendering any of these. */}
      <Route
        path='/w/:orgId'
        element={
          <ErrorBoundary>
            <WorkspaceProvider />
          </ErrorBoundary>
        }
      >
        <Route index element={<Navigate replace to='agent' />} />
        {/* Overview was removed (Platform overview page retired); old
            bookmarks land on the AI Agent landing page. */}
        <Route path='overview' element={<Navigate replace to='agent' />} />
        <Route
          path='agent'
          element={<FeatureRoute fallback={<AgentRouteSkeleton />} component={<AiAgentPage />} />}
        />
        {/* Full-page chat history (opencode sessions-view parity). */}
        <Route
          path='chats'
          element={
            <FeatureRoute fallback={<WorkspaceRouteSkeleton />} component={<AgentSessionsPage />} />
          }
        />
        {/* The legacy SQL Editor is retired — the Notebook workspace is the
            unified SQL development environment. Old links land in Data Prep
            (the pipeline management center, which is the notebook entry
            point). */}
        <Route path='sql-editor' element={<Navigate replace to='data-prep' />} />
        {/* Legacy /explorer alias — same treatment. */}
        <Route path='explorer' element={<Navigate replace to='catalog' />} />
        <Route path='catalog' element={<CatalogRoute />} />
        <Route path='data-sources' element={<DataSourcesListRoute />} />
        <Route path='dashboards' element={<DashboardListRoute />} />
        <Route path='dashboards/:dashboardId' element={<DashboardDetailRoute />} />
        <Route path='knowledge' element={<KnowledgeRoute />} />
        <Route path='knowledge/:fileId' element={<KnowledgeFileRoute />} />
        <Route path='data-prep' element={<DataPrepListRoute />} />
        <Route path='data-prep/new' element={<DataPrepNewRoute />} />
        {/* Notebooks: standalone exploration workspace (list + cell
            detail). Data Prep lists the same documents as pipelines. */}
        <Route path='notebooks' element={<NotebooksListRoute />} />
        {/* Old dataset detail URLs: datasets now live in the Catalog. */}
        <Route path='data-prep/:datasetId' element={<Navigate replace to='../catalog' />} />
        <Route path='notebooks/:notebookId' element={<NotebookRoute />} />
        <Route path='models' element={<ModelsListRoute />} />
        <Route path='models/new' element={<ModelNewRoute />} />
        <Route path='models/canvas' element={<ModelCanvasRoute />} />
        <Route path='models/:modelId' element={<ModelDetailRoute />} />
        {/* Batch 3 (Chart <-> Metric): standalone view of a single chart asset,
            reusing the shared GwChartCard renderer with metric source + refresh. */}
        <Route
          path='charts/:chartId'
          element={
            <FeatureRoute fallback={<WorkspaceRouteSkeleton />} component={<ChartDetail />} />
          }
        />
        {/* Usage was merged into Billing (single meters home); old
            bookmarks land on the billing page. */}
        <Route path='usage/*' element={<Navigate replace to='../billing' />} />

        {/* Settings — one shell (SettingsLayout) for the Organization
            section here and the My Account section under /account. */}
        <Route element={<SettingsLayout />}>
          <Route path='general' element={<OrgGeneralRoute />} />
          <Route path='team' element={<TeamRoute />} />
          <Route path='logs' element={<LogsRoute />} />
          <Route path='billing' element={<BillingRoute />} />
          <Route path='security' element={<OrgSecurityRoute />} />
          <Route path='sso' element={<FeatureRoute component={<OrganizationSsoPlaceholder />} />} />
          <Route
            path='ai-settings'
            element={<ConnectionsRoute capabilities={capabilitiesQuery.data} />}
          />
          <Route path='audit' element={<FeatureRoute component={<OrganizationAuditLogCard />} />} />
          <Route
            path='audit-log-drains'
            element={<FeatureRoute component={<OrganizationAuditLogDrainsPlaceholder />} />}
          />
          <Route
            path='documents'
            element={<FeatureRoute component={<OrganizationDocumentsPlaceholder />} />}
          />
        </Route>
        {/* 'settings' was the old project-settings path; redirect to 'general'. */}
        <Route path='settings/*' element={<Navigate replace to='general' />} />
      </Route>
      {/* All Organizations — reached from the Header org switcher. No
          Primary Rail / Tier2 (see the `inOrganizationsArea` check further
          down), since this sits above any single org's context. */}
      <Route
        path='/organizations'
        element={
          <Suspense fallback={<WorkspaceRouteSkeleton />}>
            <OrganizationsListPage />
          </Suspense>
        }
      />
      <Route
        path='/organizations/new'
        element={
          <Suspense fallback={<WorkspaceRouteSkeleton />}>
            <NewOrganizationPage />
          </Suspense>
        }
      />

      {/* /account/* — the My Account section of Settings. SettingsLayout
          owns the 240px left sidebar and renders the Organization section
          too; the child route renders the right-hand content. Primary Rail
          and Tier2 (AppSidebar) are hidden for the whole subtree in
          StaticConsoleShell above so the settings sidebar is the only left
          chrome. */}
      <Route path='/account' element={<SettingsLayout />}>
        <Route index element={<Navigate replace to='me' />} />
        {/* Removed: Personal Access Tokens never shipped; keep old links working. */}
        <Route path='tokens' element={<Navigate replace to='/account/me' />} />
        <Route
          path='me'
          element={
            <FeatureRoute
              fallback={<WorkspaceRouteSkeleton />}
              component={<AccountPreferencesPage />}
            />
          }
        />
        <Route
          path='security'
          element={
            <FeatureRoute
              fallback={<WorkspaceRouteSkeleton />}
              component={<AccountSecurityPage />}
            />
          }
        />
        <Route
          path='connected-accounts/callback'
          element={
            <FeatureRoute
              fallback={<WorkspaceRouteSkeleton />}
              component={<ConnectedAccountsCallbackPage />}
            />
          }
        />
        <Route
          path='audit'
          element={
            <FeatureRoute fallback={<WorkspaceRouteSkeleton />} component={<AccountAuditPage />} />
          }
        />
      </Route>
      {/* All workspace routes live under /w/:orgId now (workspace
          flattening); the bare /models aliases are folded in there. */}
      <Route path='/notifications' element={<FeatureRoute component={<NotificationsPage />} />} />
      <Route path='/settings' element={<Navigate replace to='/account/me' />} />
      <Route
        path='*'
        element={
          <Suspense fallback={<WorkspaceRouteSkeleton />}>
            <RedirectToWorkspace />
          </Suspense>
        }
      />
    </Routes>
  );
}

function FeatureRoute({
  component,
  fallback = <WorkspaceRouteSkeleton />
}: {
  component: React.ReactNode;
  fallback?: React.ReactNode;
}): React.ReactElement {
  return <Suspense fallback={fallback}>{component}</Suspense>;
}

function WorkspaceRouteSkeleton(): React.ReactElement {
  return (
    <div className='flex flex-1 flex-col gap-5 p-4 md:px-6 md:pt-4'>
      <div className='flex items-center justify-between gap-4'>
        <div className='space-y-2'>
          <Skeleton className='h-6 w-40' />
          <Skeleton className='h-4 w-72 max-w-[60vw]' />
        </div>
        <Skeleton className='h-8 w-20' />
      </div>
      <Skeleton className='h-10 w-full max-w-md' />
      <Skeleton className='min-h-72 flex-1' />
    </div>
  );
}

function ExplorerRouteSkeleton(): React.ReactElement {
  return (
    <div className='grid min-h-0 flex-1 grid-cols-[15rem_minmax(0,1fr)]'>
      <div className='space-y-3 border-r p-3'>
        <Skeleton className='h-8 w-full' />
        {Array.from({ length: 6 }, (_, index) => (
          <Skeleton key={index} className='h-6 w-full' />
        ))}
      </div>
      <div className='flex min-w-0 flex-col gap-3 p-4'>
        <Skeleton className='h-9 w-56' />
        <Skeleton className='h-64 w-full' />
        <Skeleton className='min-h-40 flex-1 w-full' />
      </div>
    </div>
  );
}

function AgentRouteSkeleton(): React.ReactElement {
  return (
    <div className='grid min-h-0 flex-1 grid-cols-[15rem_minmax(0,1fr)]'>
      <div className='space-y-3 border-r p-3'>
        <Skeleton className='h-8 w-full' />
        {Array.from({ length: 5 }, (_, index) => (
          <Skeleton key={index} className='h-7 w-full' />
        ))}
      </div>
      <div className='flex min-w-0 flex-col gap-5 p-5'>
        <div className='space-y-2'>
          <Skeleton className='h-5 w-48' />
          <Skeleton className='h-4 w-72 max-w-full' />
        </div>
        <Skeleton className='h-20 w-3/4' />
        <Skeleton className='h-16 w-2/3 self-end' />
        <div className='mt-auto'>
          <Skeleton className='h-24 w-full rounded-xl' />
        </div>
      </div>
    </div>
  );
}

/**
 * Fallback for any URL that doesn't match a real route (the `*` catch-all)
 * -- resolves to the caller's workspace agent page, falling back to the
 * first workspace if the store is empty/stale. Not for preserving old
 * bookmarks (old paths were removed outright, zero users) -- this is
 * purely "someone hit a URL that doesn't exist, land them somewhere real
 * instead of a blank page."
 */
function RedirectToWorkspace(): React.ReactElement | null {
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  const { isLoaded, organizations } = useOrgList();

  if (!isLoaded) return null;
  const targetOrgId =
    activeOrgId && organizations.some((org) => org.id === activeOrgId)
      ? activeOrgId
      : organizations[0]?.id;
  if (!targetOrgId) return <Navigate replace to='/organizations' />;
  return <Navigate replace to={`/w/${targetOrgId}/agent`} />;
}

/**
 * Catalog — full-bleed workspace layout like the AI Agent page (no
 * PageContainer title card): the CatalogPage itself owns the left
 * navigation rail + right detail split below the app header.
 */
function CatalogRoute(): React.ReactElement {
  const routes = useWorkspaceRoutes();
  return (
    <div className='flex h-full min-h-0 flex-1 flex-col'>
      <FeatureRoute
        fallback={<ExplorerRouteSkeleton />}
        component={<CatalogPage workspaceId={routes?.workspaceId ?? ''} />}
      />
    </div>
  );
}
function DataSourcesListRoute(): React.ReactElement {
  const { t } = useTranslation();
  return (
    <PageContainer pageTitle={t('nav.dataSources')} pageDescription={t('shell.dataSourcesDesc')}>
      <FeatureRoute component={<DataSourcesPageRoute />} />
    </PageContainer>
  );
}

/** Resolves the active workspace id for the Data Sources page (same
 *  workspace-first lookup the Catalog route relies on). */
function DataSourcesPageRoute(): React.ReactElement {
  const routes = useWorkspaceRoutes();
  return <FeatureRoute component={<DataSourcesPage workspaceId={routes?.workspaceId ?? ''} />} />;
}
function DashboardListRoute(): React.ReactElement {
  const { t } = useTranslation();
  return (
    <PageContainer
      pageTitle={t('nav.dashboards')}
      pageDescription={t('shell.dashboardsDesc')}
      pageHeaderIcon={
        <ContentSidebarToggle pageKey='dashboards' className='absolute top-1.5 left-1.5 z-10' />
      }
    >
      <FeatureRoute component={<DashboardListing />} />
    </PageContainer>
  );
}
function DashboardDetailRoute(): React.ReactElement {
  const { t } = useTranslation();
  const dashboardId = window.location.pathname.split('/').at(-1) ?? '';
  return (
    <PageContainer pageTitle={t('shell.dashboardTitle')} pageDescription={t('shell.dashboardDesc')}>
      <FeatureRoute component={<DashboardDetail dashboardId={dashboardId} />} />
    </PageContainer>
  );
}
function KnowledgeRoute(): React.ReactElement {
  const { t } = useTranslation();
  return (
    <PageContainer
      pageTitle={t('nav.knowledge')}
      pageDescription={t('shell.knowledgeDesc')}
      contained
      // Reserve the scrollbar gutter so switching kind tabs (which changes
      // page height) doesn't shift the centered column when the vertical
      // scrollbar appears/disappears.
      className='[scrollbar-gutter:stable]'
    >
      <FeatureRoute component={<KnowledgePage />} />
    </PageContainer>
  );
}
function KnowledgeFileRoute(): React.ReactElement {
  return (
    <PageContainer>
      <FeatureRoute component={<KnowledgeFilePage />} />
    </PageContainer>
  );
}
function DataPrepListRoute(): React.ReactElement {
  const { t } = useTranslation();
  return (
    <PageContainer pageTitle={t('nav.dataPrep')} pageDescription={t('shell.dataPrepDesc')}>
      <FeatureRoute component={<DataPrepListing />} />
    </PageContainer>
  );
}
function DataPrepNewRoute(): React.ReactElement {
  const { t } = useTranslation();
  return (
    <PageContainer pageTitle={t('nav.dataPrepNew')} pageDescription={t('shell.dataPrepNewDesc')}>
      <FeatureRoute component={<DataPrepNewHandler />} />
    </PageContainer>
  );
}
function NotebooksListRoute(): React.ReactElement {
  const { t } = useTranslation();
  return (
    <PageContainer
      pageTitle={t('notebooks.listingTitle')}
      pageDescription={t('shell.notebooksDesc')}
    >
      <FeatureRoute component={<NotebooksListing />} />
    </PageContainer>
  );
}
/**
 * Notebook workspace — a dedicated full-width route with its own layout
 * (top toolbar + vertical cells + contextual sidebar). Deliberately NOT
 * wrapped in PageContainer: the notebook owns its entire working surface,
 * like a document editor rather than a management page.
 */
function NotebookRoute(): React.ReactElement {
  const notebookId = window.location.pathname.split('/').at(-1) ?? '';
  return (
    <div className='flex h-full min-h-0 flex-1 flex-col'>
      <FeatureRoute component={<NotebookPage notebookId={notebookId} />} />
    </div>
  );
}
function ModelsListRoute(): React.ReactElement {
  const { t } = useTranslation();
  return (
    <PageContainer
      pageTitle={t('nav.semanticModels')}
      pageDescription={t('shell.modelsDesc')}
      pageHeaderIcon={
        <ContentSidebarToggle pageKey='models' className='absolute top-1.5 left-1.5 z-10' />
      }
    >
      <FeatureRoute component={<ModelListing />} />
    </PageContainer>
  );
}
function ModelDetailRoute(): React.ReactElement {
  const { t } = useTranslation();
  const modelId = window.location.pathname.split('/').at(-1) ?? '';
  return (
    <PageContainer pageTitle={t('shell.modelTitle')} pageDescription={t('shell.modelDesc')}>
      <FeatureRoute component={<ModelDetail modelId={modelId} />} />
    </PageContainer>
  );
}
function ModelCanvasRoute(): React.ReactElement {
  const { t } = useTranslation();
  return (
    <PageContainer
      pageTitle={t('shell.modelCanvasTitle')}
      pageDescription={t('shell.modelCanvasDesc')}
      className='pb-0 md:overflow-hidden'
    >
      <FeatureRoute component={<ModelCanvas />} />
    </PageContainer>
  );
}
function ModelNewRoute(): React.ReactElement {
  const { t } = useTranslation();
  return (
    <PageContainer pageTitle={t('nav.newModel')} pageDescription={t('shell.newModelDesc')}>
      <FeatureRoute component={<ModelNewForm />} />
    </PageContainer>
  );
}
/**
 * Organization Settings → "General" (Configuration group, first entry).
 * Renders the per-org details form (name + slug) plus the danger zone
 * for the currently active organization.
 *
 * Nav restructure note: this used to be the entire flat "Organization
 * Settings" page (`/settings`), including the org-level audit log inline
 * below it. The audit log is now its own route (`/audit`, Compliance
 * group — see `OrganizationAuditLogCard`'s route below), so this page
 * only owns General's own two concerns. No `PageContainer` here — this
 * route renders INSIDE `OrganizationSettingsLayout`, which already
 * supplies the page title, description, scroll container, and side
 * padding (see that component), so wrapping in `PageContainer` again
 * would double the chrome.
 *
 * Note: the previous incarnation of this page showed a list of every
 * organization the user belonged to (Switch/Leave + "New workspace"). That
 * listing has moved to `/organizations` (the "All Organizations" entry on
 * the HeaderOrgSwitcher — see
 * `src/features/organizations/pages/organizations-list-page.tsx`), which
 * also owns the "New organization" button now. This page is the
 * single-org details form, matching Supabase's reference.
 */
function OrgGeneralRoute(): React.ReactElement {
  return (
    <>
      <FeatureRoute component={<OrganizationDetailsCard />} />
      <div className='mt-8'>
        <FeatureRoute component={<OrganizationDangerZoneCard />} />
      </div>
    </>
  );
}

/**
 * Organization Settings → "Security" (Configuration group). Org-wide
 * force-MFA toggle — see `OrganizationSecurityCard`'s own header comment
 * for the Zitadel Login Policy details and the Free-plan gate. No
 * `PageContainer` wrapper, same reasoning as `OrgGeneralRoute` above.
 */
function OrgSecurityRoute(): React.ReactElement {
  return <FeatureRoute component={<OrganizationSecurityCard />} />;
}

/**
 * Organization Home → "Team" route. Supabase Studio–style team table:
 * filter input + Docs/Invite buttons on top, three-column member table
 * (Member, MFA, Role) with a per-row trailing action, and a count
 * footer. "Leave team" is anchored on the current user's own row.
 */
function TeamRoute(): React.ReactElement {
  return (
    <PageContainer contained>
      <FeatureRoute component={<TeamMembersTable />} />
    </PageContainer>
  );
}

/**
 * Billing — TEMPORARILY a placeholder, not a working pricing/subscription
 * page. Zitadel has no billing capability, so unlike the other paused
 * pages this one has no "wire it up once we have a Zitadel service
 * account" path — it isn't a migration gap, it's an entirely
 * separate billing-provider decision that's out of scope for the auth
 * migration itself.
 */
function BillingRoute(): React.ReactElement {
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  const { isLoaded, organizations } = useOrgList();
  const organization = organizations.find((org) => org.id === activeOrgId);
  return (
    <PageContainer isLoading={!isLoaded} access={Boolean(organization)} contained>
      <BillingPage />
    </PageContainer>
  );
}

/** Org Settings → Connections (merged Providers + Models) */
function ConnectionsRoute({
  capabilities
}: {
  capabilities: Capabilities | undefined;
}): React.ReactElement {
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  const isOrgAdmin = useIsActiveOrgAdmin();
  const platformAdmin = Boolean(capabilities?.platformAdmin);
  const organizationAdmin = isOrgAdmin || Boolean(capabilities?.organizationAdmin);
  const organizationMember = Boolean(activeOrgId);
  return (
    <FeatureRoute
      component={
        <AiConnectionsPage
          platformAdmin={platformAdmin}
          organizationAdmin={organizationAdmin}
          organizationMember={organizationMember}
        />
      }
    />
  );
}

/**
 * Organization Home → "Logs" route (Batch 4). Org inference log backed by
 * GET /api/agent/invocations — opencode-style table (Time, Status, Model,
 * User, Duration, Tokens, Cost), newest first. The page owns its own title
 * via PageContainer, same as Usage.
 */
function LogsRoute(): React.ReactElement {
  return (
    <Suspense fallback={<WorkspaceRouteSkeleton />}>
      <LogsPage />
    </Suspense>
  );
}
