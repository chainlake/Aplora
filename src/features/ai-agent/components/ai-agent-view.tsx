'use client';

// Icon exception: assistant-ui fork, see DESIGN §2.4

// AI Agent workspace (assistant-ui conversation chrome).
//
// Threads, streaming SSE, models, attachments and shares all come from the
// Gateway backend. The message list / composer / thread list render through
// assistant-ui via `useGatewayRuntime`; business panels — trace, canvas,
// share dialog — are the existing components fed from the aui message state.

import * as React from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { AssistantRuntimeProvider, AuiConfig, AuiProvider, useAui } from '@assistant-ui/react';
import { Thread } from '@/components/assistant-ui/elements/thread.aui';
import { ComposerContextMeter } from '@/components/assistant-ui/elements/composer-context-meter.aui';
import { TooltipIconButton } from '@/components/assistant-ui/elements/tooltip-icon-button';
import { PlusIcon } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';
import { useResizablePanel } from '@/lib/use-resizable-panel';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { AiAgentShareDialog } from './ai-agent-share-dialog';
import { WorkspacePanel, type WorkspaceDetailTarget } from './workspace/workspace-panel';
import { MentionProvider } from './mention/mention-context';
import { ComposerContextMenu } from './mention/composer-context-menu';
import { ComposerMentionTrigger } from './mention/composer-mention-trigger';
import { InlineTraceContext, type InlineTraceRound } from './inline-trace-context';
import { ChartPartProjectProvider } from '../aui/chart-part';
import { threadWorkspaceQueryOptions, workspaceKeys, type WorkspaceItem } from '../utils/workspace';
import { formatTokenCount } from '../utils/format-tokens';
import { DashboardOpenProvider } from '../dashboard/dashboard-open-context';
import { AppOpenProvider } from './app-summary-card';
import { AuiModelSelector } from '../aui/model-selector';
import { AttachmentVisionHint } from '../aui/attachment-vision-hint';
import { useModelVariant } from '../aui/model-variant';
import { useGatewayThreadList } from '../aui/thread-list';
import { requestComposerFocus } from '@/components/assistant-ui/elements/composer-focus';
import { useGatewayRuntime } from '../aui/use-gateway-runtime';
import { useTypedTranslation } from '../utils/typed-i18n';
import { OFFICIAL_RUNTIME_ENABLED } from '../aui/use-official-runtime';
import { useWelcomeGreeting } from '../aui/use-welcome-greeting';
import { lastAgentNav, markAgentNav, useAgentSessionStore } from '../utils/agent-session-store';
import { useSharedRuntime } from './agent-runtime-host';
import { agentRuntimeApi, useAgentRuntimeStore } from '../utils/agent-runtime-store';
import { createModelOptions } from '../utils/helpers';
import {
  agentModelsQueryOptions,
  agentSessionUsageQueryOptions,
  agentStatusQueryOptions,
  agentThreadPageQueryOptions
} from '../utils/queries';
import type { AgentMessage } from '../utils/types';

/** Minimum width of both workspace panels (Files list and detail views). */
const WORKSPACE_MIN_WIDTH = 480;

function AuiAgentWorkspace({
  workspaceId,
  threadId,
  isWelcome,
  welcomeTitle,
  messages,
  isRunning,
  retryRound,
  model,
  modelOptions,
  modelVariant,
  modelsLoading,
  onModelChange,
  workspaceOpen,
  onToggleWorkspace,
  workspaceWidth,
  onBeginWorkspaceResize,
  threadTitle,
  historyCollapsed,
  onToggleHistory,
  onNewChat
}: {
  workspaceId: string;
  threadId: string | null;
  isWelcome: boolean;
  welcomeTitle: string;
  messages: AgentMessage[];
  isRunning: boolean;
  retryRound: (userMessageId: string) => void;
  model: string;
  modelOptions: ReturnType<typeof createModelOptions>;
  modelVariant: ReturnType<typeof useModelVariant>;
  modelsLoading: boolean;
  onModelChange: (value: string) => void;
  workspaceOpen: boolean;
  onToggleWorkspace: () => void;
  workspaceWidth: number;
  onBeginWorkspaceResize: () => void;
  /** Active thread title for the header row (null on welcome). */
  threadTitle: string | null;
  /** Chats history rail state: the reopen entry lives in this header. */
  historyCollapsed: boolean;
  onToggleHistory: () => void;
  onNewChat: () => void;
}) {
  const { t } = useTypedTranslation();
  const aui = useAui();

  const config = React.useMemo(() => AuiConfig({}), []);

  // Workspace detail selection (dashboard/file/transient DSL). Cleared on
  // thread switch; the list itself is server-driven (GET workspace).
  const [workspaceDetail, setWorkspaceDetail] = React.useState<WorkspaceDetailTarget | null>(null);
  // Dashboard fullscreen: the panel overlays the whole content area
  // (conversation included) and the board gets full width. Cleared on
  // thread switch and whenever the detail closes.
  const [detailFullscreen, setDetailFullscreen] = React.useState(false);
  React.useEffect(() => {
    setWorkspaceDetail(null);
    setDetailFullscreen(false);
  }, [threadId]);

  const usageQuery = useQuery({
    ...agentSessionUsageQueryOptions(workspaceId, threadId ?? ''),
    enabled: Boolean(threadId),
    refetchInterval: isRunning ? 1500 : false
  });
  // Apps toolbar: one entry per app, deduped by appId. Chart/dashboard/custom
  // are internal kinds of the same App artifact, never separate entries.
  const workspaceQuery = useQuery({
    ...threadWorkspaceQueryOptions(workspaceId, threadId),
    enabled: Boolean(threadId)
  });
  const apps = React.useMemo(
    () =>
      (workspaceQuery.data ?? []).filter(
        (item, index, all): item is Extract<WorkspaceItem, { itemType: 'app' }> => {
          if (item.itemType !== 'app') return false;
          return (
            all.findIndex((other) => other.itemType === 'app' && other.appId === item.appId) ===
            index
          );
        }
      ),
    [workspaceQuery.data]
  );
  const usage = usageQuery.data;

  // 面板全屏态：absolute 覆盖整个内容区（含对话区）。resize handle 在
  // 全屏时禁用，退出全屏/关闭详情/切换会话时回到普通宽度。

  const handleToggleWorkspace = React.useCallback(() => {
    onToggleWorkspace();
  }, [onToggleWorkspace]);

  const toggleDetailFullscreen = React.useCallback(() => {
    setDetailFullscreen((current) => !current);
  }, []);

  const handleCloseDetail = React.useCallback(() => {
    setWorkspaceDetail(null);
    setDetailFullscreen(false);
  }, []);

  // Files button = the 400px Files list, like Claude: opening from closed,
  // or stepping back out of a detail page; only a list view toggles shut.
  const handleFilesButton = React.useCallback(() => {
    if (!workspaceOpen) {
      setWorkspaceDetail(null);
      setDetailFullscreen(false);
      onToggleWorkspace();
    } else if (workspaceDetail) {
      handleCloseDetail();
    } else {
      onToggleWorkspace();
    }
  }, [workspaceOpen, workspaceDetail, onToggleWorkspace, handleCloseDetail]);

  const openDetail = React.useCallback((target: WorkspaceDetailTarget) => {
    setWorkspaceDetail(target);
  }, []);

  // Per-round lookup for the inline trace + summary cards (backward scan
  // pairing each assistant message with its triggering user message).
  const rounds = React.useMemo(() => {
    const map = new Map<string, InlineTraceRound>();
    let lastAssistantIndex = -1;
    for (let index = 0; index < messages.length; index += 1) {
      if (messages[index].role === 'assistant') lastAssistantIndex = index;
    }
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index];
      if (message.role !== 'assistant') continue;
      if ((message.toolCalls ?? []).length === 0 && (message.thinking ?? []).length === 0) continue;
      let userMessageId: string | null = null;
      for (let prev = index - 1; prev >= 0; prev -= 1) {
        if (messages[prev].role === 'user') {
          userMessageId = messages[prev].id;
          break;
        }
      }
      map.set(message.id, {
        assistantId: message.id,
        userMessageId,
        toolCalls: message.toolCalls ?? [],
        thinking: message.thinking ?? [],
        isStreaming: isRunning && index === lastAssistantIndex
      });
    }
    return map;
  }, [messages, isRunning]);

  const traceContextValue = React.useMemo(
    () => ({
      workspaceId,
      getRound: (assistantId: string) => rounds.get(assistantId),
      onOpenDashboard: (toolCallId: string) => {
        if (!workspaceOpen) onToggleWorkspace();
        openDetail({ kind: 'dashboard', refId: `tool:${toolCallId}` });
      },
      onRetryRound: (userMessageId: string) => retryRound(userMessageId)
    }),
    [workspaceId, rounds, workspaceOpen, onToggleWorkspace, retryRound, openDetail]
  );

  // Files list is a fixed 480px Claude-style rail; dragging only applies
  // while a detail page (dashboard/file) is open, so boards can be given
  // more room. Fullscreen overlays the whole content area instead.
  const panelWidth = workspaceDetail ? workspaceWidth : WORKSPACE_MIN_WIDTH;
  const showResizeHandle = workspaceOpen && workspaceDetail !== null && !detailFullscreen;
  // Dragging writes width on every pointermove — the open/close transition
  // below must stay off while dragging or the panel rubber-bands behind
  // the cursor (same reason the history rail bypasses its transition).
  const [panelResizing, setPanelResizing] = React.useState(false);
  React.useEffect(() => {
    if (!panelResizing) return;
    const onPointerUp = () => setPanelResizing(false);
    window.addEventListener('pointerup', onPointerUp);
    return () => window.removeEventListener('pointerup', onPointerUp);
  }, [panelResizing]);

  return (
    <AuiProvider extends={aui} config={config}>
      {/* relative：全屏态面板 absolute inset-0 以此行为定位上下文 */}
      <div className='relative flex h-full min-h-0'>
        <div className='relative flex min-w-0 flex-1 flex-col'>
          {/* Thread header: history reopen (when Chats is collapsed) and the
              title on the left; Apps + Usage on the right. Apps also toggles
              the context rail (it replaced the old separate Files button).
              Was the App header's HeaderActions slot; the header is gone, so
              the thread owns its own 40px row. Share moved to each row's
              "..." menu (see onShare below). Keyed on threadId (via
              isWelcome) so the buttons unmount in the same frame as the
              navigation instead of trailing messages-clear. When no thread is
              open yet the welcome state stays clean. */}
          {!isWelcome && (
            <>
              <div className='relative z-10 flex h-10 shrink-0 items-center gap-1 bg-card px-3'>
                {/* Collapsed Chats history: reopen entry lives here, in the
                    conversation header row. It used to float at top-3/left-3
                    underneath this same header (same z-index, header painted
                    later), so it disappeared as soon as a thread loaded. */}
                {historyCollapsed && (
                  <>
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type='button'
                            aria-label={t('agentV2.toggleHistory')}
                            title={t('agentV2.toggleHistory')}
                            onClick={onToggleHistory}
                            className='hover:bg-sidebar-hover hover:text-sidebar-accent-foreground flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors'
                          />
                        }
                      >
                        <Icons.chevronRight className='size-4' />
                      </TooltipTrigger>
                      <TooltipContent side='bottom'>{t('agentV2.toggleHistory')}</TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type='button'
                            aria-label={t('agentV2.newChat')}
                            title={t('agentV2.newChat')}
                            onClick={onNewChat}
                            className='hover:bg-sidebar-hover hover:text-sidebar-accent-foreground flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors'
                          />
                        }
                      >
                        <PlusIcon className='size-4' />
                      </TooltipTrigger>
                      <TooltipContent side='bottom'>{t('agentV2.newChat')}</TooltipContent>
                    </Tooltip>
                  </>
                )}
                <span className='text-body min-w-0 flex-1 truncate font-medium text-card-foreground'>
                  {threadTitle ?? t('sidebar.newAgentChat')}
                </span>
                {/* Apps = the context rail toggle (formerly the separate
                    Files button). The rail lists this thread's apps and
                    context; there is no dropdown here. */}
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type='button'
                        aria-label={
                          workspaceOpen ? t('agentV2.hideContext') : t('agentV2.showContext')
                        }
                        title={workspaceOpen ? t('agentV2.hideContext') : t('agentV2.showContext')}
                        data-active={workspaceOpen ? 'true' : undefined}
                        onClick={handleFilesButton}
                        className='hover:bg-sidebar-hover hover:text-sidebar-accent-foreground data-[active=true]:bg-sidebar-active data-[active=true]:text-sidebar-active-foreground flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground transition-colors'
                      />
                    }
                  >
                    <Icons.gridView className='size-4' />
                    <span>{t('agent.appsButton')}</span>
                    {apps.length > 0 && (
                      <span className='bg-muted text-foreground min-w-4 rounded-full px-1 text-center text-xs tabular-nums'>
                        {apps.length}
                      </span>
                    )}
                  </TooltipTrigger>
                  <TooltipContent side='bottom'>
                    {workspaceOpen ? t('agentV2.hideContext') : t('agentV2.showContext')}
                  </TooltipContent>
                </Tooltip>
                {/* Usage: token totals for the thread (astonish parity). */}
                <Popover>
                  <PopoverTrigger
                    render={
                      <button
                        type='button'
                        aria-label={t('agent.usageButton')}
                        title={t('agent.usageButton')}
                        className='hover:bg-sidebar-hover flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground'
                      />
                    }
                  >
                    <Icons.bolt className='size-4' />
                    <span>{t('agent.usageButton')}</span>
                    <span className='tabular-nums'>
                      {formatTokenCount(usage?.totalTokens ?? 0)}
                    </span>
                  </PopoverTrigger>
                  <PopoverContent align='end' side='bottom' className='w-56 p-3'>
                    <p className='mb-2 text-xs font-semibold'>{t('agent.usageTitle')}</p>
                    {usage && usage.totalTokens > 0 ? (
                      <dl className='flex flex-col gap-1 text-xs'>
                        <div className='flex items-center justify-between gap-3'>
                          <dt className='text-muted-foreground'>{t('agent.usageInput')}</dt>
                          <dd className='tabular-nums'>{formatTokenCount(usage.inputTokens)}</dd>
                        </div>
                        <div className='flex items-center justify-between gap-3'>
                          <dt className='text-muted-foreground'>{t('agent.usageOutput')}</dt>
                          <dd className='tabular-nums'>{formatTokenCount(usage.outputTokens)}</dd>
                        </div>
                        <div className='flex items-center justify-between gap-3'>
                          <dt className='text-muted-foreground'>{t('agent.usageTotal')}</dt>
                          <dd className='font-medium tabular-nums'>
                            {formatTokenCount(usage.totalTokens)}
                          </dd>
                        </div>
                        <div className='flex items-center justify-between gap-3'>
                          <dt className='text-muted-foreground'>{t('agent.usageCalls')}</dt>
                          <dd className='tabular-nums'>{String(usage.invocationCount)}</dd>
                        </div>
                      </dl>
                    ) : (
                      <p className='text-muted-foreground text-xs'>{t('agent.usageEmpty')}</p>
                    )}
                  </PopoverContent>
                </Popover>
              </div>
              <div
                aria-hidden='true'
                className='thread-header-fade pointer-events-none absolute inset-x-0 top-10 z-10 h-4'
              />
            </>
          )}
          <InlineTraceContext.Provider value={traceContextValue}>
            <DashboardOpenProvider
              onOpen={(dsl) => {
                if (!workspaceOpen) onToggleWorkspace();
                openDetail({ kind: 'dsl', dsl });
              }}
              activeDsl={null}
            >
              <AppOpenProvider
                onOpen={(appId) => {
                  if (!workspaceOpen) onToggleWorkspace();
                  openDetail({ kind: 'app', appId });
                }}
              >
                <MentionProvider>
                  {/* Thread fills the column below the 40px toolbar row. */}
                  <div className='flex min-h-0 flex-1 flex-col'>
                    <Thread
                      welcomeTitle={welcomeTitle}
                      composerMeterSlot={
                        <ComposerContextMeter
                          windowTokens={
                            modelOptions.find((option) => option.value === model)?.contextLimit
                          }
                        />
                      }
                      composerTriggerSlot={
                        <ComposerMentionTrigger workspaceId={workspaceId} threadId={threadId} />
                      }
                      composerActionSlot={
                        <>
                          <ComposerContextMenu workspaceId={workspaceId} threadId={threadId} />
                          <AuiModelSelector
                            value={model}
                            options={modelOptions}
                            isLoading={modelsLoading}
                            onChange={onModelChange}
                            effort={modelVariant.variant}
                            onEffortChange={modelVariant.set}
                          />
                          <AttachmentVisionHint model={model} modelOptions={modelOptions} />
                        </>
                      }
                    />
                  </div>
                </MentionProvider>
              </AppOpenProvider>
            </DashboardOpenProvider>
          </InlineTraceContext.Provider>
        </div>
        {showResizeHandle && (
          <button
            type='button'
            aria-label={t('agent.resizeWorkspace')}
            onPointerDown={(event) => {
              event.preventDefault();
              setPanelResizing(true);
              onBeginWorkspaceResize();
            }}
            className={cn(
              'hidden w-1 shrink-0 cursor-col-resize transition-colors hover:bg-border lg:block'
            )}
          />
        )}
        {/* Push-in animation mirrors the Ask AI push panel (PushPanelShell): same width+opacity transition and easing, so
            open/close reads as one motion language. The panel stays mounted
            while closed (width 0, transparent, inert) — `display: none`
            would cut the transition. `hidden lg:block` keeps phones on the
            no-panel layout; the transition class is skipped while dragging
            so the edge tracks the cursor 1:1.
            Edge-docked (not a floating card): no rounding, shadow or outer
            margin — a single left border separates it from the conversation
            and the panel runs flush to the viewport edge. */}
        <div
          data-slot='workspace-panel'
          className={cn(
            'min-h-0 shrink-0 overflow-hidden',
            !panelResizing &&
              'transition-[width,opacity] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]',
            detailFullscreen
              ? 'absolute inset-0 z-20 bg-card shadow-lg lg:border-l lg:border-border/60'
              : 'bg-card hidden lg:block',
            !detailFullscreen &&
              (workspaceOpen ? 'border-l border-border' : 'pointer-events-none border-0 opacity-0')
          )}
          style={detailFullscreen ? undefined : { width: workspaceOpen ? panelWidth : 0 }}
        >
          <WorkspacePanel
            workspaceId={workspaceId}
            threadId={threadId}
            messages={messages}
            onToggleWorkspace={handleToggleWorkspace}
            detail={workspaceDetail}
            fullscreen={detailFullscreen}
            onToggleFullscreen={toggleDetailFullscreen}
            onOpenDashboard={(refId) => {
              if (!workspaceOpen) onToggleWorkspace();
              openDetail({ kind: 'dashboard', refId });
            }}
            onOpenApp={(appId) => {
              if (!workspaceOpen) onToggleWorkspace();
              openDetail({ kind: 'app', appId });
            }}
            onOpenFile={(itemId) => {
              if (!workspaceOpen) onToggleWorkspace();
              openDetail({ kind: 'file', id: itemId });
            }}
            onOpenChart={(itemId) => {
              if (!workspaceOpen) onToggleWorkspace();
              openDetail({ kind: 'chart', id: itemId });
            }}
            onCloseDetail={handleCloseDetail}
          />
        </div>
      </div>
    </AuiProvider>
  );
}

export default function AiAgentViewPage(): React.ReactElement {
  const { t } = useTypedTranslation();
  const projectRoutes = useWorkspaceRoutes();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const workspaceId = projectRoutes?.workspaceId ?? '';
  const urlThreadId = searchParams.get('thread');

  const threadId = useAgentSessionStore((s) => s.activeThreadId);
  // Share target for row "..." menu shares (null = the active thread).
  // The dialog lives at page level because the rail (listNode) that hosts
  // the menu is rendered here, not inside AuiAgentWorkspace.
  const [shareOpen, setShareOpen] = React.useState(false);
  const [shareTargetId, setShareTargetId] = React.useState<string | null>(null);
  const selectThreadStore = useAgentSessionStore((s) => s.selectThread);
  const newThreadStore = useAgentSessionStore((s) => s.newThread);
  const resetForWorkspace = useAgentSessionStore((s) => s.resetForWorkspace);
  const sharedModel = useAgentSessionStore((s) => s.modelId);
  const setSharedModel = useAgentSessionStore((s) => s.setModelId);
  const model = sharedModel;
  const setModel = setSharedModel;
  // Session workspace visibility: collapsed on the welcome screen, opened
  // automatically once a conversation has messages, manually toggleable at
  // any time (the manual choice persists and wins afterwards).
  const [workspaceManual, setWorkspaceManual] = React.useState<boolean | null>(() => {
    try {
      const stored = window.localStorage.getItem('chainlake.agent-v2-workspace-open');
      return stored === null ? null : stored === '1';
    } catch {
      return null;
    }
  });

  const toggleWorkspace = React.useCallback(() => {
    setWorkspaceManual((current) => {
      const next = current === null ? !autoWorkspaceOpenRef.current : !current;
      try {
        window.localStorage.setItem('chainlake.agent-v2-workspace-open', next ? '1' : '0');
      } catch {
        /* storage unavailable */
      }
      return next;
    });
  }, []);
  // DSL 看板 state：摘要卡片「查看看板」写入，右侧面板读取。
  // Latest auto value (messages present or not) for the toggle's first use
  // before any manual choice exists. Synced after `messages` is available.
  const autoWorkspaceOpenRef = React.useRef(false);
  // Latched auto-open (see the workspaceOpen derivation below): survives the
  // transient empty `messages` frame when a send adopts a new threadId.
  const workspaceAutoOpenRef = React.useRef(false);
  const [historyCollapsed, setHistoryCollapsed] = React.useState(() => {
    try {
      return window.localStorage.getItem('chainlake.agent-v2-history-collapsed') === '1';
    } catch {
      return false;
    }
  });

  // Transient flag mirroring Tier2 `isAutoCollapsed`: the last collapse was
  // auto-triggered by entering a narrow viewport, not a user click. Not
  // persisted — returning to desktop restores the panel.
  const historyAutoCollapsedRef = React.useRef(false);
  const historyCollapsedRef = React.useRef(historyCollapsed);
  React.useEffect(() => {
    historyCollapsedRef.current = historyCollapsed;
  }, [historyCollapsed]);

  const toggleHistory = React.useCallback(() => {
    // Manual toggle wins over an auto-collapse (mirrors Tier2 toggle).
    historyAutoCollapsedRef.current = false;
    setHistoryCollapsed((current) => {
      try {
        window.localStorage.setItem('chainlake.agent-v2-history-collapsed', current ? '0' : '1');
      } catch {
        /* storage unavailable */
      }
      return !current;
    });
  }, []);

  // Overlay dismissal on navigation (new chat / thread switch): the
  // drawer must not survive the transition — the fresh view underneath
  // autofocuses its composer on mount, and any later backdrop tap to
  // dismiss the drawer would steal that focus with no refocus coming
  // (welcome remounts synchronously, unlike the seed-gated thread
  // remount that masks this in the other direction). Transient, same
  // persistence as the auto-collapse so desktop still restores open.
  const isHistoryNarrowRef = React.useRef(false);
  const dismissHistoryOverlay = React.useCallback(() => {
    if (!isHistoryNarrowRef.current || historyCollapsedRef.current) return;
    historyAutoCollapsedRef.current = true;
    try {
      window.localStorage.setItem('chainlake.agent-v2-history-collapsed', '1');
    } catch {
      /* storage unavailable */
    }
    setHistoryCollapsed(true);
  }, []);

  // ⌘\/Ctrl+\ toggles Chats on the agent page (the Tier2 shortcut skips
  // this route, so there is no conflict).
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === '\\') {
        event.preventDefault();
        toggleHistory();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggleHistory]);

  const historyResize = useResizablePanel({
    min: 270,
    max: 400,
    storageKey: 'chainlake.agent-v2-history-width',
    side: 'left',
    defaultWidth: 270
  });
  // Collapse uses a width transition; dragging must bypass it or the panel
  // visibly lags behind the pointer (same pattern as the Tier2 sidebar).
  const histResizeActiveRef = React.useRef(false);
  const [histResizing, setHistResizing] = React.useState(false);
  const handleHistoryResizeStart = React.useCallback(() => {
    histResizeActiveRef.current = true;
    setHistResizing(true);
    historyResize.beginResize();
  }, [historyResize]);
  React.useEffect(() => {
    const onPointerUp = () => {
      if (!histResizeActiveRef.current) return;
      histResizeActiveRef.current = false;
      setHistResizing(false);
    };
    window.addEventListener('pointerup', onPointerUp);
    return () => window.removeEventListener('pointerup', onPointerUp);
  }, []);
  const { isTablet, isPhone } = useBreakpoint();
  // Tablet (768–1023) + phone (<768): history becomes an overlay drawer
  // floating above content instead of a push column — same rule as the
  // Tier2 sidebar (app-sidebar.tsx). Phone caps at 85vw so an edge stays
  // visible; `--primary-rail-width` collapses to 0 on phone
  // (static-console-shell.tsx), so the same left offset works on both.
  const isHistoryNarrow = isTablet || isPhone;
  isHistoryNarrowRef.current = isHistoryNarrow;
  const isHistoryOverlay = isHistoryNarrow && !historyCollapsed;
  // Narrow + collapsed: keep the aside fixed (out of flow) at zero width
  // instead of falling back to an in-flow w-0 column — otherwise closing
  // the overlay drawer runs a 200ms width transition inside the flex row
  // and visibly pushes the content. Desktop collapse keeps the in-flow
  // w-0 transition, which is the intended push behavior there.
  const historyOutOfFlow = isHistoryOverlay || (isHistoryNarrow && historyCollapsed);
  const historyOverlayWidth = isPhone ? 'min(320px, 85vw)' : `${historyResize.width}px`;
  // Narrow entry: auto-collapse the push history into an overlay drawer;
  // returning to desktop restores it. Runs only on narrow transitions
  // (not on every open) so a manual reopen isn't immediately re-collapsed.
  // Same rule as Tier2 (app-sidebar.tsx).
  React.useEffect(() => {
    if (isHistoryNarrow) {
      if (!historyCollapsedRef.current) {
        historyAutoCollapsedRef.current = true;
        try {
          window.localStorage.setItem('chainlake.agent-v2-history-collapsed', '1');
        } catch {
          /* storage unavailable */
        }
        setHistoryCollapsed(true);
      }
    } else if (historyAutoCollapsedRef.current && historyCollapsedRef.current) {
      historyAutoCollapsedRef.current = false;
      try {
        window.localStorage.setItem('chainlake.agent-v2-history-collapsed', '0');
      } catch {
        /* storage unavailable */
      }
      setHistoryCollapsed(false);
    }
  }, [isHistoryNarrow]);
  // Workspace sizing: Files list is a fixed 480px rail; an open detail
  // page (dashboard/file) may be dragged wider up to 60% of the content
  // width. Persisted; dashboards need real width for multi-column rows.
  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const [contentWidth, setContentWidth] = React.useState(0);
  React.useEffect(() => {
    const element = contentRef.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => {
      window.requestAnimationFrame(() => {
        for (const entry of entries) setContentWidth(entry.contentRect.width);
      });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const workspaceMax = Math.max(WORKSPACE_MIN_WIDTH, Math.floor(contentWidth * 0.6));
  const workspaceResize = useResizablePanel({
    min: WORKSPACE_MIN_WIDTH,
    max: workspaceMax,
    storageKey: 'chainlake.agent-v2-workspace-width',
    side: 'right',
    defaultWidth: WORKSPACE_MIN_WIDTH
  });

  React.useEffect(() => {
    resetForWorkspace(workspaceId);
  }, [workspaceId, resetForWorkspace]);

  // Mount once: a deep link wins over the shared store; a bare /agent URL
  // keeps the shared thread (panel handoff) by pushing it once. Afterwards
  // the store is the source of truth — see the action sites below.
  React.useEffect(() => {
    const current = useAgentSessionStore.getState().activeThreadId;
    if (urlThreadId) {
      markAgentNav(urlThreadId);
      if (urlThreadId !== current) selectThreadStore(urlThreadId);
    } else {
      markAgentNav(current);
      if (current) navigate(`?thread=${encodeURIComponent(current)}`, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Browser back/forward and external links (e.g. expand from the panel):
  // adopt the URL unless it is the echo of our own push (marked at the
  // action site synchronously, so no effect-race is possible).
  React.useEffect(() => {
    if (urlThreadId === lastAgentNav.threadId) return;
    markAgentNav(urlThreadId);
    if (urlThreadId) {
      selectThreadStore(urlThreadId);
    } else {
      newThreadStore();
    }
  }, [urlThreadId, selectThreadStore, newThreadStore]);

  const statusQuery = useQuery(agentStatusQueryOptions(workspaceId));
  const modelsQuery = useQuery(agentModelsQueryOptions(workspaceId));
  const modelOptions = React.useMemo(
    () => createModelOptions(modelsQuery.data ?? []),
    [modelsQuery.data]
  );

  React.useEffect(() => {
    const models = modelsQuery.data ?? [];
    if (models.length === 0) return;
    const current = useAgentSessionStore.getState().modelId;
    if (current && models.some((entry) => entry.id === current)) return;
    const next = models.find((entry) => entry.isDefault)?.id ?? modelOptions[0]?.value ?? '';
    if (next) setModel(next);
  }, [modelsQuery.data, modelOptions, setModel]);

  // Action sites write store + mark + URL atomically: the URL-follow
  // effect above then sees its own echo and stays out, so no ping-pong.
  const selectThread = React.useCallback(
    (nextThreadId: string) => {
      markAgentNav(nextThreadId);
      selectThreadStore(nextThreadId);
      dismissHistoryOverlay();
      navigate(`?thread=${encodeURIComponent(nextThreadId)}`, { replace: true });
    },
    [navigate, dismissHistoryOverlay, selectThreadStore]
  );
  const newThread = React.useCallback(() => {
    requestComposerFocus();
    markAgentNav(null);
    newThreadStore();
    dismissHistoryOverlay();
    navigate('.', { replace: true });
  }, [navigate, dismissHistoryOverlay, newThreadStore]);
  // Adoption is owned by AgentRuntimeHost (DataWatcher -> store); the sync
  // effect above mirrors store -> URL. Kept for the legacy gateway path.

  const { adapter: threadListAdapter, listNode } = useGatewayThreadList({
    workspaceId,
    activeThreadId: threadId,
    onSelectThread: selectThread,
    onNewThread: newThread,
    onShare: (id) => {
      setShareTargetId(id);
      setShareOpen(true);
    },
    onCollapse: toggleHistory
  });

  // Title comes from the SAME keyset page the rail rows render (the
  // adapter's unpaged list is not consulted on this screen), so the
  // header always agrees with the list. Cached: no extra network.
  const threadTitlePages = useInfiniteQuery(agentThreadPageQueryOptions(workspaceId, ''));
  const threadTitle =
    threadTitlePages.data?.pages.flatMap((page) => page.threads).find((th) => th.id === threadId)
      ?.title ?? null;

  const welcomeTitle = useWelcomeGreeting();

  const modelVariant = useModelVariant(model, modelOptions);
  const shared = useSharedRuntime();

  // Clean welcome: no suggestion cards on an empty thread (the runtime
  // falls back to `[]`, so only greeting + composer render). Context-aware
  // follow-ups after answers are unaffected — those come from
  // `buildFollowupSuggestions`, not from here. The docked panel keeps its
  // own welcome prompts.
  const queryClient = useQueryClient();
  const gateway = useGatewayRuntime({
    workspaceId,
    threadId,
    modelId: model || undefined,
    reasoningEffort: modelVariant.effective,
    threadList: threadListAdapter,
    // Same gate as v1 (AI must be enabled AND a model selected); the input
    // stays usable while sending is blocked.
    sendEnabled: statusQuery.data?.enabled === true && Boolean(model),
    onThreadCreated: selectThread,
    onWorkspaceItemAdded: () => {
      // Server-pushed item (agent-generated dashboard/chart): refill the
      // workspace list even mid-stream, when no new message lands yet.
      if (threadId)
        void queryClient.invalidateQueries({
          queryKey: workspaceKeys.thread(workspaceId, threadId)
        });
    },
    t
  });

  // Official runtime lives in AgentRuntimeHost (root, keyed by the shared
  // thread generation): layout switches keep the same mount so the SSE
  // stream survives. This view only subscribes to its live snapshot.
  const hostMessages = useAgentRuntimeStore((s) => s.messages);
  const hostRunning = useAgentRuntimeStore((s) => s.isRunning);
  const messages = OFFICIAL_RUNTIME_ENABLED ? hostMessages : gateway.messages;
  const isRunning = OFFICIAL_RUNTIME_ENABLED ? hostRunning : gateway.isRunning;
  const loadError = OFFICIAL_RUNTIME_ENABLED ? null : gateway.loadError;
  // Regenerate the answer below a user message via the official runtime's
  // message reload (same entry point as its built-in Retry action). Reads
  // the mounted runtime through the ref so no remount is needed.
  const retryRoundOfficial = React.useCallback((userMessageId: string) => {
    try {
      const runtime = agentRuntimeApi.current?.runtime;
      if (!runtime) return;
      const list = runtime.thread.getState().messages ?? [];
      let anchor = list.findIndex((m) => m.id === userMessageId);
      if (anchor < 0) anchor = list.map((m) => m.role).lastIndexOf('user');
      if (anchor < 0) return;
      const assistant = list.slice(anchor + 1).find((m) => m.role === 'assistant');
      if (!assistant) return;
      runtime.thread.getMessageById(assistant.id).reload();
    } catch {
      // Unknown ids (e.g. immediate post-send placeholder) are a no-op.
    }
  }, []);
  const retryRound = OFFICIAL_RUNTIME_ENABLED ? retryRoundOfficial : gateway.retryRound;

  // Welcome = no active thread, keyed on threadId ALONE (not message
  // count): messages clear a beat after navigation, and keying on them
  // staggers the header buttons/panel disappearance with a visible trail.
  const isWelcome = !threadId;

  // Collapsed on welcome, auto-opened once the conversation has messages,
  // manually toggleable at any time (the persisted manual choice wins).
  // Welcome force-closes the rail even with a stale manual-open flag.
  // isRunning opens the rail at send time: the server history only lands
  // after the turn settles, so without this the workspace would pop open
  // one beat late (after streaming instead of with it).
  //
  // Latched: `messages` comes from the thread seed query, which resets to []
  // the moment a send adopts a server-minted threadId. Reading that empty
  // frame directly unmounted the rail and re-laid-out the conversation
  // (width 554 -> 800 -> 554), which read as a flash above the messages
  // right after sending. The latch only resets on the welcome view.
  if (isWelcome) workspaceAutoOpenRef.current = false;
  else if (messages.length > 0 || isRunning) workspaceAutoOpenRef.current = true;
  const workspaceOpen = isWelcome ? false : (workspaceManual ?? workspaceAutoOpenRef.current);
  autoWorkspaceOpenRef.current = messages.length > 0;

  if (!workspaceId)
    return <div className='text-muted-foreground p-6 text-sm'>{t('common.loading')}</div>;

  // Shared board: the official branch mounts it inside a keyed
  // `OfficialRuntimeScope` (fresh runtime + history seed per thread); the
  // legacy branch keeps its long-lived external-store runtime.
  const board = (
    <>
      <ChartPartProjectProvider workspaceId={workspaceId}>
        {/* Bounded height like v1 (`h-[calc(100dvh-var(--top-bar-height))]`)
            so the trace/canvas column and the conversation viewport can
            scroll internally instead of growing the page. */}
        <div
          ref={contentRef}
          className='flex h-[calc(100dvh-var(--top-bar-height))] min-h-0 flex-1 overflow-hidden'
        >
          {/* Tablet/phone overlay backdrop (same as Tier2): tapping it
              closes the history drawer. */}
          {isHistoryOverlay && (
            <button
              type='button'
              aria-label={t('common.closeSidebar')}
              onClick={toggleHistory}
              className='tablet-overlay-backdrop fixed inset-0 z-40 cursor-default bg-black/30'
              style={{ top: 'var(--top-bar-height)' }}
            />
          )}
          {/* History stays mounted while collapsed so the width transition
              animates instead of popping; the fixed-width inner clips.
              Tablet/phone: fixed overlay drawer, same as Tier2. */}
          <aside
            className={cn(
              'shrink-0 flex-col',
              historyOutOfFlow ? 'flex' : 'hidden md:flex',
              historyOutOfFlow
                ? cn(
                    'fixed z-50',
                    // Border/bg only while the drawer is open: at zero
                    // width (narrow + collapsed) even a 1px border would show.
                    // Border lives on the inner fixed-width div (same as Tier2
                    // app-sidebar.tsx) so the aside stays a borderless,
                    // overflow-visible positioning context for the ±6px hotzone.
                    // Fill is bg-card (not bg-sidebar): the drawer floats
                    // above the uniform content card, same as the Tier2
                    // overlay.
                    isHistoryOverlay && 'rounded-lg border border-border bg-card shadow-lg',
                    !isHistoryOverlay && 'overflow-hidden'
                  )
                : cn(
                    !historyCollapsed && 'relative',
                    !isHistoryNarrow && !histResizing && 'transition-[width] duration-200 ease-out',
                    (historyCollapsed || isHistoryNarrow) && 'overflow-hidden'
                  )
            )}
            style={
              isHistoryOverlay
                ? {
                    width: historyOverlayWidth,
                    // Floating overlay drawer: 4px card grid, aligned with
                    // the content card (no app header anymore).
                    top: 4,
                    bottom: 4,
                    left: 'var(--primary-rail-width, 48px)'
                  }
                : { width: historyCollapsed || isHistoryNarrow ? 0 : historyResize.width }
            }
          >
            <div
              className={cn(
                'flex h-full min-h-0 flex-1 flex-col overflow-hidden py-2',
                isHistoryOverlay || !historyCollapsed
                  ? 'border-r border-border/60'
                  : 'border-r border-transparent'
              )}
              style={{ width: isHistoryOverlay ? '100%' : historyResize.width }}
            >
              {listNode}
            </div>
            {!historyCollapsed && !isHistoryOverlay && (
              <div
                className='group resize-handle-hotzone absolute inset-y-0 z-50 hidden md:block'
                style={{ right: -6, width: 12 }}
              >
                {/* Same ±6px hotzone + centered hover indicator as the Tier2
                    sidebar (app-sidebar.tsx): the 2px line stays on the
                    border regardless of where the hotzone hangs. z-50 keeps
                    it above the workspace's own z-20 surfaces. */}
                <button
                  type='button'
                  className='absolute inset-0 cursor-col-resize'
                  onPointerDown={(event) => {
                    event.preventDefault();
                    handleHistoryResizeStart();
                  }}
                  aria-label={t('common.resizeSidebar')}
                />
                <div
                  className={cn(
                    'absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 transition-all pointer-events-none',
                    histResizing
                      ? 'bg-primary-strong w-0.5'
                      : 'bg-muted-foreground/40 opacity-0 group-hover:opacity-100'
                  )}
                />
              </div>
            )}
          </aside>
          <div className='relative min-w-0 flex-1'>
            {loadError ? (
              <div className='p-6 text-sm text-destructive'>{loadError}</div>
            ) : (
              <>
                {/* Welcome only: there is no thread header row yet, so the
                    reopen/new-chat entry floats over the welcome screen.
                    Once a thread exists it moves into the header (see
                    AuiAgentWorkspace), where it cannot be painted over. */}
                {historyCollapsed && isWelcome && (
                  <div className='absolute top-3 left-3 z-10 flex gap-1'>
                    <TooltipIconButton
                      tooltip={t('agentV2.toggleHistory')}
                      onClick={toggleHistory}
                      className='bg-background border shadow-sm'
                    >
                      <Icons.chevronRight className='size-4' />
                    </TooltipIconButton>
                    <TooltipIconButton
                      tooltip={t('agentV2.newChat')}
                      onClick={newThread}
                      className='bg-background border shadow-sm'
                    >
                      {/* Same plus glyph as the sidebar New chat row. */}
                      <PlusIcon className='size-4' />
                    </TooltipIconButton>
                  </div>
                )}
                <AuiAgentWorkspace
                  workspaceId={workspaceId}
                  threadId={threadId}
                  threadTitle={threadTitle}
                  isWelcome={isWelcome}
                  welcomeTitle={welcomeTitle}
                  messages={messages}
                  isRunning={isRunning}
                  retryRound={retryRound}
                  model={model}
                  modelOptions={modelOptions}
                  modelVariant={modelVariant}
                  modelsLoading={modelsQuery.isLoading}
                  onModelChange={setModel}
                  workspaceOpen={workspaceOpen}
                  onToggleWorkspace={toggleWorkspace}
                  workspaceWidth={workspaceResize.width}
                  onBeginWorkspaceResize={workspaceResize.beginResize}
                  historyCollapsed={historyCollapsed}
                  onToggleHistory={toggleHistory}
                  onNewChat={newThread}
                />
                <AiAgentShareDialog
                  open={shareOpen}
                  onOpenChange={(open) => {
                    setShareOpen(open);
                    if (!open) setShareTargetId(null);
                  }}
                  threadId={shareTargetId ?? threadId}
                />
              </>
            )}
          </div>
        </div>
      </ChartPartProjectProvider>
    </>
  );

  if (!OFFICIAL_RUNTIME_ENABLED) {
    return <AssistantRuntimeProvider runtime={gateway.runtime}>{board}</AssistantRuntimeProvider>;
  }

  // Official runtime is host-owned (single mount at the app root): bind
  // this view to the shared object so layout switches never remount the
  // stream. Before the host mounts (first paint after refresh), render a
  // static shell instead of throwing for a missing provider.
  if (!shared)
    return <div className='text-muted-foreground p-6 text-sm'>{t('common.loading')}</div>;
  return <AssistantRuntimeProvider runtime={shared.runtime}>{board}</AssistantRuntimeProvider>;
}
