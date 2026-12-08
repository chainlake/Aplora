'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Skeleton } from '@/components/ui/skeleton';
import { ErrorState } from '@/components/ui/error-state';
import { knowledgeDetailQueryOptions } from '@/features/knowledge/api/queries';
import { knowledgeDownloadUrl } from '@/features/knowledge/api/service';
import type { KnowledgeDetail } from '@/features/knowledge/api/types';
import {
  ActivityPane,
  ContentPane,
  DetailsPane,
  PreviewPane
} from '@/features/knowledge/components/knowledge-drawer';
import { CatalogFileKnowledgeTab } from './catalog-file-knowledge-tab';
import { LearningBadge } from '@/features/knowledge/components/learning-badge';
import { useAgentPanel } from '@/features/ai-agent/components/agent-panel';
import Link from '@/spa/link';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { cn } from '@/lib/utils';
import { volumeFoldersQueryOptions } from '../api/volumes';
import { volumeFqn } from '../lib/catalog-fqn';
import { CatalogFqnLine } from './catalog-fqn-line';

/**
 * Volume file detail in the Catalog. Read-only consumption surface: the
 * file's classification, ingestion status, and the extracted content the
 * Gateway already derived. Editing stays out — the source of truth is the
 * original file in the Volume; Knowledge browses it read-only.
 */
export function CatalogFileDetail({
  fileId,
  workspaceId,
  isFavorite,
  onToggleFavorite
}: {
  fileId: string;
  workspaceId: string;
  isFavorite: boolean;
  onToggleFavorite: () => void;
}) {
  const { t } = useTranslation();
  const routes = useWorkspaceRoutes();
  const agentPanel = useAgentPanel();
  const [copied, setCopied] = React.useState(false);
  const detailQuery = useQuery({
    ...knowledgeDetailQueryOptions(fileId),
    refetchInterval: (query) => (query.state.data?.status === 'processing' ? 3000 : false)
  });
  const detail = detailQuery.data as KnowledgeDetail | undefined;
  const foldersQuery = useQuery(volumeFoldersQueryOptions());
  const folderPath =
    detail?.folderId != null
      ? (foldersQuery.data?.find((f) => f.id === detail.folderId)?.path ?? null)
      : null;

  async function copyName() {
    if (!detail) return;
    try {
      await navigator.clipboard.writeText(detail.name);
    } catch {
      const area = document.createElement('textarea');
      area.value = detail.name;
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      document.body.removeChild(area);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  if (detailQuery.isLoading) {
    return (
      <div className='space-y-3'>
        <Skeleton className='h-6 w-48' />
        <Skeleton className='h-64 w-full' />
      </div>
    );
  }
  if (detailQuery.error instanceof Error) {
    return <ErrorState error={detailQuery.error} onRetry={() => void detailQuery.refetch()} />;
  }
  if (!detail) return null;

  const isTabular = detail.kind === 'table';

  return (
    <div className='flex h-full min-h-0 flex-col gap-3'>
      <div className='flex flex-wrap items-start justify-between gap-2'>
        <div className='min-w-0'>
          <div className='flex flex-wrap items-center gap-2'>
            <Icons.inbox className='text-muted-foreground size-4 shrink-0' />
            <h2 className='truncate text-sm font-semibold'>{detail.name}</h2>
            <Button
              size='sm'
              variant='ghost'
              className='h-7 w-7 px-0'
              onClick={() => void copyName()}
              aria-label={t('catalog.copyName')}
            >
              {copied ? <Icons.check className='size-3.5' /> : <Icons.copy className='size-3.5' />}
            </Button>
            <Button
              size='sm'
              variant='ghost'
              className='h-7 w-7 px-0'
              onClick={onToggleFavorite}
              aria-label={t('catalog.toggleFavorite')}
              aria-pressed={isFavorite}
            >
              <Icons.star
                className={cn('size-3.5', isFavorite && 'fill-amber-400 text-amber-400')}
              />
            </Button>
            <Badge variant='outline' className='gap-1'>
              {isTabular ? (
                <>
                  <Icons.table className='size-3' />
                  {t('catalog.volume.classification.dataPrep')}
                </>
              ) : (
                <>
                  <Icons.bookOpen className='size-3' />
                  {t('catalog.volume.classification.knowledge')}
                </>
              )}
            </Badge>
            {detail.status === 'ready' ? (
              <Badge variant='secondary' className='gap-1'>
                <Icons.circleCheck className='size-3' />
                {t('knowledge.statusFilterReady')}
              </Badge>
            ) : (
              <LearningBadge status={detail.status} />
            )}
          </div>
          <p className='text-muted-foreground mt-1 text-xs'>
            {t('catalog.file.volumeLocation')} · {detail.mime}
          </p>
          <CatalogFqnLine fqn={volumeFqn(folderPath, detail.name)} className='mt-1' />
        </div>
        <div className='flex flex-wrap gap-1.5'>
          <Button
            size='sm'
            variant='outline'
            onClick={() =>
              agentPanel.open({
                presetPrompt: `I have a question about the file "${detail.name}" (file id ${detail.fileId}). `
              })
            }
          >
            <Icons.sparkles className='size-3.5' />
            {t('knowledge.askAgent')}
          </Button>
          <Button
            size='sm'
            variant='outline'
            onClick={() => window.open(knowledgeDownloadUrl(detail.fileId), '_blank', 'noopener')}
          >
            <Icons.download className='size-3.5' />
            {t('knowledge.download')}
          </Button>
          {routes && (
            <Link
              href={`${routes.knowledge}?file=${encodeURIComponent(detail.fileId)}`}
              className='hover:bg-accent border-border inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border px-3 text-xs font-medium'
            >
              <Icons.externalLink className='size-3.5' />
              {t('catalog.file.openInKnowledge')}
            </Link>
          )}
        </div>
      </div>

      <Tabs defaultValue='preview' className='flex min-h-0 flex-1 flex-col'>
        <TabsList className='justify-start rounded-none border-b bg-transparent px-0'>
          <TabsTrigger value='preview'>{t('knowledge.tabPreview')}</TabsTrigger>
          <TabsTrigger value='content'>{t('knowledge.tabContent')}</TabsTrigger>
          <TabsTrigger value='knowledge'>{t('catalog.file.tabKnowledge')}</TabsTrigger>
          <TabsTrigger value='details'>{t('knowledge.tabDetails')}</TabsTrigger>
          <TabsTrigger value='activity'>{t('knowledge.tabActivity')}</TabsTrigger>
        </TabsList>
        <TabsContent value='preview' className='mt-3 min-h-0 flex-1 overflow-y-auto'>
          {detail && <PreviewPane detail={detail} />}
        </TabsContent>
        <TabsContent value='content' className='mt-3 min-h-0 flex-1 overflow-y-auto'>
          <ContentPane
            fileId={fileId}
            kind={detail.kind}
            workspaceId={workspaceId}
            detail={detail}
          />
        </TabsContent>
        <TabsContent value='knowledge' className='mt-3 min-h-0 flex-1 overflow-y-auto'>
          <CatalogFileKnowledgeTab fileId={fileId} />
        </TabsContent>
        <TabsContent value='details' className='mt-3 min-h-0 flex-1 overflow-y-auto'>
          <DetailsPane detail={detail} />
        </TabsContent>
        <TabsContent value='activity' className='mt-3 min-h-0 flex-1 overflow-y-auto'>
          <ActivityPane fileId={fileId} workspaceId={workspaceId} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
