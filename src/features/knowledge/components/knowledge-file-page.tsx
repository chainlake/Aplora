'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { useParams } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Icons } from '@/components/icons';
import { useAgentPanel } from '@/features/ai-agent/components/agent-panel';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import Link from '@/spa/link';
import { formatBytes } from '@/lib/utils';

import { knowledgeDownloadUrl } from '../api/service';
import { knowledgeDetailQueryOptions } from '../api/queries';
import { ActivityPane, ContentPane, DetailsPane, PreviewPane } from './knowledge-drawer';

/**
 * Full-page file view (`/w/:workspaceId/knowledge/:fileId`) — same four tabs
 * as the drawer, for deep links and wide tables. READ-ONLY: knowledge is a
 * consumption surface; upload / delete / reprocess live in the Volume
 * (Catalog), which is the only ingestion entry point.
 */
export function KnowledgeFilePage() {
  const { t } = useTranslation();
  const { fileId } = useParams();
  const routes = useWorkspaceRoutes();
  const workspaceId = routes?.workspaceId ?? '';
  const { open: openAgent } = useAgentPanel();
  const [tab, setTab] = React.useState('preview');

  const detailQuery = useQuery({
    ...knowledgeDetailQueryOptions(fileId ?? ''),
    enabled: !!fileId,
    refetchInterval: (query) => (query.state.data?.status === 'processing' ? 3000 : false)
  });
  const detail = detailQuery.data;
  const backHref = routes?.knowledge ?? `/w/${workspaceId}/knowledge`;

  const handleAskAgent = () => {
    if (!detail) return;
    openAgent({
      presetPrompt: `I have a question about the file "${detail.name}" (file id ${detail.fileId}). `
    });
  };

  if (detailQuery.isLoading || !detail) {
    return (
      <div className='mx-auto w-full max-w-4xl space-y-3 px-4 py-6 md:px-8'>
        <Skeleton className='h-6 w-1/3' />
        <Skeleton className='h-4 w-1/2' />
        <Skeleton className='h-96 w-full' />
      </div>
    );
  }

  return (
    <div className='mx-auto w-full max-w-4xl px-4 py-6 md:px-8'>
      <Link
        href={backHref}
        className='text-muted-foreground mb-3 inline-flex items-center gap-1 text-sm hover:underline'
      >
        <Icons.arrowLeft className='size-3.5' />
        {t('nav.knowledge')}
      </Link>
      <h1 className='text-lg font-semibold break-all'>{detail.name}</h1>
      <p className='text-muted-foreground mt-0.5 text-sm'>
        {formatBytes(detail.sizeBytes)} ·{' '}
        {detail.usageMode === 'query' ? t('knowledge.useQuery') : t('knowledge.useSearch')} ·{' '}
        {detail.status === 'ready'
          ? t('knowledge.statusFilterReady')
          : detail.status === 'failed'
            ? t('knowledge.indexFailed')
            : detail.status === 'ephemeral'
              ? t('agentV2.ephemeralOnly')
              : t('knowledge.statusFilterProcessing')}
      </p>
      <div className='mt-3 flex flex-wrap gap-1.5'>
        <Button size='sm' onClick={handleAskAgent}>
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
            href={`${routes.catalog}?volume=1`}
            className='border-border hover:bg-accent inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border px-3 text-xs font-medium'
          >
            <Icons.inbox className='size-3.5' />
            {t('catalog.file.openInVolume')}
          </Link>
        )}
      </div>

      <Tabs value={tab} onValueChange={setTab} className='mt-4'>
        <TabsList>
          <TabsTrigger value='preview'>{t('knowledge.tabPreview')}</TabsTrigger>
          <TabsTrigger value='content'>{t('knowledge.tabContent')}</TabsTrigger>
          <TabsTrigger value='details'>{t('knowledge.tabDetails')}</TabsTrigger>
          <TabsTrigger value='activity'>{t('knowledge.tabActivity')}</TabsTrigger>
        </TabsList>
        <div className='mt-3'>
          {detail.status === 'failed' && detail.error && (
            <p className='text-destructive bg-destructive/10 mb-3 rounded-lg p-2.5 text-sm'>
              {detail.error}
            </p>
          )}
          <TabsContent value='preview' className='mt-0'>
            <p className='bg-muted mb-3 rounded-lg p-2.5 text-sm text-muted-foreground leading-relaxed'>
              {t('knowledge.previewFromOriginal')}
            </p>
            <PreviewPane detail={detail} />
          </TabsContent>
          <TabsContent value='content' className='mt-0'>
            <ContentPane
              fileId={detail.fileId}
              kind={detail.kind}
              workspaceId={workspaceId}
              detail={detail}
            />
          </TabsContent>
          <TabsContent value='details' className='mt-0'>
            <DetailsPane detail={detail} />
          </TabsContent>
          <TabsContent value='activity' className='mt-0'>
            <ActivityPane fileId={detail.fileId} workspaceId={workspaceId} />
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );
}
