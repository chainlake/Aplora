'use client';

import * as React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { requestComposerFocus } from '@/components/assistant-ui/elements/composer-focus';
import { SidebarInset } from '@/components/ui/sidebar';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';
import { useMediaQuery } from '@/hooks/use-media-query';
import { usePushPanelStore } from '@/lib/push-panel-store';
import { useTreeSidebarStore } from '@/lib/tree-sidebar-store';
import { useMetadataSidebarStore, METADATA_SIDEBAR_WIDTH } from '@/lib/metadata-sidebar-store';
import { useResizablePanel } from '@/lib/use-resizable-panel';
import { getSidebarMode } from '@/components/layout/app-sidebar';
import { PushPanelShell } from '@/components/layout/push-panel-shell';
import { MetadataSidebar } from '@/components/layout/metadata-sidebar';
import {
  RAIL_ICON_SIZE,
  RAIL_ICON_STROKE,
  railButtonClasses
} from '@/components/layout/rail-button';
import { usePathname, useRouter } from '@/spa/router';

import {
  deleteAgentThread,
  updateAgentThreadTitle,
  type AgentMessageRecord,
  type AgentThreadRecord
} from '../utils/api';
import {
  agentModelsQueryOptions,
  agentStatusQueryOptions,
  agentThreadQueryOptions,
  agentThreadsQueryOptions
} from '../utils/queries';
import { createModelOptions } from '../utils/helpers';
import { AgentPanelHeader } from './agent-panel-header';
import { AgentRuntimeHost } from './agent-runtime-host';
import { agentPendingTitle } from '../utils/agent-runtime-store';
import { AiAgentDeleteThreadDialog } from './ai-agent-delete-thread-dialog';
import { AiAgentShareDialog } from './ai-agent-share-dialog';
import type { AgentMessage } from '../utils/types';
import { toast } from 'sonner';
import dynamic from '@/spa/dynamic';
import type { AgentConversationApi } from './agent-panel-conversation';

// The assistant-ui conversation (runtime + Thread + markdown) stays out of
// the main shell bundle: AgentPanelProvider mounts at the app root, always
// (hidden, not unmounted) when the panel is closed, so a static import would
// drag this weight into every page load. Deferred the same way the old
// message list already deferred it.
const AgentPanelConversation = dynamic(() =>
  import('./agent-panel-conversation').then((module) => ({
    default: module.AgentPanelConversation
  }))
);

const MIN_WIDTH = 400;
const WIDTH_KEY = 'chainlake.agent-rail-width';

const MAIN_MIN_WIDTH = 320;

export type AgentPanelMode = 'side' | 'float' | 'full';

const PANEL_MODE_KEY = 'chainlake.agent-panel-mode';

function loadPanelMode(): AgentPanelMode {
  try {
    const stored = window.localStorage.getItem(PANEL_MODE_KEY);
    if (stored === 'side' || stored === 'float' || stored === 'full') return stored;
  } catch {
    // Storage unavailable (private mode): fall through to the default.
  }
  return 'side';
}

import { useAgentSessionStore } from '../utils/agent-session-store';
import { userFacingError } from '@/lib/user-error';

export type AgentPageContext = {
  kind: 'explorer' | 'dashboard' | 'knowledge';
  label: string;
  refs: string[];
  sql?: string;
  queryId?: string;
  /** Legacy: carried as session context so `update_dashboard_filter` can default to it. */
  dashboardId?: string;
  /** Legacy: the Knowledge file id + display name. */
  fileId?: string;
  fileName?: string;
};

export type AgentPanelOpenOptions = {
  presetPrompt?: string;
  sessionId?: string;
  forceNewSession?: boolean;
};

type AgentPanelOpenRequest = AgentPanelOpenOptions & {
  id: number;
};

type AgentPanelContextValue = {
  open: (options?: AgentPanelOpenOptions) => void;
  close: () => void;
  isOpen: boolean;
  isOverlay: boolean;
  width: number;
  mode: AgentPanelMode;
  setMode: (mode: AgentPanelMode) => void;
  /** @deprecated Page auto-context removed — kept as no-op for callers. Use @ mentions. */
  setPageContext: (_context: AgentPageContext | null) => void;
  /** @deprecated Context arg is ignored — kept for callers. Use @ mentions. */
  openWithContext: (_context: AgentPageContext, options?: AgentPanelOpenOptions) => void;
  pageContext: AgentPageContext | null;
};

const AgentPanelContext = React.createContext<AgentPanelContextValue | null>(null);

export function getAgentWorkspaceId(pathname: string): string | null {
  return pathname.match(/^\/w\/([^/]+)/)?.[1] ?? null;
}

export function isAgentWorkspace(pathname: string) {
  return /\/w\/[^/]+\/agent$/.test(pathname);
}

export function useAgentPanel() {
  const context = React.useContext(AgentPanelContext);
  if (!context) throw new Error('useAgentPanel must be used inside AgentPanelProvider.');
  return context;
}

export function AgentPanelInset({
  children,
  className
}: {
  children: React.ReactNode;
  className?: string;
}) {
  // Pure layout anchor (skip-link target). The desktop side push lives on
  // the content CARD in static-console-shell (PushedContentCard), not here:
  // margin inside the card left the card chrome full-width under the panel
  // ("nested" look) instead of two independent floating cards.
  return (
    <SidebarInset
      id='main-content'
      tabIndex={-1}
      className={cn('@container min-h-0 min-w-0', className)}
    >
      {children}
    </SidebarInset>
  );
}

export function AgentPanelProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  // Right AI drawer keeps its own 1279px cut (NOT the shared 1024px nav
  // breakpoint): it needs a 400px push column plus readable content, so
  // 1024-1279px viewports still get the z-50 overlay here.
  const { isOpen: isOverlay } = useMediaQuery('(max-width: 1279px)');
  const [openRequest, setOpenRequest] = React.useState<AgentPanelOpenRequest | null>(null);
  const [mode, setModeState] = React.useState<AgentPanelMode>(() => loadPanelMode());
  const setMode = React.useCallback((next: AgentPanelMode) => {
    setModeState(next);
    try {
      window.localStorage.setItem(PANEL_MODE_KEY, next);
    } catch {
      // Storage unavailable (private mode): keep it in memory only.
    }
  }, []);

  const activePushPanel = usePushPanelStore((s) => s.activePushPanel);
  const metadataOpen = useMetadataSidebarStore((s) => s.isOpen);
  const isOpen = activePushPanel === 'ai_agent' && !isAgentWorkspace(pathname);

  const aiWidth = useResizablePanel({
    min: MIN_WIDTH,
    max: Math.floor(window.innerWidth * 0.5),
    storageKey: WIDTH_KEY,
    side: 'right',
    defaultWidth: 400
  });

  const sidebarMode = getSidebarMode(pathname);
  const pageKey = sidebarMode === 'home' ? null : sidebarMode;
  const pageState = useTreeSidebarStore((s) => (pageKey ? s.state[pageKey] : 'expanded'));
  const pageWidth = useTreeSidebarStore((s) => (pageKey ? s.width[pageKey] : 0));
  const treeCollapse = useTreeSidebarStore((s) => s.collapse);
  const treeSetAutoCollapsed = useTreeSidebarStore((s) => s.setAutoCollapsed);

  React.useEffect(() => {
    if (isOverlay || pageKey === null) return;
    const panelsWidth =
      (isOpen ? aiWidth.width : 0) +
      (metadataOpen && isAgentWorkspace(pathname) ? METADATA_SIDEBAR_WIDTH : 0);
    if (panelsWidth === 0) return;
    const sidebarWidth = pageState === 'expanded' ? pageWidth : 0;
    const available = window.innerWidth - panelsWidth - sidebarWidth;
    if (available < MAIN_MIN_WIDTH && pageState === 'expanded') {
      treeSetAutoCollapsed(true);
      treeCollapse(pageKey);
    }
  }, [
    metadataOpen,
    isOpen,
    isOverlay,
    aiWidth.width,
    pathname,
    pageKey,
    pageState,
    pageWidth,
    treeCollapse,
    treeSetAutoCollapsed
  ]);

  React.useEffect(() => {
    if (isAgentWorkspace(pathname) && activePushPanel === 'ai_agent') {
      usePushPanelStore.getState().setActivePushPanel(null);
    }
  }, [pathname, activePushPanel]);

  const value = React.useMemo<AgentPanelContextValue>(
    () => ({
      open: (options = {}) => {
        if (isAgentWorkspace(pathname)) return;
        const store = useAgentSessionStore.getState();
        if (options.forceNewSession) store.newThread();
        else if (options.sessionId) store.selectThread(options.sessionId);
        if (options.presetPrompt || options.sessionId || options.forceNewSession) {
          setOpenRequest((current) => ({ id: (current?.id ?? 0) + 1, ...options }));
        }
        usePushPanelStore.getState().setActivePushPanel('ai_agent');
      },
      openWithContext: (_context, options = {}) => {
        if (isAgentWorkspace(pathname)) return;
        const store = useAgentSessionStore.getState();
        if (options.forceNewSession) store.newThread();
        else if (options.sessionId) store.selectThread(options.sessionId);
        if (options.presetPrompt || options.sessionId || options.forceNewSession) {
          setOpenRequest((current) => ({ id: (current?.id ?? 0) + 1, ...options }));
        }
        usePushPanelStore.getState().setActivePushPanel('ai_agent');
      },
      close: () => {
        if (usePushPanelStore.getState().activePushPanel === 'ai_agent') {
          usePushPanelStore.getState().setActivePushPanel(null);
        }
      },
      isOpen,
      isOverlay,
      width: aiWidth.width,
      mode,
      setMode,
      setPageContext: () => {},
      pageContext: null
    }),
    [isOpen, isOverlay, pathname, aiWidth.width, mode, setMode]
  );

  return (
    <AgentPanelContext.Provider value={value}>
      <AgentRuntimeHost />
      {children}
      <MetadataSidebar overlay={isOverlay} workspaceId={getAgentWorkspaceId(pathname) ?? ''} />
      <AgentPanel
        open={value.isOpen}
        overlay={isOverlay}
        width={aiWidth.width}
        onWidthChange={aiWidth.setWidth}
        // Overlay panels stack at the viewport's right edge — offsetting the
        // AI panel by the metadata width (correct for side-by-side desktop
        // push) would shove it off-screen on a phone/tablet (Batch 4).
        rightOffset={metadataOpen && !isOverlay ? METADATA_SIDEBAR_WIDTH : 0}
        openRequest={openRequest}
      />
    </AgentPanelContext.Provider>
  );
}

export function AgentPanelTrigger({
  variant = 'default',
  compact = false
}: {
  variant?: 'default' | 'rail';
  /** Icon-only 32px button for tight chrome (mirrors the old header SearchInput compact). */
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const context = React.useContext(AgentPanelContext);
  const activePushPanel = usePushPanelStore((s) => s.activePushPanel);
  const pathname = usePathname();
  const workspaceId = getAgentWorkspaceId(pathname);
  const onAgentPage = isAgentWorkspace(pathname);
  const isActive = onAgentPage || activePushPanel === 'ai_agent';

  if (!context || !workspaceId || onAgentPage) return null;

  const label =
    activePushPanel === 'ai_agent' ? t('agent.closeAssistant') : t('agent.openAssistant');

  if (variant === 'rail') {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type='button'
              aria-label={label}
              onClick={() => (activePushPanel === 'ai_agent' ? context.close() : context.open())}
              className={railButtonClasses(false)}
            >
              <Icons.sparkles className={RAIL_ICON_SIZE} stroke={RAIL_ICON_STROKE} />
            </button>
          }
        >
          {label}
        </TooltipTrigger>
        <TooltipContent side='right'>{label}</TooltipContent>
      </Tooltip>
    );
  }

  return (
    <Button
      variant='ghost'
      size={compact ? 'icon' : 'sm'}
      className={cn(
        'cursor-pointer',
        compact ? 'size-8 shrink-0' : 'h-7 gap-1.5 px-2.5',
        isActive && !compact && 'bg-accent text-accent-foreground'
      )}
      aria-label={
        onAgentPage
          ? t('agent.agentWorkspaceOpen')
          : activePushPanel === 'ai_agent'
            ? t('agent.closeAssistant')
            : t('agent.openAssistant')
      }
      onClick={
        onAgentPage
          ? undefined
          : () => (activePushPanel === 'ai_agent' ? context.close() : context.open())
      }
      disabled={!workspaceId || onAgentPage}
    >
      <Icons.sparkles className='size-4' />
      {!compact && <span>{t('agent.askAi')}</span>}
    </Button>
  );
}

function AgentPanel({
  open,
  overlay,
  width,
  onWidthChange,
  rightOffset = 0,
  openRequest
}: {
  open: boolean;
  overlay: boolean;
  width: number;
  onWidthChange: (width: number) => void;
  rightOffset?: number;
  openRequest: AgentPanelOpenRequest | null;
}) {
  const { t } = useTranslation();
  const { mode } = useAgentPanel();
  const pathname = usePathname();
  const router = useRouter();
  const threadId = useAgentSessionStore((s) => s.activeThreadId);
  const selectThread = useAgentSessionStore((s) => s.selectThread);
  const newThreadStore = useAgentSessionStore((s) => s.newThread);
  const adoptThread = useAgentSessionStore((s) => s.adoptThread);
  const threadGen = useAgentSessionStore((s) => s.threadGen);
  const modelId = useAgentSessionStore((s) => s.modelId);
  const setModelId = useAgentSessionStore((s) => s.setModelId);
  const resetForWorkspace = useAgentSessionStore((s) => s.resetForWorkspace);
  const [panelMessages, setPanelMessages] = React.useState<AgentMessage[]>([]);
  const [threadTitle, setThreadTitle] = React.useState('');
  const [isTitleCustomized, setIsTitleCustomized] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [conversationLoading, setConversationLoading] = React.useState(false);
  const [conversationReady, setConversationReady] = React.useState(false);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = React.useState(false);
  const [isDeletingThread, setIsDeletingThread] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState<string | null>(null);
  const [isShareDialogOpen, setIsShareDialogOpen] = React.useState(false);
  const apiRef = React.useRef<AgentConversationApi | null>(null);
  const pendingTitleRef = React.useRef<string | null>(null);
  const handledPresetRequestRef = React.useRef(0);
  const workspaceId = getAgentWorkspaceId(pathname) ?? '';
  const queryClient = useQueryClient();
  const statusQuery = useQuery({
    ...agentStatusQueryOptions(workspaceId),
    enabled: open && Boolean(workspaceId)
  });
  const modelsQuery = useQuery({
    ...agentModelsQueryOptions(workspaceId),
    enabled: open && Boolean(workspaceId)
  });
  const modelOptions = React.useMemo(
    () => createModelOptions(modelsQuery.data ?? []),
    [modelsQuery.data]
  );

  React.useEffect(() => {
    if (!modelsQuery.data) return;
    const defaultModel =
      modelsQuery.data.find((item) => item.isDefault)?.id ?? modelOptions[0]?.value ?? '';
    const current = useAgentSessionStore.getState().modelId;
    if ((!current || !modelOptions.some((option) => option.value === current)) && defaultModel) {
      setModelId(defaultModel);
    }
  }, [modelsQuery.data, modelOptions, setModelId]);

  React.useEffect(() => {
    resetForWorkspace(workspaceId);
    setThreadTitle('');
    setIsTitleCustomized(false);
    setLoadError(null);
    setConversationReady(false);
  }, [workspaceId, resetForWorkspace]);

  const threadsQuery = useQuery({
    ...agentThreadsQueryOptions(workspaceId),
    enabled: open && Boolean(workspaceId)
  });
  React.useEffect(() => {
    if (!threadId || isTitleCustomized) return;
    const found = threadsQuery.data?.find((thread) => thread.id === threadId);
    if (found) setThreadTitle(found.title?.trim() || '');
  }, [threadId, threadsQuery.data, isTitleCustomized]);

  const switchToThread = React.useCallback(
    (id: string) => {
      selectThread(id);
      setIsTitleCustomized(false);
      setLoadError(null);
    },
    [selectThread]
  );

  const startNewContext = React.useCallback(() => {
    requestComposerFocus();
    newThreadStore();
    setThreadTitle('');
    setIsTitleCustomized(false);
    setLoadError(null);
  }, [newThreadStore]);

  const handleMessagesChange = React.useCallback((next: AgentMessage[]) => {
    setPanelMessages(next);
    setConversationReady(true);
  }, []);

  const handleLoadError = React.useCallback((next: string | null) => {
    setLoadError(next);
  }, []);

  const handleLoadingChange = React.useCallback((next: boolean) => {
    setConversationLoading(next);
    if (!next) setConversationReady(true);
  }, []);

  const handleSendStart = React.useCallback(() => {}, []);

  const resolveThreadTitle = React.useCallback(
    (prompt: string) => {
      const title = isTitleCustomized && threadTitle.trim() ? threadTitle : prompt.slice(0, 56);
      pendingTitleRef.current = title;
      return title;
    },
    [isTitleCustomized, threadTitle]
  );

  const handleThreadCreated = React.useCallback(
    (id: string) => {
      adoptThread(id);
      if (pendingTitleRef.current) {
        setThreadTitle(pendingTitleRef.current);
        pendingTitleRef.current = null;
      }
    },
    [adoptThread]
  );

  React.useEffect(() => {
    if (
      !open ||
      !openRequest?.presetPrompt ||
      !workspaceId ||
      !modelId ||
      !conversationReady ||
      conversationLoading
    )
      return;
    if (openRequest.id === handledPresetRequestRef.current) return;
    const api = apiRef.current;
    if (!api) return;
    handledPresetRequestRef.current = openRequest.id;
    const reportSendFailure = () => {
      toast.error(t('agent.failedToSend'));
    };
    if (openRequest.forceNewSession) {
      startNewContext();
      void api
        .sendText(openRequest.presetPrompt, { threadIdOverride: null, history: [] })
        .catch(reportSendFailure);
      return;
    }
    void api
      .sendText(openRequest.presetPrompt, {
        threadIdOverride: openRequest.sessionId ?? undefined
      })
      .catch(reportSendFailure);
  }, [
    modelId,
    open,
    openRequest,
    workspaceId,
    threadId,
    conversationReady,
    conversationLoading,
    startNewContext,
    t
  ]);

  const onCollapse = React.useCallback(() => {
    if (usePushPanelStore.getState().activePushPanel === 'ai_agent') {
      usePushPanelStore.getState().setActivePushPanel(null);
    }
  }, []);

  function handleRenameTitle(nextTitle: string) {
    setIsTitleCustomized(true);
    if (!threadId) {
      setThreadTitle(nextTitle);
      agentPendingTitle.current = nextTitle.trim() || null;
      return;
    }
    const previous = threadTitle;
    setThreadTitle(nextTitle);
    queryClient.setQueryData<AgentThreadRecord[]>(
      agentThreadsQueryOptions(workspaceId).queryKey,
      (current) =>
        current?.map((thread) =>
          thread.id === threadId ? { ...thread, title: nextTitle } : thread
        )
    );
    void updateAgentThreadTitle(threadId, nextTitle).catch((cause) => {
      setThreadTitle(previous);
      queryClient.setQueryData<AgentThreadRecord[]>(
        agentThreadsQueryOptions(workspaceId).queryKey,
        (current) =>
          current?.map((thread) =>
            thread.id === threadId ? { ...thread, title: previous } : thread
          )
      );
      toast.error(userFacingError(cause, t('agent.failedToRename')));
    });
  }

  function handleExpand() {
    if (threadId) primeThreadDetailCache(threadId);
    router.push(
      threadId
        ? `/w/${workspaceId}/agent?thread=${encodeURIComponent(threadId)}`
        : `/w/${workspaceId}/agent`
    );
  }

  function primeThreadDetailCache(id: string) {
    const meta = apiRef.current?.getThreadMeta();
    const now = new Date().toISOString();
    const record: AgentThreadRecord & { messages: AgentMessageRecord[] } = {
      id,
      userId: meta?.userId ?? '',
      title: threadTitle || null,
      connectionId: meta?.connectionId ?? null,
      createdAt: meta?.createdAt ?? now,
      updatedAt: now,
      messages: panelMessages.map((message) => ({
        id: message.id,
        threadId: id,
        role: message.role,
        content: message.content,
        createdAt: message.createdAt,
        toolCalls: message.toolCalls ?? null,
        chartSpecs: message.chartSpecs ?? null,
        attachments: message.attachments ?? null
      }))
    };
    queryClient.setQueryData(agentThreadQueryOptions(workspaceId, id).queryKey, record);
  }

  function handleSelectThreadFromHistory(selectedId: string) {
    switchToThread(selectedId);
  }

  function handleDeleteRequest() {
    if (!threadId) return;
    setDeleteError(null);
    setIsDeleteDialogOpen(true);
  }

  async function handleDeleteConfirm() {
    if (!threadId || isDeletingThread) return;
    try {
      setIsDeletingThread(true);
      setDeleteError(null);
      await deleteAgentThread(threadId);
      queryClient.setQueryData<AgentThreadRecord[]>(
        agentThreadsQueryOptions(workspaceId).queryKey,
        (current) => current?.filter((thread) => thread.id !== threadId)
      );
      void queryClient.invalidateQueries({
        queryKey: agentThreadsQueryOptions(workspaceId).queryKey
      });
      startNewContext();
      setIsDeleteDialogOpen(false);
    } catch (cause) {
      setDeleteError(userFacingError(cause, t('agent.failedToDelete')));
    } finally {
      setIsDeletingThread(false);
    }
  }

  return (
    <PushPanelShell
      open={open}
      overlay={overlay}
      width={width}
      onWidthChange={onWidthChange}
      rightOffset={mode === 'side' && !overlay ? rightOffset : 0}
      mode={mode}
      // Databricks-style floating card: rounded corners, 4px off the
      // viewport edges, header stays fixed full-width (see header.tsx).
      card={mode !== 'full'}
      className='bg-card'
    >
      <AgentPanelHeader
        workspaceId={workspaceId}
        threadId={threadId}
        title={threadTitle}
        onRenameTitle={handleRenameTitle}
        onNewChat={startNewContext}
        onExpand={handleExpand}
        onClose={onCollapse}
        onSelectThread={handleSelectThreadFromHistory}
        onDeleteRequest={handleDeleteRequest}
        onShareRequest={() => setIsShareDialogOpen(true)}
        messages={panelMessages}
      />
      <AiAgentDeleteThreadDialog
        open={isDeleteDialogOpen}
        isDeleting={isDeletingThread}
        error={deleteError}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !isDeletingThread) setIsDeleteDialogOpen(false);
        }}
        onClosed={() => setDeleteError(null)}
        onConfirm={() => void handleDeleteConfirm()}
      />
      <AiAgentShareDialog
        open={isShareDialogOpen}
        onOpenChange={setIsShareDialogOpen}
        threadId={threadId}
      />
      <div className='flex min-h-0 flex-1 flex-col overflow-hidden'>
        {loadError ? <p className='text-destructive px-4 pt-3 text-xs'>{loadError}</p> : null}
        <div className='min-h-0 flex-1'>
          <AgentPanelConversation
            workspaceId={workspaceId}
            threadId={threadId}
            navGen={threadGen}
            modelId={modelId || undefined}
            modelOptions={modelOptions}
            modelsLoading={modelsQuery.isPending}
            onModelChange={setModelId}
            sendEnabled={statusQuery.data?.enabled === true && Boolean(modelId)}
            promptPrefix=''
            resolveThreadTitle={resolveThreadTitle}
            onSendStart={handleSendStart}
            onThreadCreated={handleThreadCreated}
            onSelectThread={switchToThread}
            onNewThread={startNewContext}
            onMessagesChange={handleMessagesChange}
            onLoadError={handleLoadError}
            onLoadingChange={handleLoadingChange}
            apiRef={apiRef}
            welcomeTitle={t('agent.askAboutWorkspace')}
            welcomeDescription={t('agent.usePageContext')}
            composerTopSlot={null}
          />
        </div>
      </div>
    </PushPanelShell>
  );
}
