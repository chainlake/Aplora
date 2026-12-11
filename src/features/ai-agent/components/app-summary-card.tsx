'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuiState } from '@assistant-ui/react';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';
import { AppSandbox } from '../aui/app-sandbox';
import { AppSpecSchema, type AppKind, type AppSpec } from '../app/spec';
import { appVersionsQueryOptions } from '../api/app-queries';
import { publishApp, rollbackApp } from '../api/apps';
import { selectTerminalAppSource } from '../utils/app-card-select';

interface AppOpenValue {
  onOpen: (appId: string) => void;
}

const AppOpenContext = createContext<AppOpenValue | null>(null);

/**
 * Routes app cards to the right-hand workspace panel (app detail). Without a
 * provider the card falls back to the inline full app view.
 */
export function AppOpenProvider({
  onOpen,
  children
}: {
  onOpen: (appId: string) => void;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ onOpen }), [onOpen]);
  return <AppOpenContext.Provider value={value}>{children}</AppOpenContext.Provider>;
}

export function useAppOpen(): AppOpenValue | null {
  return useContext(AppOpenContext);
}

/**
 * One terminal app card per assistant message, rendered at the BOTTOM of
 * the reply — always visible (never inside the collapsed trace group) and
 * always after the closing summary text.
 *
 * Source of truth is the LIVE runtime parts, not the persisted AgentMessage
 * round: the persisted transcript only refreshes when a turn settles, so a
 * round-based lookup left the card invisible until a page reload. Both
 * carriers are read (seeded `data/app` parts and live `render_app` /
 * `patch_app` tool calls), latest valid render wins.
 *
 * When a panel route exists the card is a compact summary that opens the
 * right-hand Files panel; a card mounted while its message is still streaming
 * (a freshly generated app) opens the panel automatically.
 */
export function AssistantAppCard() {
  const appOpen = useAppOpen();
  // JSON snapshot keeps the selector's identity stable across store updates
  // (a fresh object every render would loop the runtime's snapshot store).
  const snapshot = useAuiState((s) =>
    JSON.stringify(selectTerminalAppSource(s.message.parts ?? []) ?? null)
  );
  const isRunning = useAuiState((s) => s.message.status?.type === 'running');
  let parsed: { spec: unknown; appId: string | null } | null = null;
  try {
    parsed = JSON.parse(snapshot) as { spec: unknown; appId: string | null } | null;
  } catch {
    parsed = null;
  }
  if (!parsed) return null;
  const spec = AppSpecSchema.safeParse(parsed.spec);
  if (!spec.success) return null;
  if (appOpen && parsed.appId) {
    return (
      <AppSummaryCard
        spec={spec.data}
        appId={parsed.appId}
        onOpen={appOpen.onOpen}
        openOnMount={isRunning}
      />
    );
  }
  return <AppOpenCard spec={spec.data} appId={parsed.appId} />;
}

function AppSummaryCard({
  spec,
  appId,
  onOpen,
  openOnMount
}: {
  spec: AppSpec;
  appId: string;
  onOpen: (appId: string) => void;
  openOnMount: boolean;
}) {
  const { t } = useTranslation();
  const [autoOpen] = useState(openOnMount);
  const openedRef = useRef(false);
  useEffect(() => {
    if (!autoOpen || openedRef.current) return;
    openedRef.current = true;
    onOpen(appId);
  }, [autoOpen, appId, onOpen]);

  return (
    <div
      data-slot='app-summary-card'
      onClick={() => onOpen(appId)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen(appId);
        }
      }}
      role='button'
      tabIndex={0}
      className='border-border/60 bg-card hover:bg-muted/60 focus-visible:ring-ring my-2 flex min-w-0 cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 transition-colors outline-none focus-visible:ring-2'
    >
      <span className='flex size-8 shrink-0 items-center justify-center rounded-lg bg-violet-50 text-violet-600 dark:bg-violet-500/15 dark:text-violet-400'>
        <Icons.gridView className='size-4' />
      </span>
      <div className='min-w-0 flex-1'>
        <div className='flex flex-wrap items-center gap-2'>
          <p className='truncate text-sm font-medium'>{spec.title || t('agent.untitledApp')}</p>
          <Badge variant='outline' className='shrink-0 px-1.5 py-0 text-xs font-medium'>
            {kindLabel(t, spec.kind)}
          </Badge>
        </div>
      </div>
      <span className='text-muted-foreground flex shrink-0 items-center gap-1 text-xs'>
        {t('agent.appOpenInPanel')}
        <Icons.chevronRight className='size-3.5' />
      </span>
    </div>
  );
}

function kindLabel(t: (key: string) => string, kind: AppKind): string {
  if (kind === 'chart') return t('agent.appKindChart');
  if (kind === 'dashboard') return t('agent.appKindDashboard');
  return t('agent.appKindCustom');
}

interface AppOpenCardProps {
  spec: AppSpec;
  /** Persisted id (null for unpersisted previews — render_app always persists, so this is set in practice). */
  appId: string | null;
  /** Fill the parent's height (workspace panel app view) instead of the chat-card frame. */
  fill?: boolean;
}

/**
 * Full app card: sandboxed render + multi-version navigation + publish /
 * rollback. Switching versions previews that version's spec; "Restore this
 * version" writes it back as a NEW published version (history is never
 * rewritten).
 */
export function AppOpenCard({ spec, appId, fill = false }: AppOpenCardProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [previewVersionNo, setPreviewVersionNo] = useState<number | null>(null);

  const versionsQuery = useQuery({
    ...appVersionsQueryOptions(appId ?? 'missing'),
    enabled: appId !== null
  });
  const versions = useMemo(() => versionsQuery.data ?? [], [versionsQuery.data]);

  const previewSpec = useMemo(() => {
    if (previewVersionNo === null || !appId) return spec;
    return versions.find((v) => v.versionNo === previewVersionNo)?.spec ?? spec;
  }, [previewVersionNo, versions, spec, appId]);
  const previewVersion =
    previewVersionNo === null
      ? null
      : (versions.find((v) => v.versionNo === previewVersionNo) ?? null);

  const publishMutation = useMutation({
    mutationFn: () => publishApp(appId ?? ''),
    onSuccess: (data) => {
      toast.success(t('agent.appPublishToast', { n: data.versionNo }));
      setPreviewVersionNo(null);
      void queryClient.invalidateQueries({ queryKey: ['apps'] });
    },
    onError: () => toast.error(t('agent.appPublishFailed'))
  });

  const rollbackMutation = useMutation({
    mutationFn: (versionNo: number) => rollbackApp(appId ?? '', versionNo),
    onSuccess: (data) => {
      toast.success(t('agent.appRollbackToast', { n: data.versionNo }));
      setPreviewVersionNo(null);
      void queryClient.invalidateQueries({ queryKey: ['apps'] });
    },
    onError: () => toast.error(t('agent.appRollbackFailed'))
  });

  return (
    <div
      data-slot='app-open-card'
      className={cn(
        'min-w-0 bg-card',
        fill ? 'flex h-full min-h-0 flex-col' : 'rounded-xl border border-border'
      )}
    >
      <div className='flex flex-wrap items-center gap-2 px-3 py-2'>
        {!fill && (
          <span className='flex size-8 shrink-0 items-center justify-center rounded-lg bg-violet-50 text-violet-600 dark:bg-violet-500/15 dark:text-violet-400'>
            <Icons.gridView className='size-4' />
          </span>
        )}
        <div className='min-w-0 flex-1'>
          {/* The panel header already shows the title in fill mode. */}
          <div className='flex flex-wrap items-center gap-2'>
            {!fill && (
              <p className='truncate text-sm font-medium'>{spec.title || t('agent.untitledApp')}</p>
            )}
            <Badge variant='outline' className='shrink-0 px-1.5 py-0 text-xs font-medium'>
              {kindLabel(t, spec.kind)}
            </Badge>
          </div>
        </div>
        {appId && versions.length > 0 && (
          <label className='flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground'>
            <span className='sr-only'>{t('agent.appVersions')}</span>
            <select
              aria-label={t('agent.appVersions')}
              className='h-7 max-w-40 truncate rounded-md border border-border bg-background px-1.5 text-xs'
              value={previewVersionNo ?? 'latest'}
              onChange={(event) => {
                const value = event.target.value;
                setPreviewVersionNo(value === 'latest' ? null : Number.parseInt(value, 10));
              }}
            >
              <option value='latest'>
                {t('agent.appVersion', { n: versions[0]?.versionNo ?? 1 })} (
                {t('agent.appCurrentVersion')})
              </option>
              {versions.map((v) => (
                <option key={v.id} value={v.versionNo}>
                  {t('agent.appVersion', { n: v.versionNo })}
                  {v.state === 'published'
                    ? ` · ${t('agent.appPublished')}`
                    : ` · ${t('agent.appDraft')}`}
                </option>
              ))}
            </select>
          </label>
        )}
        {appId && previewVersionNo === null && (
          <Button
            size='sm'
            variant='outline'
            className='h-7 shrink-0 px-2 text-xs'
            disabled={publishMutation.isPending}
            onClick={() => publishMutation.mutate()}
          >
            {t('agent.appPublish')}
          </Button>
        )}
        {appId && previewVersion !== null && !previewVersion.isCurrent && (
          <Button
            size='sm'
            variant='outline'
            className='h-7 shrink-0 px-2 text-xs'
            disabled={rollbackMutation.isPending}
            onClick={() => rollbackMutation.mutate(previewVersion.versionNo)}
          >
            {t('agent.appRestoreVersion')}
          </Button>
        )}
      </div>
      <div className={cn(fill ? 'min-h-0 flex-1 border-t border-border/60' : 'px-3 pb-3')}>
        <AppSandbox source={previewSpec.source} title={previewSpec.title} fill={fill} />
      </div>
      {versionsQuery.isError && (
        <p className='text-muted-foreground px-3 pb-3 text-xs'>{t('agent.appVersionsFailed')}</p>
      )}
    </div>
  );
}
