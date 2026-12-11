import { verifyConsoleIdentity } from './auth/console-identity';
import { isZitadelBearer, verifyBrowserIdentity } from './auth/browser-identity';
import {
  handleAgentSessionToolCalls,
  handleAgentSessionUsage,
  handleAgentStream,
  handleAgentThread,
  handleAgentThreads,
  handleChartAsset,
  handleQueryAsset,
  handleQueryRerun,
  agentModels,
  agentStatus
} from './api/agent';
import { handleAgentStreamV2 } from './api/agent-v2';
import { handleMockAgentStream, isMockLlmEnabled } from './api/mock-llm';
import { handleAgentInvocations } from './api/agent-invocations';
import {
  handleAgentSessionShareRevoke,
  handleAgentSessionShares,
  handleSharedAgentSession
} from './api/agent-shares';
import {
  handleAgentFileContent,
  handleAgentFileDelete,
  handleAgentFileUpload,
  handleAgentFilesList,
  handleAgentTranscribe,
  handleInternalPurgeExpired
} from './api/agent-files';
import {
  handleFilePreview,
  handleWorkspaceAttach,
  handleWorkspaceDeleteItem,
  handleWorkspaceExtendItem,
  handleWorkspaceGet,
  handleWorkspacePatchItem,
  handleWorkspaceRetryDigest
} from './api/workspace';
import { handleRecentUploads } from './api/session-pins';
import { handleSessionFileOcr } from './api/session-ocr';
import { handleDashboard, handleDashboardSharedWith } from './api/dashboard';
import { handleApps } from './api/apps';
import { handleInternalProcessPending } from './api/documents';
import { handleKnowledge } from './api/knowledge';
import { handleDashboardFolders } from './api/dashboard-folders';
import { handleAiSettings } from './api/ai-settings';
import { handleOrgProviders } from './api/org-providers';
import { handleAiCatalog } from './api/ai-catalog';
import { handleExplorer } from './api/explorer';
import { handleConnectorProxy } from './api/connector-proxy';
import { handlePopularConnectors } from './api/popular-connectors';
import {
  handleDataConnections,
  handleDirectScopeChange,
  handleSharedWith,
  updateConnectionHandler,
  deleteConnectionHandler
} from './api/data-connections';
import { ensureSavedQueryGuardRegistered } from './api/saved-query-permission-guard';
import { ensureDashboardHookRegistered } from './api/dashboard-permission-hook';
import {
  handleModels,
  handleModel,
  handleModelDependents,
  handleModelSharedWith,
  ensureSemanticModelConnectionDependencyRegistered
} from './api/semantic-models';
import { handleRelationships, handleRelationship } from './api/semantic-relationships';
import { ensureSemanticModelGuardRegistered } from './api/semantic-model-permission-guard';
import {
  handleMetrics,
  handleMetric,
  handleMetricQuery,
  handleQuerySpecRun,
  ensureMetricModelDependencyRegistered
} from './api/metrics';
import {
  handleSlayerModel,
  handleSlayerModels,
  handleSlayerQuery,
  handleSlayerSearch,
  handleSlayerValidate
} from './api/slayer';
import { handleDimensionValues } from './api/dashboard-filters';
import { handleChartCreate, handleChartRefresh, handleChartsList } from './api/charts';
import { handleHomeOverview } from './api/home-overview';
import { handleOrgUsage } from './api/org-usage';
import { handleHomeActivity, handleHomeJumpBackIn } from './api/home-activity';
import { handleOrgsMine } from './api/orgs';
import { handleBootstrap } from './api/bootstrap';
import {
  handleGetMyProfile,
  handleSetMyEmail,
  handleUpdateMyPassword,
  handleUpdateMyProfile,
  handleVerifyMyEmail,
  handleListMyAuthFactors,
  handleAddMyAuthFactorOtp,
  handleVerifyMyAuthFactorOtp,
  handleRemoveMyAuthFactorOtp,
  handleListMySessions,
  handleRevokeSession,
  handleRevokeAllSessions,
  handleRequestPasskeyRegistrationLink,
  handleListMyPasswordless,
  handleRemoveMyPasswordless,
  handleNotifyPasskeyAdded,
  handleListMyUserChanges
} from './api/self-service';
import {
  handleStartGoogleLink,
  handleCompleteGoogleLink,
  handleListConnectedAccounts,
  handleRemoveConnectedAccount
} from './api/connected-accounts';
import {
  handleGetAccountDeletionStatus,
  handleRequestAccountDeletion,
  handleCancelAccountDeletion
} from './api/account-deletion';
import { handleCatalog } from './api/catalog';
import { handleLineage } from './api/lineage';
import { handleDatasets } from './api/datasets';
import { handleVolumes } from './api/volumes';
import { handleNotebooks } from './api/notebooks';
import { handleWebIngestion } from './api/web-ingestion';
import { handlePromotionRequestAction, handlePromotionRequests } from './api/permissions';
import {
  executeExplorerQuery,
  explorerIntellisense,
  formatSql,
  handleQueryHistory
} from './api/query';
import {
  handleSavedQueries,
  handleSavedQuery,
  handleSavedQuerySharedWith,
  ensureSavedQueryConnectionDependencyRegistered
} from './api/saved-queries';
import { failure, json } from './lib/http';
import {
  handleCreateOrg,
  handleUpdateOrg,
  handleDeleteOrg,
  handleListOrgMembers,
  handleAddOrgMember,
  handleUpdateOrgMember,
  handleRemoveOrgMember,
  handleBackfillOrgDisplayNames
} from './api/org-admin';
import { handleOrgAuditLog } from './api/org-audit-log';
import {
  handleGetOrgSecurity,
  handleUpdateOrgSecurity,
  handleGetOrgMfaEnforcementStatus
} from './api/org-security';
import { handleGetOrgPlan } from './api/org-plan';
import { handleGetOrgBilling, handleRequestOrgPlanChange } from './api/org-billing';
import {
  handleListNotifications,
  handleUnreadNotificationCount,
  handleNotificationStream,
  handleMarkNotificationRead,
  handleMarkAllNotificationsRead,
  handleDismissNotification,
  handleExecuteNotificationAction
} from './api/notifications';
import { resolveCapabilities } from './permissions/capabilities';
import type { Env, Identity } from './types';

// Register the saved_query promotion-request guard (Batch 3) so the generic
// promotion-request flow enforces the derived-resource invariant that a
// Saved Query's scope never exceeds its base data source's scope.
ensureSavedQueryGuardRegistered();
// Register the dashboard scope-change hook (Batch 4) so `dashboards.is_public`
// stays in sync with `resource_permissions.scope` whenever a dashboard's scope
// changes (org/platform → is_public = 1, otherwise 0).
ensureDashboardHookRegistered();
// Register the semantic_model promotion-request guard (Batch 1 / Model layer)
// so the generic promotion-request flow enforces the derived-resource
// invariant that a Model's scope never exceeds its base data source's scope.
ensureSemanticModelGuardRegistered();
// Register the metric -> model dependent checker (Batch 2 / Metric layer) so the
// `registerSemanticModelDependentChecker` hook from Batch 1 actually has a
// subscriber: a model still referenced by a metric cannot be deleted.
ensureMetricModelDependencyRegistered();

// Register the connection-dependent checkers so DELETE /api/data-connections/:id
// can refuse deletion while a saved_query or semantic_model still references the
// connection by data_connection_id (application-validated reference, not a DB
// FK). Mirrors the metric -> model registration above.
ensureSavedQueryConnectionDependencyRegistered();
ensureSemanticModelConnectionDependencyRegistered();

export async function route(
  request: Request,
  env: Env,
  ctx: Identity,
  url: URL
): Promise<Response> {
  if (request.method === 'GET' && url.pathname === '/api/orgs/mine')
    return handleOrgsMine(env, ctx, request);
  // Landing-page bootstrap (one round trip for orgs + capabilities +
  // agent status/models/threads/connections, all org-scoped).
  // Fan-out reuses this same dispatcher so every slice keeps its normal
  // authz/MFA/side-effect semantics; see bootstrap.ts.
  if (request.method === 'GET' && url.pathname === '/api/bootstrap')
    return handleBootstrap(env, ctx, request, url, (sub) => route(sub, env, ctx, new URL(sub.url)));
  // Batch 0 (org name/URL migration) -- one-time backfill, platform
  // operator org only. See handleBackfillOrgDisplayNames's own header
  // comment.
  if (request.method === 'POST' && url.pathname === '/api/admin/orgs/backfill-display-names') {
    return handleBackfillOrgDisplayNames(env, ctx);
  }
  // Trusted-domain management and identity-provider listing were removed
  // (review call): both are pure Zitadel-instance-level configuration with
  // no relation to SemaQuery's own org/permission data, so the Zitadel
  // console itself is the only entry point now -- no gateway wrapper to
  // keep in sync with Zitadel's own API as it evolves.
  // Phase 2 Part B — org create/rename/member-management (service-account
  // proxy, see api/org-admin.ts for the authorization model this all
  // depends on -- every handler re-derives its own permission check from
  // ctx.organizations, never from the URL/body).
  if (request.method === 'POST' && url.pathname === '/api/orgs')
    return handleCreateOrg(env, ctx, request);
  const orgIdMatch = url.pathname.match(/^\/api\/orgs\/([^/]+)$/);
  if (request.method === 'PATCH' && orgIdMatch)
    return handleUpdateOrg(env, ctx, request, decodeURIComponent(orgIdMatch[1]));
  if (request.method === 'DELETE' && orgIdMatch)
    return handleDeleteOrg(env, ctx, request, decodeURIComponent(orgIdMatch[1]));
  const orgMembersMatch = url.pathname.match(/^\/api\/orgs\/([^/]+)\/members$/);
  if (request.method === 'GET' && orgMembersMatch)
    return handleListOrgMembers(env, ctx, request, decodeURIComponent(orgMembersMatch[1]));
  if (request.method === 'POST' && orgMembersMatch)
    return handleAddOrgMember(env, ctx, request, decodeURIComponent(orgMembersMatch[1]));
  const orgMemberMatch = url.pathname.match(/^\/api\/orgs\/([^/]+)\/members\/([^/]+)$/);
  if (request.method === 'PATCH' && orgMemberMatch) {
    return handleUpdateOrgMember(
      env,
      ctx,
      request,
      decodeURIComponent(orgMemberMatch[1]),
      decodeURIComponent(orgMemberMatch[2])
    );
  }
  if (request.method === 'DELETE' && orgMemberMatch) {
    return handleRemoveOrgMember(
      env,
      ctx,
      request,
      decodeURIComponent(orgMemberMatch[1]),
      decodeURIComponent(orgMemberMatch[2])
    );
  }
  // Phase 3 Task 3 — org-level audit log (Zitadel Admin Event API, see
  // api/org-audit-log.ts for the permission model: org:admin sees every
  // event for the org, org:member sees only their own actions).
  const orgAuditLogMatch = url.pathname.match(/^\/api\/orgs\/([^/]+)\/audit-log$/);
  if (request.method === 'GET' && orgAuditLogMatch) {
    return handleOrgAuditLog(env, ctx, request, decodeURIComponent(orgAuditLogMatch[1]));
  }
  // Org Settings → Security (org-level force-MFA), see api/org-security.ts
  // for the Zitadel Login Policy details and why this is admin-only.
  const orgSecurityMatch = url.pathname.match(/^\/api\/orgs\/([^/]+)\/security$/);
  if (request.method === 'GET' && orgSecurityMatch) {
    return handleGetOrgSecurity(env, ctx, request, decodeURIComponent(orgSecurityMatch[1]));
  }
  if (request.method === 'PATCH' && orgSecurityMatch) {
    return handleUpdateOrgSecurity(env, ctx, request, decodeURIComponent(orgSecurityMatch[1]));
  }
  // Real application-layer MFA enforcement check -- see
  // handleGetOrgMfaEnforcementStatus's own header comment for why
  // Zitadel's Login Policy alone (above) never actually enforced
  // anything in this app's shared-login-domain, multi-org model.
  const orgMfaStatusMatch = url.pathname.match(/^\/api\/orgs\/([^/]+)\/mfa-enforcement-status$/);
  if (request.method === 'GET' && orgMfaStatusMatch) {
    return handleGetOrgMfaEnforcementStatus(
      env,
      ctx,
      request,
      decodeURIComponent(orgMfaStatusMatch[1])
    );
  }
  // Org plan (Zitadel org metadata-backed, no real billing system yet --
  // see api/org-plan.ts).
  const orgPlanMatch = url.pathname.match(/^\/api\/orgs\/([^/]+)\/plan$/);
  if (request.method === 'GET' && orgPlanMatch) {
    return handleGetOrgPlan(env, ctx, request, decodeURIComponent(orgPlanMatch[1]));
  }
  // Usage-based billing MVP: read-only summary (metering, quotas,
  // plan-change requests). No checkout yet and no hard enforcement --
  // see api/org-billing.ts.
  const orgBillingMatch = url.pathname.match(/^\/api\/orgs\/([^/]+)\/billing$/);
  if (request.method === 'GET' && orgBillingMatch) {
    return handleGetOrgBilling(env, ctx, request, decodeURIComponent(orgBillingMatch[1]));
  }
  const orgPlanRequestMatch = url.pathname.match(/^\/api\/orgs\/([^/]+)\/plan-requests$/);
  if (request.method === 'POST' && orgPlanRequestMatch) {
    return handleRequestOrgPlanChange(
      env,
      ctx,
      request,
      decodeURIComponent(orgPlanRequestMatch[1])
    );
  }
  // Notification Center Phase 1 (see src/notifications/write.ts and
  // src/api/notifications.ts). Static
  // paths first (no id segment), then the one with a path param.
  if (request.method === 'GET' && url.pathname === '/api/notifications') {
    return handleListNotifications(env, ctx, request);
  }
  if (request.method === 'GET' && url.pathname === '/api/notifications/unread-count') {
    return handleUnreadNotificationCount(env, ctx);
  }
  // Phase 3 (SSE) -- long-lived stream, see notifications.ts's own
  // header comment and notification-sse-design.md.
  if (request.method === 'GET' && url.pathname === '/api/notifications/stream') {
    return handleNotificationStream(env, ctx, request);
  }
  if (request.method === 'POST' && url.pathname === '/api/notifications/read-all') {
    return handleMarkAllNotificationsRead(env, ctx);
  }
  const notificationReadMatch = url.pathname.match(/^\/api\/notifications\/([^/]+)\/read$/);
  if (request.method === 'PATCH' && notificationReadMatch) {
    return handleMarkNotificationRead(
      env,
      ctx,
      request,
      decodeURIComponent(notificationReadMatch[1])
    );
  }
  // Phase 2 -- api_call action execution (e.g. Approve/Reject on a
  // permission-promotion notification). Must be checked before the
  // bare :recipientId pattern below, same reasoning as the /read route
  // above.
  const notificationActionMatch = url.pathname.match(
    /^\/api\/notifications\/([^/]+)\/actions\/([^/]+)$/
  );
  if (request.method === 'POST' && notificationActionMatch) {
    return handleExecuteNotificationAction(
      env,
      ctx,
      request,
      decodeURIComponent(notificationActionMatch[1]),
      decodeURIComponent(notificationActionMatch[2])
    );
  }
  const notificationMatch = url.pathname.match(/^\/api\/notifications\/([^/]+)$/);
  if (request.method === 'DELETE' && notificationMatch) {
    return handleDismissNotification(env, ctx, request, decodeURIComponent(notificationMatch[1]));
  }
  // Phase 2 Part A — self-service profile/email/password (see api/self-service.ts
  // for why these proxy to Zitadel's v1 Auth API "me" endpoints, not the v2
  // Management API). All four require a Zitadel-verified identity: ctx.sub
  // for a Console-issued identity assertion isn't a Zitadel user id these
  // endpoints would recognize, and there's no bearer token to forward for
  // that path anyway.
  if (url.pathname === '/api/profile' && !ctx.organizations)
    return failure('Self-service profile editing requires a Zitadel-verified session.', 400);
  if (request.method === 'GET' && url.pathname === '/api/profile')
    return handleGetMyProfile(env, ctx, request);
  if (request.method === 'PUT' && url.pathname === '/api/profile')
    return handleUpdateMyProfile(env, ctx, request);
  if (request.method === 'PUT' && url.pathname === '/api/profile/email')
    return handleSetMyEmail(env, ctx, request);
  if (request.method === 'POST' && url.pathname === '/api/profile/email/verify')
    return handleVerifyMyEmail(env, ctx, request);
  if (request.method === 'PUT' && url.pathname === '/api/profile/password')
    return handleUpdateMyPassword(env, ctx, request);
  // Batch 2a — MFA (TOTP)
  if (request.method === 'GET' && url.pathname === '/api/profile/mfa/factors')
    return handleListMyAuthFactors(env, ctx, request);
  if (request.method === 'POST' && url.pathname === '/api/profile/mfa/totp')
    return handleAddMyAuthFactorOtp(env, ctx, request);
  if (request.method === 'POST' && url.pathname === '/api/profile/mfa/totp/verify')
    return handleVerifyMyAuthFactorOtp(env, ctx, request);
  if (request.method === 'DELETE' && url.pathname === '/api/profile/mfa/totp')
    return handleRemoveMyAuthFactorOtp(env, ctx, request);
  // Batch 2c — Active sessions (v2 Session API)
  if (request.method === 'GET' && url.pathname === '/api/profile/sessions')
    return handleListMySessions(env, ctx, request);
  if (request.method === 'POST' && url.pathname === '/api/profile/sessions/revoke-all')
    return handleRevokeAllSessions(env, ctx, request);
  const sessionRevokeMatch = url.pathname.match(/^\/api\/profile\/sessions\/([^/]+)$/);
  if (request.method === 'DELETE' && sessionRevokeMatch)
    return handleRevokeSession(env, ctx, request, decodeURIComponent(sessionRevokeMatch[1]));
  // Batch 2b — Passkey / WebAuthn MFA
  // Pivot from a direct in-page WebAuthn ceremony (POST .../passkey +
  // .../passkey/verify) to Zitadel's own hosted registration-link flow --
  // see handleRequestPasskeyRegistrationLink's own comment for why both
  // realistic direct-ceremony approaches were tried and ruled out.
  if (request.method === 'POST' && url.pathname === '/api/profile/mfa/passkey/registration-link') {
    return handleRequestPasskeyRegistrationLink(env, ctx, request);
  }
  if (request.method === 'GET' && url.pathname === '/api/profile/mfa/passkey')
    return handleListMyPasswordless(env, ctx, request);
  const passkeyRemoveMatch = url.pathname.match(/^\/api\/profile\/mfa\/passkey\/([^/]+)$/);
  if (request.method === 'DELETE' && passkeyRemoveMatch)
    return handleRemoveMyPasswordless(env, ctx, request, decodeURIComponent(passkeyRemoveMatch[1]));
  // See handleNotifyPasskeyAdded's own header comment for why this
  // exists as a separate, console-called endpoint rather than a normal
  // trigger inside an add-passkey handler.
  if (request.method === 'POST' && url.pathname === '/api/profile/mfa/passkey/notify-added') {
    return handleNotifyPasskeyAdded(env, ctx, request);
  }
  // Connected Accounts, Phase 1 (Google only) -- see connected-accounts.ts's
  // own header comment for the full intent/link flow this implements.
  if (request.method === 'GET' && url.pathname === '/api/profile/connected-accounts') {
    return handleListConnectedAccounts(env, ctx, request);
  }
  if (
    request.method === 'POST' &&
    url.pathname === '/api/profile/connected-accounts/google/start'
  ) {
    return handleStartGoogleLink(env, ctx, request);
  }
  if (request.method === 'POST' && url.pathname === '/api/profile/connected-accounts/complete') {
    return handleCompleteGoogleLink(env, ctx, request);
  }
  const connectedAccountRemoveMatch = url.pathname.match(
    /^\/api\/profile\/connected-accounts\/([^/]+)\/([^/]+)$/
  );
  if (request.method === 'DELETE' && connectedAccountRemoveMatch) {
    return handleRemoveConnectedAccount(
      env,
      ctx,
      decodeURIComponent(connectedAccountRemoveMatch[1]),
      decodeURIComponent(connectedAccountRemoveMatch[2])
    );
  }
  // Batch 3 — account deletion (30-day buffer)
  if (request.method === 'GET' && url.pathname === '/api/profile/delete')
    return handleGetAccountDeletionStatus(env, ctx);
  if (request.method === 'POST' && url.pathname === '/api/profile/delete')
    return handleRequestAccountDeletion(env, ctx, request);
  if (request.method === 'DELETE' && url.pathname === '/api/profile/delete')
    return handleCancelAccountDeletion(env, ctx);
  // Self-service account activity log (Supabase's "Account Audit Logs" equivalent)
  if (request.method === 'GET' && url.pathname === '/api/profile/activity')
    return handleListMyUserChanges(env, ctx, request);
  if (request.method === 'GET' && url.pathname === '/api/auth/capabilities') {
    // resolveCapabilities scopes purely by the caller's active org in ctx.
    const capabilities = await resolveCapabilities(env, ctx);
    return json({ success: true, data: capabilities });
  }
  if (url.pathname === '/api/permissions/promotion-requests') {
    return handlePromotionRequests(env, ctx, request, url);
  }
  const promotionMatch = url.pathname.match(
    /^\/api\/permissions\/promotion-requests\/([^/]+)\/(approve|reject)$/
  );
  if (promotionMatch && request.method === 'POST') {
    return handlePromotionRequestAction(
      env,
      ctx,
      decodeURIComponent(promotionMatch[1]),
      promotionMatch[2] as 'approve' | 'reject',
      request
    );
  }
  if (url.pathname.startsWith('/api/ai-settings/'))
    return handleAiSettings(env, ctx, request, url.pathname);
  if (
    url.pathname.startsWith('/api/org-providers') ||
    url.pathname.startsWith('/api/org-provider-models')
  )
    return handleOrgProviders(env, ctx, request, url.pathname);
  if (url.pathname.startsWith('/api/ai-catalog/'))
    return handleAiCatalog(env, ctx, request, url.pathname);
  if (request.method === 'GET' && url.pathname.startsWith('/api/explorer/'))
    return handleExplorer(env, ctx, request, url.pathname, url);
  if (request.method === 'POST' && url.pathname === '/api/query/execute-stream')
    return executeExplorerQuery(env, ctx, request);
  if (request.method === 'GET' && url.pathname === '/api/query/intellisense')
    return explorerIntellisense(env, ctx, request, url);
  if (request.method === 'POST' && url.pathname === '/api/query/format')
    return formatSql(env, ctx, request);
  if (url.pathname === '/api/saved-queries') return handleSavedQueries(env, ctx, request, url);
  const savedQueryMatch = url.pathname.match(/^\/api\/saved-queries\/([^/]+)$/);
  if (savedQueryMatch)
    return handleSavedQuery(env, ctx, decodeURIComponent(savedQueryMatch[1]), request);
  if (url.pathname === '/api/ai-chat/threads') return handleAgentThreads(env, ctx, request, url);
  if (url.pathname === '/api/agent/sessions') return handleAgentThreads(env, ctx, request, url);
  if (request.method === 'GET' && url.pathname === '/api/agent/invocations')
    return handleAgentInvocations(env, ctx, request, url);
  // Batch 5: the public share-link view. Registered before the owner-gated
  // `sessions/:id` matcher so a token in place of an id is never mis-routed.
  const sharedSessionMatch = url.pathname.match(/^\/api\/agent\/sessions\/shared\/([^/]+)$/);
  if (request.method === 'GET' && sharedSessionMatch)
    return handleSharedAgentSession(env, ctx, decodeURIComponent(sharedSessionMatch[1]));
  const sessionSharesMatch = url.pathname.match(/^\/api\/agent\/sessions\/([^/]+)\/shares$/);
  if (sessionSharesMatch && (request.method === 'GET' || request.method === 'POST'))
    return handleAgentSessionShares(env, ctx, decodeURIComponent(sessionSharesMatch[1]), request);
  const sessionShareRevokeMatch = url.pathname.match(
    /^\/api\/agent\/sessions\/([^/]+)\/shares\/([^/]+)$/
  );
  if (request.method === 'DELETE' && sessionShareRevokeMatch)
    return handleAgentSessionShareRevoke(
      env,
      ctx,
      decodeURIComponent(sessionShareRevokeMatch[1]),
      decodeURIComponent(sessionShareRevokeMatch[2]),
      request
    );
  const sessionMatch = url.pathname.match(/^\/api\/agent\/sessions\/([^/]+)$/);
  if (sessionMatch)
    return handleAgentThread(env, ctx, decodeURIComponent(sessionMatch[1]), request, url);
  const sessionToolsMatch = url.pathname.match(/^\/api\/agent\/sessions\/([^/]+)\/tool_calls$/);
  if (request.method === 'GET' && sessionToolsMatch)
    return handleAgentSessionToolCalls(
      env,
      ctx,
      decodeURIComponent(sessionToolsMatch[1]),
      request,
      url
    );
  const sessionUsageMatch = url.pathname.match(/^\/api\/agent\/sessions\/([^/]+)\/usage$/);
  if (request.method === 'GET' && sessionUsageMatch)
    return handleAgentSessionUsage(
      env,
      ctx,
      decodeURIComponent(sessionUsageMatch[1]),
      request,
      url
    );
  // Session workspace (P1): live thread items + per-item controls. All three
  // are owner-scoped inside the handlers (unknown/foreign threads 404).
  const workspaceMatch = url.pathname.match(/^\/api\/agent\/threads\/([^/]+)\/workspace$/);
  if (workspaceMatch && request.method === 'GET')
    return handleWorkspaceGet(env, ctx, decodeURIComponent(workspaceMatch[1]), request, url);
  const workspaceAttachMatch = url.pathname.match(/^\/api\/agent\/threads\/([^/]+)\/items$/);
  if (workspaceAttachMatch && request.method === 'POST')
    return handleWorkspaceAttach(env, ctx, decodeURIComponent(workspaceAttachMatch[1]), request);
  const workspaceRetryMatch = url.pathname.match(
    /^\/api\/agent\/threads\/([^/]+)\/items\/([^/]+)\/retry-digest$/
  );
  if (workspaceRetryMatch && request.method === 'POST')
    return handleWorkspaceRetryDigest(
      env,
      ctx,
      decodeURIComponent(workspaceRetryMatch[1]),
      decodeURIComponent(workspaceRetryMatch[2]),
      request
    );
  const workspaceItemMatch = url.pathname.match(/^\/api\/agent\/threads\/([^/]+)\/items\/([^/]+)$/);
  if (workspaceItemMatch && request.method === 'PATCH')
    return handleWorkspacePatchItem(
      env,
      ctx,
      decodeURIComponent(workspaceItemMatch[1]),
      decodeURIComponent(workspaceItemMatch[2]),
      request
    );
  if (workspaceItemMatch && request.method === 'DELETE')
    return handleWorkspaceDeleteItem(
      env,
      ctx,
      decodeURIComponent(workspaceItemMatch[1]),
      decodeURIComponent(workspaceItemMatch[2]),
      request
    );
  // P3: expiry extension for ephemeral session files. Matched before the
  // generic item route above (extra path segment keeps it distinct).
  const workspaceExtendMatch = url.pathname.match(
    /^\/api\/agent\/threads\/([^/]+)\/items\/([^/]+)\/extend$/
  );
  if (workspaceExtendMatch && request.method === 'POST')
    return handleWorkspaceExtendItem(
      env,
      ctx,
      decodeURIComponent(workspaceExtendMatch[1]),
      decodeURIComponent(workspaceExtendMatch[2]),
      request
    );
  const queryMatch = url.pathname.match(/^\/api\/queries\/([^/]+)(?:\/rerun_in_editor)?$/);
  if (request.method === 'GET' && url.pathname === '/api/queries')
    return handleQueryHistory(env, ctx, request, url);
  const queryRunMatch = url.pathname.match(/^\/api\/queries\/([^/]+)\/run$/);
  if (queryRunMatch && request.method === 'POST')
    return handleQueryRerun(env, ctx, decodeURIComponent(queryRunMatch[1]), request);
  if (
    queryMatch &&
    (request.method === 'GET' ||
      (request.method === 'POST' && url.pathname.endsWith('/rerun_in_editor')))
  )
    return handleQueryAsset(env, ctx, decodeURIComponent(queryMatch[1]), request);
  // Batch 3 (Chart <-> Metric): standalone chart create + metric-backed refresh.
  // Registered before the generic `chartMatch` below so `/api/charts` (no id)
  // and `/api/charts/:id/refresh` are not swallowed by the `:id` matcher.
  const chartRefreshMatch = url.pathname.match(/^\/api\/charts\/([^/]+)\/refresh$/);
  if (chartRefreshMatch && request.method === 'POST') {
    return handleChartRefresh(env, ctx, decodeURIComponent(chartRefreshMatch[1]), request);
  }
  const chartCreateMatch = url.pathname.match(/^\/api\/charts$/);
  if (chartCreateMatch && request.method === 'POST') {
    return handleChartCreate(env, ctx, request);
  }
  // Batch 3b: the caller's own chart assets for the dashboard editor's
  // "add existing chart" picker. Exact path so the :id matcher below
  // cannot swallow it.
  if (url.pathname === '/api/charts' && request.method === 'GET') {
    return handleChartsList(env, ctx, request);
  }
  const chartMatch = url.pathname.match(/^\/api\/charts\/([^/]+)(?:\/save_to_dashboard)?$/);
  if (
    chartMatch &&
    (request.method === 'GET' ||
      (request.method === 'POST' && url.pathname.endsWith('/save_to_dashboard')))
  )
    return handleChartAsset(env, ctx, decodeURIComponent(chartMatch[1]), request);
  const threadMatch = url.pathname.match(/^\/api\/ai-chat\/threads\/([^/]+)$/);
  if (threadMatch)
    return handleAgentThread(env, ctx, decodeURIComponent(threadMatch[1]), request, url);
  if (request.method === 'POST' && url.pathname === '/api/ai-chat/stream') {
    // Phase B E2E mock: env-gated, production path untouched when unset.
    if (isMockLlmEnabled(env)) return handleMockAgentStream(env, request, false);
    return handleAgentStream(env, ctx, request);
  }
  // Batch 1/Step 1: official AI SDK UIMessage stream (parallel, additive).
  if (request.method === 'POST' && url.pathname === '/api/ai-chat/stream-v2') {
    if (isMockLlmEnabled(env)) return handleMockAgentStream(env, request, true);
    return handleAgentStreamV2(env, ctx, request);
  }
  // Plan 009: internal purge (CronJob token, no identity) — before auth'd routes.
  if (request.method === 'POST' && url.pathname === '/api/internal/files/purge-expired')
    return handleInternalPurgeExpired(env, request, url);
  // Knowledge-base index sweeper (same CronJob-token trust class): heals rows
  // orphaned when a pod dies mid-index and doubles as the P1 auto-indexer.
  if (request.method === 'POST' && url.pathname === '/api/internal/documents/process-pending')
    return handleInternalProcessPending(env, request);
  // Phase 4 runner is served directly from server.ts (internal-token gate,
  // no identity) — see the bypass next to the purge/sweep handlers there. A
  // route() entry here would never fire: unknown /api/internal/* paths hit
  // the console-identity 401 before route() runs.
  // Plan 006 (composer file storage). The content matcher must precede the
  // bare `:id` matcher so `/files/:id/content` is never treated as an id.
  if (request.method === 'POST' && url.pathname === '/api/ai-chat/files')
    return handleAgentFileUpload(env, ctx, request);
  if (request.method === 'GET' && url.pathname === '/api/ai-chat/files')
    return handleAgentFilesList(env, ctx, request);
  // P3: recent ephemeral uploads for "add from recent" (thread-scoped
  // exclusion inside the handler; registered before the bare :id routes).
  const agentFileRecentMatch = url.pathname.match(/^\/api\/ai-chat\/files\/recent$/);
  if (request.method === 'GET' && agentFileRecentMatch)
    return handleRecentUploads(env, ctx, request, url);
  const agentFileOcrMatch = url.pathname.match(/^\/api\/ai-chat\/files\/([^/]+)\/ocr$/);
  if (request.method === 'POST' && agentFileOcrMatch)
    return handleSessionFileOcr(env, ctx, decodeURIComponent(agentFileOcrMatch[1]), request);
  const agentFileContentMatch = url.pathname.match(/^\/api\/ai-chat\/files\/([^/]+)\/content$/);
  if (request.method === 'GET' && agentFileContentMatch)
    return handleAgentFileContent(env, ctx, decodeURIComponent(agentFileContentMatch[1]), request);
  const agentFilePreviewMatch = url.pathname.match(/^\/api\/ai-chat\/files\/([^/]+)\/preview$/);
  if (request.method === 'GET' && agentFilePreviewMatch)
    return handleFilePreview(env, ctx, decodeURIComponent(agentFilePreviewMatch[1]), request, url);
  const agentFileMatch = url.pathname.match(/^\/api\/ai-chat\/files\/([^/]+)$/);
  if (request.method === 'DELETE' && agentFileMatch)
    return handleAgentFileDelete(env, ctx, decodeURIComponent(agentFileMatch[1]), request);
  if (request.method === 'POST' && url.pathname === '/api/ai-chat/transcribe')
    return handleAgentTranscribe(env, ctx, request);
  if (url.pathname.startsWith('/api/dashboards')) return handleDashboard(env, ctx, request, url);
  // Unified App artifact (chat -> App): single dispatcher owns every
  // /api/apps* route (list/create/get/patch/delete/versions/publish/rollback).
  if (url.pathname === '/api/apps' || url.pathname.startsWith('/api/apps/')) {
    return handleApps(env, ctx, request, url);
  }
  // Knowledge files (unified registry view over agent_uploads + documents).
  if (url.pathname === '/api/knowledge/files' || url.pathname.startsWith('/api/knowledge/files/')) {
    return handleKnowledge(env, ctx, request, url);
  }
  // Workspace flattening (Batch 4): org-level folder routes only. The
  // legacy `/api/projects/:projectId/dashboard-folders` shape is gone.
  if (
    url.pathname === '/api/dashboard-folders' ||
    url.pathname.startsWith('/api/dashboard-folders/')
  ) {
    return handleDashboardFolders(env, ctx, request, url);
  }
  if (url.pathname === '/api/ai-chat/models') return agentModels(env, ctx);
  if (url.pathname === '/api/ai-chat/status') return agentStatus(env, ctx);
  if (url.pathname === '/api/data-connections')
    return handleDataConnections(env, ctx, request, url);
  const directScopeMatch = url.pathname.match(/^\/api\/data-connections\/([^/]+)\/scope$/);
  if (directScopeMatch && request.method === 'POST') {
    return handleDirectScopeChange(env, ctx, decodeURIComponent(directScopeMatch[1]), request);
  }
  const connectionUpdateMatch = url.pathname.match(/^\/api\/data-connections\/([^/]+)$/);
  if (connectionUpdateMatch && request.method === 'PATCH') {
    return updateConnectionHandler(env, ctx, decodeURIComponent(connectionUpdateMatch[1]), request);
  }
  if (connectionUpdateMatch && request.method === 'DELETE') {
    return deleteConnectionHandler(env, ctx, decodeURIComponent(connectionUpdateMatch[1]), request);
  }
  const sharedWithMatch = url.pathname.match(
    /^\/api\/permissions\/resources\/data_source\/([^/]+)\/shared-with$/
  );
  if (sharedWithMatch && request.method === 'PATCH') {
    return handleSharedWith(env, ctx, decodeURIComponent(sharedWithMatch[1]), request);
  }
  const savedQuerySharedWithMatch = url.pathname.match(
    /^\/api\/permissions\/resources\/saved_query\/([^/]+)\/shared-with$/
  );
  if (savedQuerySharedWithMatch && request.method === 'PATCH') {
    return handleSavedQuerySharedWith(
      env,
      ctx,
      decodeURIComponent(savedQuerySharedWithMatch[1]),
      request
    );
  }
  // Batch 1 (Model layer): semantic_models CRUD. Registered before the generic
  // /api/permissions/resources/semantic_model/:id/shared-with matcher below.
  if (url.pathname === '/api/models') return handleModels(env, ctx, request, url);
  const modelDependentsMatch = url.pathname.match(/^\/api\/models\/([^/]+)\/dependents$/);
  if (modelDependentsMatch && request.method === 'GET') {
    return handleModelDependents(env, ctx, request, decodeURIComponent(modelDependentsMatch[1]));
  }
  const modelMatch = url.pathname.match(/^\/api\/models\/([^/]+)$/);
  if (modelMatch) return handleModel(env, ctx, decodeURIComponent(modelMatch[1]), request);
  // Model view Phase 1: first-class relationships between semantic models.
  if (url.pathname === '/api/relationships') {
    return handleRelationships(env, ctx, request, url);
  }
  const relationshipMatch = url.pathname.match(/^\/api\/relationships\/([^/]+)$/);
  if (relationshipMatch) {
    return handleRelationship(env, ctx, decodeURIComponent(relationshipMatch[1]), request);
  }
  // Batch 2: permission-gated, row-capped DISTINCT dimension values for
  // filter dropdowns. Registered before the generic model route match.
  const modelDimensionValuesMatch = url.pathname.match(
    /^\/api\/models\/([^/]+)\/dimensions\/([^/]+)\/values$/
  );
  if (modelDimensionValuesMatch && request.method === 'GET') {
    return handleDimensionValues(
      env,
      ctx,
      decodeURIComponent(modelDimensionValuesMatch[1]),
      decodeURIComponent(modelDimensionValuesMatch[2]),
      url,
      request
    );
  }
  const modelSharedWithMatch = url.pathname.match(
    /^\/api\/permissions\/resources\/semantic_model\/([^/]+)\/shared-with$/
  );
  if (modelSharedWithMatch && request.method === 'PATCH') {
    return handleModelSharedWith(env, ctx, decodeURIComponent(modelSharedWithMatch[1]), request);
  }
  // Batch 2 (Metric layer): metrics CRUD + metric query execution.
  if (url.pathname === '/api/metrics') return handleMetrics(env, ctx, request, url);
  // Batch 1 (unified spec): direct QuerySpec execution for v2 cards/preview.
  if (url.pathname === '/api/metric-queries/run' && request.method === 'POST') {
    return handleQuerySpecRun(env, ctx, request);
  }
  const metricQueryMatch = url.pathname.match(/^\/api\/metrics\/([^/]+)\/query$/);
  if (metricQueryMatch && request.method === 'POST') {
    return handleMetricQuery(env, ctx, decodeURIComponent(metricQueryMatch[1]), request);
  }
  const metricMatch = url.pathname.match(/^\/api\/metrics\/([^/]+)$/);
  if (metricMatch) return handleMetric(env, ctx, decodeURIComponent(metricMatch[1]), request);
  // Batch SLayer (compiler-mode sidecar BFF): model discovery served from
  // ChainLake tables (permission-checked in the handlers); compilation goes
  // to the sidecar via dry_run. Registered after the metric matchers so
  // /api/slayer/* never collides with /api/metrics/*.
  if (url.pathname === '/api/slayer/models' && request.method === 'GET') {
    return handleSlayerModels(env, ctx, request);
  }
  const slayerModelMatch = url.pathname.match(/^\/api\/slayer\/models\/([^/]+)$/);
  if (slayerModelMatch && request.method === 'GET') {
    return handleSlayerModel(env, ctx, decodeURIComponent(slayerModelMatch[1]), request);
  }
  if (url.pathname === '/api/slayer/search' && request.method === 'POST') {
    return handleSlayerSearch(env, ctx, request);
  }
  if (url.pathname === '/api/slayer/query' && request.method === 'POST') {
    return handleSlayerQuery(env, ctx, request);
  }
  if (url.pathname === '/api/slayer/validate' && request.method === 'POST') {
    return handleSlayerValidate(env, ctx, request);
  }
  const dashboardSharedWithMatch = url.pathname.match(
    /^\/api\/permissions\/resources\/dashboard\/([^/]+)\/shared-with$/
  );
  if (dashboardSharedWithMatch && request.method === 'PATCH') {
    return handleDashboardSharedWith(
      env,
      ctx,
      decodeURIComponent(dashboardSharedWithMatch[1]),
      request
    );
  }
  if (request.method === 'GET' && url.pathname === '/api/connectors/popular') {
    return handlePopularConnectors(env, ctx);
  }
  if (url.pathname.startsWith('/api/connectors/')) {
    return handleConnectorProxy(
      env,
      ctx,
      request,
      '/connectors' + url.pathname.slice('/api/connectors'.length)
    );
  }
  if (request.method === 'GET' && url.pathname === '/api/home/overview')
    return handleHomeOverview(env, ctx, request);
  if (request.method === 'GET' && url.pathname === '/api/home/jump-back-in')
    return handleHomeJumpBackIn(env, ctx, request);
  if (request.method === 'GET' && url.pathname === '/api/home/activity')
    return handleHomeActivity(env, ctx, request);
  if (request.method === 'GET' && url.pathname === '/api/org/usage')
    return handleOrgUsage(env, ctx, request);
  // Batch D (Lineage graph): read-only subgraph centred on one asset. Query
  // params only (resourceType / resourceId / direction / depth), so a single
  // exact pathname match is enough — no :id to collide with.
  if (request.method === 'GET' && url.pathname === '/api/lineage')
    return handleLineage(env, ctx, request, url);
  // Unified catalog (Databricks-style namespace): read-only aggregation over
  // connections, datasets, models, metrics, and volume files. Single
  // startsWith keeps /search and /tree (and future sub-routes) together.
  if (request.method === 'GET' && url.pathname.startsWith('/api/catalog/')) {
    return handleCatalog(env, ctx, request, url);
  }
  if (url.pathname === '/api/datasets' || url.pathname.startsWith('/api/datasets/')) {
    return handleDatasets(env, ctx, request, url);
  }
  // Volume organization: folders + file placement (catalog tree grouping).
  if (
    url.pathname === '/api/volumes/folders' ||
    url.pathname.startsWith('/api/volumes/folders/') ||
    url.pathname === '/api/volumes/files/move'
  ) {
    return handleVolumes(env, ctx, request, url);
  }
  // Notebook workspace CRUD (Plan 022): the editable pipeline document.
  // Publishing still routes through /api/datasets above.
  if (url.pathname === '/api/notebooks' || url.pathname.startsWith('/api/notebooks/')) {
    return handleNotebooks(env, ctx, request, url);
  }
  if (
    url.pathname === '/api/web/fetch' ||
    url.pathname === '/api/web/ingest' ||
    url.pathname === '/api/web/sources' ||
    url.pathname === '/api/web/refresh'
  ) {
    return handleWebIngestion(env, ctx, request, url);
  }
  return failure('Gateway endpoint not found.', 404);
}
