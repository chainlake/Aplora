'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { ErrorState } from '@/components/ui/error-state';
import { Skeleton } from '@/components/ui/skeleton';
import { userFacingError } from '@/lib/user-error';
import { knowledgeDetailQueryOptions, knowledgeKeys } from '@/features/knowledge/api/queries';
import {
  bindKnowledgeFile,
  getKnowledgeBinding,
  knowledgeDownloadUrl,
  reindexKnowledgeFile,
  unbindKnowledgeFile
} from '@/features/knowledge/api/service';
import type { KnowledgeDetail } from '@/features/knowledge/api/types';
import { LearningBadge } from '@/features/knowledge/components/learning-badge';
import { useAgentPanel } from '@/features/ai-agent/components/agent-panel';
import Link from '@/spa/link';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';

/**
 * File Knowledge tab: the binding surface. Knowledge is a capability bound
 * to the asset, not a file type — the same file can be consumed by Data
 * Prep and bound to Knowledge without copying. Binding state lives in the
 * Gateway (independent relation); processing state derives from the
 * documents row (backend truth). Unbinding deletes derived index data
 * only — the original Volume file is untouched.
 */
export function CatalogFileKnowledgeTab({ fileId }: { fileId: string }) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const bindingQuery = useQuery({
    queryKey: [...knowledgeKeys.detail(fileId), 'binding'],
    queryFn: () => getKnowledgeBinding(fileId),
    refetchInterval: (query) => {
      const processing = query.state.data?.processing;
      return processing && !['ready', 'failed'].includes(processing.status) ? 3000 : false;
    }
  });
  const binding = bindingQuery.data;
  const [unbinding, setUnbinding] = React.useState(false);
  const [busy, setBusy] = React.useState<'bind' | 'reindex' | null>(null);

  async function refresh() {
    await queryClient.invalidateQueries({ queryKey: knowledgeKeys.detail(fileId) });
    await bindingQuery.refetch();
    await queryClient.invalidateQueries({ queryKey: knowledgeKeys.all });
  }

  async function handleBind() {
    setBusy('bind');
    try {
      await bindKnowledgeFile(fileId);
      toast.success(t('catalog.binding.bound'));
      await refresh();
    } catch (error) {
      toast.error(userFacingError(error, String(error)));
    } finally {
      setBusy(null);
    }
  }

  async function handleReindex() {
    setBusy('reindex');
    try {
      await reindexKnowledgeFile(fileId);
      toast.success(t('catalog.volume.retryStarted'));
      await refresh();
    } catch (error) {
      toast.error(userFacingError(error, String(error)));
    } finally {
      setBusy(null);
    }
  }

  async function handleUnbind() {
    try {
      await unbindKnowledgeFile(fileId);
      toast.success(t('catalog.binding.unbound'));
      setUnbinding(false);
      await refresh();
    } catch (error) {
      toast.error(userFacingError(error, String(error)));
    }
  }

  if (bindingQuery.isLoading) return <Skeleton className='h-48 w-full' />;
  if (bindingQuery.error instanceof Error) {
    return <ErrorState error={bindingQuery.error} onRetry={() => void bindingQuery.refetch()} />;
  }
  if (!binding) return null;

  const processing = binding.processing;

  return (
    <div className='space-y-4'>
      <div className='flex flex-wrap items-center gap-2'>
        {binding.bound ? (
          <Badge variant='secondary' className='gap-1'>
            <Icons.sparkles className='size-3' />
            {t('catalog.binding.boundBadge')}
          </Badge>
        ) : (
          <Badge variant='outline' className='gap-1'>
            <Icons.post className='size-3' />
            {t('catalog.binding.unboundBadge')}
          </Badge>
        )}
        {!binding.indexable && (
          <span className='text-muted-foreground text-xs'>{t('catalog.binding.notIndexable')}</span>
        )}
        <span className='flex-1' />
        {!binding.bound && binding.indexable && (
          <Button
            size='sm'
            onClick={() => void handleBind()}
            disabled={busy !== null}
            aria-busy={busy === 'bind'}
          >
            <Icons.sparkles className='size-3.5' />
            {t('catalog.binding.bind')}
          </Button>
        )}
        {binding.bound && (
          <>
            <Button
              size='sm'
              variant='outline'
              onClick={() => void handleReindex()}
              disabled={busy !== null}
              aria-busy={busy === 'reindex'}
            >
              <Icons.refresh className='size-3.5' />
              {t('catalog.binding.reprocess')}
            </Button>
            <Button
              size='sm'
              variant='outline'
              className='hover:text-destructive'
              onClick={() => setUnbinding(true)}
            >
              <Icons.close className='size-3.5' />
              {t('catalog.binding.unbind')}
            </Button>
          </>
        )}
      </div>

      {!binding.bound && binding.indexable && (
        <p className='text-muted-foreground text-xs'>{t('catalog.binding.bindHint')}</p>
      )}

      {processing && (
        <dl className='grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-3'>
          <div>
            <dt className='text-muted-foreground'>{t('catalog.binding.indexStatus')}</dt>
            <dd className='mt-0.5'>
              {processing.status === 'ready' ? (
                <Badge variant='secondary' className='gap-1'>
                  <Icons.circleCheck className='size-3' />
                  {t('knowledge.statusFilterReady')}
                </Badge>
              ) : processing.status === 'failed' ? (
                <Badge variant='destructive'>{t('knowledge.indexFailed')}</Badge>
              ) : (
                <LearningBadge status='processing' />
              )}
            </dd>
          </div>
          <div>
            <dt className='text-muted-foreground'>{t('catalog.binding.chunks')}</dt>
            <dd className='mt-0.5 tabular-nums'>
              {processing.chunkCount.toLocaleString(i18n.language)}
            </dd>
          </div>
          <div>
            <dt className='text-muted-foreground'>{t('catalog.binding.attempts')}</dt>
            <dd className='mt-0.5 tabular-nums'>{processing.attempts}</dd>
          </div>
          <div>
            <dt className='text-muted-foreground'>{t('knowledge.fieldParser')}</dt>
            <dd className='mt-0.5 font-mono'>
              {processing.parserVersion ?? t('knowledge.notAvailable')}
            </dd>
          </div>
          <div>
            <dt className='text-muted-foreground'>{t('catalog.binding.indexStarted')}</dt>
            <dd className='mt-0.5'>
              {new Date(processing.startedAt).toLocaleString(i18n.language)}
            </dd>
          </div>
          <div>
            <dt className='text-muted-foreground'>{t('catalog.binding.indexUpdated')}</dt>
            <dd className='mt-0.5'>
              {new Date(processing.updatedAt).toLocaleString(i18n.language)}
            </dd>
          </div>
          {processing.error && (
            <div className='col-span-full'>
              <dt className='text-muted-foreground'>{t('catalog.binding.indexError')}</dt>
              <dd className='text-destructive mt-0.5 break-words'>{processing.error}</dd>
            </div>
          )}
        </dl>
      )}

      {binding.binding && (
        <p className='text-muted-foreground text-xs'>
          {binding.binding.status === 'active'
            ? t('catalog.binding.boundSince', {
                date: new Date(binding.binding.created_at).toLocaleString(i18n.language)
              })
            : t('catalog.binding.unboundAt', {
                date: new Date(binding.binding.updated_at).toLocaleString(i18n.language)
              })}
        </p>
      )}

      <ConfirmDeleteDialog
        open={unbinding}
        onOpenChange={setUnbinding}
        title={t('catalog.binding.unbindTitle')}
        description={t('catalog.binding.unbindBody')}
        confirmLabel={t('catalog.binding.unbindConfirm')}
        onConfirm={() => void handleUnbind()}
      />
    </div>
  );
}
