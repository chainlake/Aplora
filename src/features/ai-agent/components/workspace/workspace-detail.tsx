'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Icons } from '@/components/icons';
import { WorkspaceThumb } from './workspace-thumb';
import { DashboardRenderer } from '../../dashboard/dashboard-renderer';
import { DashboardDSLSchema, type DashboardDSL } from '../../dashboard/dsl';
import { DashboardV2Renderer } from '../../dashboard/dashboard-v2-renderer';
import { DashboardV2Editor } from '../../dashboard/dashboard-v2-editor';
import { DashboardSpecV2Schema, type DashboardSpecV2 } from '../../dashboard/spec-v2';
import { saveDashboardDsl } from '../../dashboard/dashboard-api';
import { AppOpenCard } from '../app-summary-card';
import { PublishDialog, VersionsDialog } from './dashboard-version-dialogs';
import { getApp } from '../../api/apps';
import { GwChartCard } from '../gw-chart-card';
import type { AgentChartSpec, AgentMessage, AgentToolCall } from '../../utils/types';
import {
  getWorkspaceFilePreview,
  type WorkspaceDashboardItem,
  type WorkspaceItem,
  type WorkspaceUploadItem
} from '../../utils/workspace';
import { getDashboard } from '@/features/dashboards/api/service';
import { userFacingError } from '@/lib/user-error';
import { NativeSelect } from '@/components/ui/native-select';

export type WorkspaceDetailTarget =
  | { kind: 'dashboard'; refId: string }
  | { kind: 'chart'; id: string }
  | { kind: 'file'; id: string }
  | { kind: 'app'; appId: string }
  | { kind: 'dsl'; dsl: DashboardDSL };

function AppDetailBody({
  appId,
  fullscreen,
  onToggleFullscreen,
  onBack,
  onClose
}: {
  appId: string;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onBack: () => void;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const appQuery = useQuery({
    queryKey: ['apps', 'detail', appId],
    queryFn: () => getApp(appId),
    staleTime: 30_000
  });
  return (
    <DetailShell
      title={appQuery.data?.title ?? t('agent.untitledApp')}
      fullscreen={fullscreen}
      onToggleFullscreen={onToggleFullscreen}
      onBack={onBack}
      onClose={onClose}
      flush
    >
      {appQuery.isPending ? (
        <div className='p-3' aria-hidden>
          <Skeleton className='h-full min-h-40 w-full rounded-xl' />
        </div>
      ) : appQuery.isError || !appQuery.data ? (
        <p className='text-muted-foreground m-3 rounded-xl border border-border bg-card p-4 text-center text-sm'>
          {t('agent.appVersionsFailed')}
        </p>
      ) : (
        <AppOpenCard spec={appQuery.data.spec} appId={appQuery.data.id} fill />
      )}
    </DetailShell>
  );
}

function findToolCall(
  messages: AgentMessage[],
  callId: string
): { call: AgentToolCall; message: AgentMessage } | null {
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) {
      if (
        call.id === callId &&
        (call.name === 'render_dashboard' ||
          call.name === 'compose_dashboard' ||
          call.name === 'create_dashboard_from_spec')
      ) {
        return { call, message };
      }
    }
  }
  return null;
}

function resolveDashboardDsl(
  messages: AgentMessage[],
  refId: string
): { dsl: DashboardDSL | null; truncated: boolean } {
  const callId = refId.startsWith('tool:') ? refId.slice('tool:'.length) : null;
  if (!callId) return { dsl: null, truncated: false };
  const found = findToolCall(messages, callId);
  if (!found) return { dsl: null, truncated: false };
  const raw =
    (found.call.result as { dsl?: unknown } | undefined)?.dsl ??
    (found.call.args as { dsl?: unknown } | undefined)?.dsl;
  const parsed = DashboardDSLSchema.safeParse(raw);
  const truncated =
    (found.call.result as { dslTruncated?: unknown } | undefined)?.dslTruncated === true;
  return { dsl: parsed.success ? parsed.data : null, truncated };
}

function resolveLegacyCharts(messages: AgentMessage[], refId: string): AgentChartSpec[] {
  const callId = refId.startsWith('tool:') ? refId.slice('tool:'.length) : null;
  if (!callId) return [];
  const found = findToolCall(messages, callId);
  return found?.message.chartSpecs ?? [];
}

function DetailShell({
  title,
  subtitle,
  switcher,
  fullscreen,
  onToggleFullscreen,
  onBack,
  onClose,
  flush = false,
  children
}: {
  title: string;
  subtitle?: string | null;
  switcher?: React.ReactNode;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onBack: () => void;
  /** Closes the whole panel (X button); omitted detail views keep only Back. */
  onClose?: () => void;
  /** Children own the full body (no padding, no scroll): used by the app view. */
  flush?: boolean;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div className='flex h-full min-h-0 flex-col'>
      <div className='flex h-10 shrink-0 items-center gap-1.5 border-b border-border/60 px-2'>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type='button'
                aria-label={t('workspace.back')}
                onClick={onBack}
                className='hover:bg-accent text-muted-foreground hover:text-foreground flex size-7 cursor-pointer items-center justify-center rounded-md'
              >
                <Icons.chevronLeft className='size-4' />
              </button>
            }
          >
            {t('workspace.back')}
          </TooltipTrigger>
          <TooltipContent side='bottom'>{t('workspace.back')}</TooltipContent>
        </Tooltip>
        <span className='min-w-0 flex-1 truncate text-sm font-semibold' title={title}>
          {title}
        </span>
        {switcher}
        {onToggleFullscreen && (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type='button'
                  aria-label={
                    fullscreen ? t('workspace.exitFullscreen') : t('workspace.expandDashboard')
                  }
                  aria-pressed={fullscreen ? 'true' : undefined}
                  onClick={onToggleFullscreen}
                  className='hover:bg-accent text-muted-foreground hover:text-foreground flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md'
                >
                  {fullscreen ? (
                    <Icons.minimize className='size-4' />
                  ) : (
                    <Icons.maximize className='size-4' />
                  )}
                </button>
              }
            >
              {fullscreen ? t('workspace.exitFullscreen') : t('workspace.expandDashboard')}
            </TooltipTrigger>
            <TooltipContent side='bottom'>
              {fullscreen ? t('workspace.exitFullscreen') : t('workspace.expandDashboard')}
            </TooltipContent>
          </Tooltip>
        )}
        {subtitle ? (
          <span className='text-muted-foreground hidden shrink-0 text-xs sm:block'>{subtitle}</span>
        ) : null}
        {onClose && (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type='button'
                  aria-label={t('common.close')}
                  onClick={onClose}
                  className='hover:bg-accent text-muted-foreground hover:text-foreground flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md'
                >
                  <Icons.close className='size-4' />
                </button>
              }
            >
              {t('common.close')}
            </TooltipTrigger>
            <TooltipContent side='bottom'>{t('common.close')}</TooltipContent>
          </Tooltip>
        )}
      </div>
      {flush ? (
        <div className='flex min-h-0 flex-1 flex-col overflow-hidden'>{children}</div>
      ) : (
        <div className='min-h-0 flex-1 overflow-y-auto p-3'>{children}</div>
      )}
    </div>
  );
}

function DashboardDetailBody({
  item,
  workspaceId,
  dashboardId,
  canMutate,
  dsl: boardDsl,
  truncated,
  onBack
}: {
  item: WorkspaceDashboardItem | null;
  workspaceId: string;
  /** Persisted dashboard id (enables v2 server-side filtering). */
  dashboardId?: string | null;
  /** Server-computed edit gate (detail `canMutate`). Undefined for inline
   * drafts and pre-Batch-4 responses — treated as unknown, not as false. */
  canMutate?: boolean;
  dsl: DashboardDSL | DashboardSpecV2 | null;
  truncated?: boolean;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [saving, setSaving] = React.useState(false);
  // Batch 3b: edit mode for persisted v2 boards (inline drafts have no id
  // to PATCH, so they stay read-only here).
  const [editing, setEditing] = React.useState(false);
  // Batch 4: publish / version history dialogs.
  const [publishOpen, setPublishOpen] = React.useState(false);
  const [versionsOpen, setVersionsOpen] = React.useState(false);
  const dsl = boardDsl;
  const title = item?.title ?? dsl?.title ?? t('workspace.untitledDashboard');
  const isV2 = dsl !== null && (dsl as { version?: unknown }).version === 2;
  const canEdit = isV2 && Boolean(dashboardId) && canMutate !== false;

  const handleSave = async () => {
    if (!dsl || saving || isV2) return;
    setSaving(true);
    try {
      const result = await saveDashboardDsl(dsl);
      if (result.ok) toast.success(t('dashboard.saveSuccess'));
      else toast.error(t('dashboard.saveFailed'));
    } catch {
      toast.error(t('dashboard.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  // Batch 4: refresh the stored board after publish/rollback so the
  // read-only view (and the editor's next open) shows the new state.
  // Declared before the early return below (hooks cannot be conditional).
  const refreshDetail = React.useCallback(() => {
    if (!dashboardId) return;
    void queryClient.invalidateQueries({
      queryKey: ['dashboards', 'detail', workspaceId, dashboardId]
    });
    void queryClient.invalidateQueries({
      queryKey: ['dashboards', 'versions', workspaceId, dashboardId]
    });
  }, [queryClient, workspaceId, dashboardId]);

  if (!dsl) {
    return (
      <div className='flex flex-col items-center gap-2 py-10 text-center'>
        <p className='text-muted-foreground max-w-60 text-sm'>
          {t('workspace.dashboardUnavailable')}
        </p>
        <Button
          type='button'
          size='sm'
          variant='outline'
          className='mt-1 h-7 px-2.5 text-xs'
          onClick={onBack}
        >
          <Icons.chevronLeft className='size-3.5' />
          {t('workspace.backToList')}
        </Button>
      </div>
    );
  }
  return (
    // Fixed board width: 976px outer, 920px content with 28px side gutters.
    <div className='mx-auto w-full max-w-[976px]'>
      <div className='mb-3 flex items-center justify-end gap-1.5'>
        <span className='text-muted-foreground mr-auto truncate text-xs'>{title}</span>
        {canEdit && !editing ? (
          <>
            <Button
              type='button'
              size='sm'
              variant='outline'
              className='h-7 gap-1.5 px-2.5 text-xs'
              onClick={() => setVersionsOpen(true)}
            >
              <Icons.history className='size-3.5' />
              {t('dashboard.versions')}
            </Button>
            <Button
              type='button'
              size='sm'
              variant='outline'
              className='h-7 gap-1.5 px-2.5 text-xs'
              onClick={() => setPublishOpen(true)}
            >
              <Icons.upload className='size-3.5' />
              {t('dashboard.publish')}
            </Button>
            <Button
              type='button'
              size='sm'
              variant='outline'
              className='h-7 gap-1.5 px-2.5 text-xs'
              onClick={() => setEditing(true)}
            >
              <Icons.edit className='size-3.5' />
              {t('dashboard.editDashboard')}
            </Button>
          </>
        ) : null}
        {/* v2 boards are already persisted server-side; re-saving a v2 spec
            through the v1 DSL endpoint would fail validation, so the button
            only shows for live (unsaved) v1 drafts. */}
        {!isV2 && (
          <Button
            type='button'
            size='sm'
            className='h-7 gap-1.5 px-2.5 text-xs'
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? (
              <Icons.spinner className='size-3.5 animate-spin' />
            ) : (
              <Icons.save className='size-3.5' />
            )}
            {t('dashboard.saveDashboard')}
          </Button>
        )}
      </div>
      {truncated ? (
        <p className='text-muted-foreground mb-3 rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs leading-relaxed'>
          {t('workspace.dslTruncatedHint')}
        </p>
      ) : null}
      {/* Canvas wash (existing muted token only): the board reads as one
          composed surface while cards stay bg-card above it. */}
      <div className='bg-muted/60 rounded-xl px-7 py-4'>
        {isV2 && dsl ? (
          editing && dashboardId ? (
            <DashboardV2Editor
              initial={dsl as DashboardSpecV2}
              workspaceId={workspaceId}
              dashboardId={dashboardId}
              onSaved={() => {
                // Refetch the stored board so the read-only view shows the
                // saved spec when the user exits edit mode.
                refreshDetail();
              }}
              onExit={() => setEditing(false)}
            />
          ) : (
            <DashboardV2Renderer
              spec={dsl as DashboardSpecV2}
              workspaceId={workspaceId}
              dashboardId={dashboardId ?? undefined}
              showTitle={false}
            />
          )
        ) : (
          <DashboardRenderer dsl={dsl as DashboardDSL} showTitle={false} />
        )}
      </div>
      {canEdit && dashboardId ? (
        <>
          <PublishDialog
            open={publishOpen}
            onOpenChange={setPublishOpen}
            dashboardId={dashboardId}
            onPublished={refreshDetail}
          />
          <VersionsDialog
            open={versionsOpen}
            onOpenChange={setVersionsOpen}
            workspaceId={workspaceId}
            dashboardId={dashboardId}
            onChanged={() => {
              // Rollback rewrites the draft server-side: leave edit mode so
              // a stale open editor cannot overwrite it, then refresh.
              setEditing(false);
              refreshDetail();
            }}
          />
        </>
      ) : null}
    </div>
  );
}

function LegacyChartsDetail({
  charts,
  workspaceId,
  onBack
}: {
  charts: AgentChartSpec[];
  workspaceId: string;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  if (charts.length === 0) {
    return (
      <div className='flex flex-col items-center gap-2 py-10 text-center'>
        <p className='text-muted-foreground max-w-60 text-sm'>
          {t('workspace.dashboardUnavailable')}
        </p>
        <Button
          type='button'
          size='sm'
          variant='outline'
          className='mt-1 h-7 px-2.5 text-xs'
          onClick={onBack}
        >
          <Icons.chevronLeft className='size-3.5' />
          {t('workspace.backToList')}
        </Button>
      </div>
    );
  }
  return (
    <div
      className='grid gap-3'
      style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))' }}
    >
      {charts.map((spec, index) => (
        <GwChartCard
          key={spec.id ?? `${spec.title ?? 'chart'}-${index}`}
          spec={spec}
          workspaceId={workspaceId}
          showSaveAction={false}
        />
      ))}
    </div>
  );
}

function DashboardDetail({
  workspaceId,
  item,
  siblings,
  dsl: dslProp,
  messages,
  fullscreen,
  onToggleFullscreen,
  onBack,
  onSelectDashboard
}: {
  workspaceId: string;
  item: WorkspaceDashboardItem | null;
  siblings: WorkspaceDashboardItem[];
  dsl: DashboardDSL | null;
  messages: AgentMessage[];
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onBack: () => void;
  onSelectDashboard: (refId: string) => void;
}) {
  const { t } = useTranslation();
  const refId = item?.refId;
  // Persisted board: fetch DSL by id. Inline board: resolve from the
  // thread's messages (same source the canvas rendered from).
  const persistedId = item?.dashboardId ?? null;
  const persistedQuery = useQuery({
    queryKey: ['dashboards', 'detail', workspaceId, persistedId],
    queryFn: () => getDashboard(persistedId!),
    enabled: !!persistedId,
    staleTime: 60 * 1000
  });
  const persistedDsl = React.useMemo(() => {
    const raw = (persistedQuery.data as { dsl?: unknown } | undefined)?.dsl;
    if (!raw) return null;
    // Stored boards are v2 since Batch 1 (server converts on save); v1 is
    // kept for boards persisted before the cutover. Version field decides.
    const v2 = DashboardSpecV2Schema.safeParse(raw);
    if (v2.success) return v2.data;
    const parsed = DashboardDSLSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }, [persistedQuery.data]);
  const messageResolved = React.useMemo(
    () => (refId ? resolveDashboardDsl(messages, refId) : { dsl: null, truncated: false }),
    [messages, refId]
  );
  // Persisted boards win; the inline thread copy is the fallback when the
  // stored board can't be fetched (deleted/expired row, permission drift,
  // or a v1/v2 shape the detail query didn't return). Previously the
  // inline copy was skipped entirely for persisted items, so any detail
  // fetch failure surfaced as "can no longer be rendered" even though the
  // conversation rendered the very same board fine.
  const dsl = dslProp ?? persistedDsl ?? messageResolved.dsl;
  const truncated = !dslProp && !persistedDsl && messageResolved.truncated;
  const legacyCharts = React.useMemo(
    () =>
      refId && !persistedId && !messageResolved.dsl ? resolveLegacyCharts(messages, refId) : [],
    [messages, refId, persistedId, messageResolved]
  );
  const title = item?.title ?? dsl?.title ?? t('workspace.untitledDashboard');
  const subtitle =
    item && item.chartCount > 0 ? t('workspace.dashboardMeta', { count: item.chartCount }) : null;
  const switcher =
    siblings.length >= 2 && refId ? (
      <label className='flex max-w-44 shrink-0 items-center gap-1 text-xs text-muted-foreground'>
        <span className='sr-only'>{t('workspace.switchDashboard')}</span>
        <NativeSelect
          aria-label={t('workspace.switchDashboard')}
          value={refId}
          onChange={(event) => onSelectDashboard(event.target.value)}
          className='h-7 w-full cursor-pointer truncate rounded-md border border-border bg-background px-1.5 text-xs outline-none focus-visible:ring-[2px] focus-visible:ring-ring/30'
        >
          {siblings.map((s) => (
            <option key={s.refId} value={s.refId}>
              {s.title || t('workspace.untitledDashboard')}
            </option>
          ))}
        </NativeSelect>
      </label>
    ) : undefined;

  return (
    <DetailShell
      title={title}
      subtitle={subtitle}
      switcher={switcher}
      fullscreen={fullscreen}
      onToggleFullscreen={onToggleFullscreen}
      onBack={onBack}
    >
      {persistedId && persistedQuery.isLoading ? (
        <div className='flex flex-col gap-3'>
          <Skeleton className='h-64 w-full' />
        </div>
      ) : dsl ? (
        <DashboardDetailBody
          item={item}
          workspaceId={workspaceId}
          dashboardId={persistedId}
          canMutate={(persistedQuery.data as { canMutate?: boolean } | undefined)?.canMutate}
          dsl={dsl}
          truncated={truncated}
          onBack={onBack}
        />
      ) : (
        <LegacyChartsDetail charts={legacyCharts} workspaceId={workspaceId} onBack={onBack} />
      )}
    </DetailShell>
  );
}

function ChartDetail({
  title,
  chartType,
  onBack
}: {
  title: string;
  chartType: string;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  return (
    <DetailShell title={title} subtitle={chartType} onBack={onBack}>
      <p className='text-muted-foreground rounded-xl border border-border bg-card p-4 text-center text-sm'>
        {t('workspace.chartDetailHint')}
      </p>
    </DetailShell>
  );
}

function FilePreviewBody({ item }: { item: WorkspaceUploadItem }) {
  const { t } = useTranslation();
  const sheetNames = React.useMemo(() => item.sheets.map((s) => s.name).filter(Boolean), [item]);
  const [sheet, setSheet] = React.useState<string | null>(null);
  const [offset, setOffset] = React.useState(0);
  const previewQuery = useQuery({
    queryKey: ['workspace', 'preview', item.refId, sheet, offset],
    queryFn: () =>
      getWorkspaceFilePreview(item.refId, {
        ...(sheet ? { sheet } : {}),
        limit: 50,
        ...(offset ? { offset } : {})
      }),
    staleTime: 60 * 1000
  });
  const preview = previewQuery.data;

  React.useEffect(() => {
    setSheet(null);
    setOffset(0);
  }, [item.refId]);

  if (previewQuery.isLoading) {
    return (
      <div className='flex flex-col gap-2'>
        <Skeleton className='h-64 w-full' />
      </div>
    );
  }
  if (previewQuery.isError || !preview) {
    return (
      <div className='flex flex-col items-center gap-2 py-10 text-center'>
        <p className='text-destructive text-sm'>
          {userFacingError(previewQuery.error, t('workspace.previewFailed'))}
        </p>
        <Button
          type='button'
          size='sm'
          variant='outline'
          onClick={() => void previewQuery.refetch()}
        >
          {t('workspace.retry')}
        </Button>
      </div>
    );
  }
  if (item.kind === 'image') {
    return (
      <WorkspaceThumb
        fileId={item.refId}
        alt={item.name}
        className='max-h-full w-full rounded-xl object-contain'
      />
    );
  }
  if (item.kind === 'table') {
    const columns: string[] = Array.isArray(preview.columns) ? preview.columns.map(String) : [];
    const rows = (Array.isArray(preview.rows) ? preview.rows : []) as unknown[][];
    return (
      <div className='flex min-h-0 flex-col gap-2'>
        {sheetNames.length > 1 && (
          <div className='flex flex-wrap gap-1.5'>
            {sheetNames.map((name) => (
              <Button
                key={name}
                type='button'
                size='sm'
                variant={
                  sheet === name || (!sheet && name === sheetNames[0]) ? 'default' : 'outline'
                }
                className='h-7 text-xs'
                onClick={() => {
                  setSheet(name);
                  setOffset(0);
                }}
              >
                {name}
              </Button>
            ))}
          </div>
        )}
        <div className='overflow-auto rounded-xl border border-border'>
          <table className='w-full border-collapse text-xs'>
            <thead className='bg-muted/60 sticky top-0'>
              <tr>
                {columns.map((column) => (
                  <th
                    key={column}
                    className='border-b border-border px-2 py-1.5 text-left text-sm font-medium uppercase'
                  >
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={index} className='border-b border-border/40 last:border-0'>
                  {columns.map((column, columnIndex) => (
                    <td key={column} className='max-w-48 truncate px-2 py-1.5 tabular-nums'>
                      {String(
                        Array.isArray(row)
                          ? (row[columnIndex] ?? '')
                          : ((row as Record<string, unknown>)[column] ?? '')
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className='text-muted-foreground flex items-center justify-between text-xs'>
          <span>
            {typeof preview.totalRows === 'number'
              ? t('workspace.previewRowsNote', {
                  count: offset + rows.length,
                  total: preview.totalRows
                })
              : null}
            {preview.truncated ? ` · ${t('workspace.previewTruncated')}` : null}
          </span>
          <span className='flex gap-1'>
            <Button
              type='button'
              size='sm'
              variant='ghost'
              className='h-7 px-2 text-xs'
              disabled={offset === 0 || previewQuery.isFetching}
              onClick={() => setOffset((value) => Math.max(0, value - 50))}
            >
              ←
            </Button>
            <Button
              type='button'
              size='sm'
              variant='ghost'
              className='h-7 px-2 text-xs'
              disabled={!preview.truncated || previewQuery.isFetching}
              onClick={() => setOffset((value) => value + 50)}
            >
              →
            </Button>
          </span>
        </div>
      </div>
    );
  }
  if (item.kind === 'document') {
    if (typeof preview.text === 'string' && preview.text) {
      return (
        <pre className='bg-card max-h-full overflow-auto rounded-xl border border-border p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap'>
          {preview.text}
          {preview.truncated ? `\n…${t('workspace.previewTruncated')}` : null}
        </pre>
      );
    }
    if (preview.previewUrl) {
      return (
        <iframe
          title={item.name}
          src={preview.previewUrl}
          sandbox='allow-same-origin'
          className='bg-card h-[60vh] w-full rounded-xl border border-border'
        />
      );
    }
    return (
      <p className='text-muted-foreground rounded-xl border border-border bg-card p-4 text-center text-sm'>
        {preview.note ?? t('workspace.previewUnavailable')}
      </p>
    );
  }
  return (
    <p className='text-muted-foreground rounded-xl border border-border bg-card p-4 text-center text-sm'>
      {t('workspace.previewUnsupported')}
    </p>
  );
}

export function WorkspaceDetail({
  workspaceId,
  items,
  messages,
  detail,
  fullscreen,
  onToggleFullscreen,
  onBack,
  onClose,
  onSelectDashboard
}: {
  workspaceId: string;
  items: WorkspaceItem[];
  messages: AgentMessage[];
  detail: WorkspaceDetailTarget;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onBack: () => void;
  onClose?: () => void;
  onSelectDashboard: (refId: string) => void;
}): React.ReactElement {
  const { t } = useTranslation();
  if (detail.kind === 'dsl') {
    // Transient board opened from the conversation flow (inline card or
    // summary card): same shell as persisted boards — back button,
    // fullscreen toggle, and its own scroll container.
    return (
      <DetailShell
        title={detail.dsl.title || t('workspace.untitledDashboard')}
        fullscreen={fullscreen}
        onToggleFullscreen={onToggleFullscreen}
        onBack={onBack}
      >
        <DashboardDetailBody
          item={null}
          workspaceId={workspaceId}
          dsl={detail.dsl}
          onBack={onBack}
        />
      </DetailShell>
    );
  }
  if (detail.kind === 'dashboard') {
    const item = items.find(
      (entry): entry is Extract<WorkspaceItem, { itemType: 'dashboard' }> =>
        entry.itemType === 'dashboard' && entry.refId === detail.refId
    );
    if (!item) {
      return (
        <DetailShell title={detail.refId} onBack={onBack}>
          <LegacyChartsDetail charts={[]} workspaceId={workspaceId} onBack={onBack} />
        </DetailShell>
      );
    }
    // Unresolvable items never reach the list (gateway hides invalid
    // results); this is the stale-open fallback (removed mid-view).
    const siblings = items.filter(
      (entry): entry is Extract<WorkspaceItem, { itemType: 'dashboard' }> =>
        entry.itemType === 'dashboard'
    );
    return (
      <DashboardDetail
        workspaceId={workspaceId}
        item={item}
        siblings={siblings}
        dsl={null}
        messages={messages}
        fullscreen={fullscreen}
        onToggleFullscreen={onToggleFullscreen}
        onBack={onBack}
        onSelectDashboard={onSelectDashboard}
      />
    );
  }
  if (detail.kind === 'app') {
    return (
      <AppDetailBody
        appId={detail.appId}
        fullscreen={fullscreen}
        onToggleFullscreen={onToggleFullscreen}
        onBack={onBack}
        onClose={onClose}
      />
    );
  }
  if (detail.kind === 'chart') {
    const item = items.find(
      (entry): entry is Extract<WorkspaceItem, { itemType: 'chart' }> =>
        entry.itemType === 'chart' && entry.id === detail.id
    );
    return (
      <ChartDetail
        title={item?.title ?? detail.id}
        chartType={item?.chartType ?? ''}
        onBack={onBack}
      />
    );
  }
  const item = items.find((entry) => entry.id === detail.id);
  if (!item || item.itemType !== 'upload') {
    return (
      <DetailShell title={detail.id} onBack={onBack}>
        <p className='text-muted-foreground rounded-xl border border-border bg-card p-4 text-center text-sm'>
          —
        </p>
      </DetailShell>
    );
  }
  return (
    <DetailShell
      title={item.name}
      subtitle={
        [item.mime, item.sizeBytes > 0 ? `${(item.sizeBytes / 1024).toFixed(1)} KB` : null]
          .filter(Boolean)
          .join(' · ') || null
      }
      onBack={onBack}
    >
      <FilePreviewBody item={item} />
    </DetailShell>
  );
}
