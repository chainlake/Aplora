'use client';

import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import dynamic from '@/spa/dynamic';
import { scheduleWorkspaceChunksPrefetch } from '@/lib/route-prefetch';

function AgentLoadingFallback() {
  const { t } = useTranslation();
  return <div className='p-6 text-sm text-muted-foreground'>{t('agent.loading')}</div>;
}

const AiAgentViewPage = dynamic(() => import('./ai-agent-view'), {
  ssr: false,
  loading: () => <AgentLoadingFallback />
});

export default function AiAgentPage() {
  // Agent is the default landing page: warm the other workspace pages' JS
  // chunks while the browser is idle so the first switch to
  // overview / explorer / dashboards / models doesn't pay a cold chunk
  // download. Staged + data-free (see route-prefetch.ts); data warming
  // is step C and hooks into ai-agent-view where the workspaceId is known.
  useEffect(() => {
    scheduleWorkspaceChunksPrefetch();
  }, []);
  return <AiAgentViewPage />;
}
