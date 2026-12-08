'use client';

import * as React from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import Link from '@/spa/link';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';

import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { explorerTableDetailsQueryOptions } from '@/features/sql-editor/api/queries';
import { modelsQueryOptions, metricsQueryOptions } from '@/features/models/api/queries';
import {
  assembleGroundingBundle,
  extractTableRefs,
  type GroundingBundle
} from '../utils/recall-context';
import { fetchRecallContext } from '../utils/recall-context-client';

/**
 * Plan 016: grounding display for generated SQL (DataBuddy recall-context).
 * Collapsed by default (DESIGN §1.1: technical detail folds away). Expanding
 * tries the Gateway recall endpoint once, then falls back to locally
 * assembled tables + models/metrics from cached queries. KB excerpts only
 * ever come from the Gateway — the Console never invents them.
 */
export function GroundingSection({ sql, workspaceId }: { sql: string; workspaceId: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className='mt-2 min-w-0'>
      <CollapsibleTrigger
        render={
          <Button
            type='button'
            size='sm'
            variant='ghost'
            className='h-7 gap-1.5 px-2 text-xs'
            aria-expanded={open}
          >
            <Icons.info data-icon='inline-start' className='size-3.5' />
            {t('agent.grounding')}
            <Icons.chevronDown
              className={`size-3 transition-transform ${open ? 'rotate-180' : ''}`}
            />
          </Button>
        }
      />
      <CollapsibleContent className='min-w-0'>
        {open && <GroundingLoader sql={sql} workspaceId={workspaceId} />}
      </CollapsibleContent>
    </Collapsible>
  );
}

function GroundingLoader({ sql, workspaceId }: { sql: string; workspaceId: string }) {
  const { t } = useTranslation();
  const routes = useWorkspaceRoutes();
  const refs = React.useMemo(() => extractTableRefs(sql), [sql]);
  const [gateway, setGateway] = React.useState<GroundingBundle | null | undefined>(undefined);

  React.useEffect(() => {
    if (refs.length === 0) {
      setGateway(null);
      return;
    }
    let cancelled = false;
    void fetchRecallContext({
      tables: refs.map(
        (ref) => `${ref.database}.${ref.schema ? `${ref.schema}.` : ''}${ref.table}`
      ),
      question: sql.slice(0, 500),
      v: 1
    }).then((bundle) => {
      if (!cancelled) setGateway(bundle);
    });
    return () => {
      cancelled = true;
    };
  }, [refs, sql]);

  const detailQueries = useQueries({
    queries: refs.map((ref) => ({
      ...explorerTableDetailsQueryOptions(workspaceId, ref.database, ref.table, ref.schema, null),
      enabled: gateway === null && Boolean(workspaceId)
    }))
  });
  const modelsQuery = useQuery({ ...modelsQueryOptions(), enabled: gateway === null });
  const metricsQuery = useQuery({ ...metricsQueryOptions(), enabled: gateway === null });

  const bundle = React.useMemo<GroundingBundle | null>(() => {
    if (gateway !== null) return gateway ?? null;
    if (refs.length === 0) {
      return { v: 1, source: 'local', tables: [], metrics: [], docs: [] };
    }
    const tableColumns: Record<string, Array<{ name: string; type?: string }>> = {};
    refs.forEach((ref, index) => {
      const details = detailQueries[index]?.data;
      if (details) {
        tableColumns[`${ref.database}.${ref.schema ?? ''}.${ref.table}`.toLowerCase()] = (
          details.columns ?? []
        ).map((column) => ({ name: column.name, type: column.type }));
      }
    });
    return assembleGroundingBundle({
      refs,
      tableColumns,
      models: (modelsQuery.data ?? []).map((model) => ({
        id: model.id,
        name: model.name,
        baseTable: model.baseTable
      })),
      metrics: (metricsQuery.data ?? []).map((metric) => ({
        name: metric.name,
        formula: metric.formula ?? undefined,
        modelId: metric.modelId
      }))
    });
  }, [gateway, refs, detailQueries, modelsQuery.data, metricsQuery.data]);

  if (gateway === undefined || (gateway === null && detailQueries.some((q) => q.isLoading))) {
    return (
      <p className='text-muted-foreground flex items-center gap-1.5 px-2 py-1 text-xs'>
        <Icons.spinner className='size-3.5 animate-spin' /> {t('agent.groundingLoading')}
      </p>
    );
  }
  if (!bundle) return null;
  return <GroundingCard bundle={bundle} workspaceId={workspaceId} catalogBase={routes?.catalog} />;
}

export function GroundingCard({
  bundle,
  workspaceId,
  catalogBase
}: {
  bundle: GroundingBundle;
  workspaceId: string;
  catalogBase?: string;
}) {
  const { t } = useTranslation();
  void workspaceId;
  if (bundle.tables.length === 0 && bundle.metrics.length === 0 && bundle.docs.length === 0) {
    return <p className='text-muted-foreground px-2 py-1 text-xs'>{t('agent.groundingEmpty')}</p>;
  }
  return (
    <div className='mt-1 flex min-w-0 flex-col gap-1.5 rounded-lg border border-border/60 p-2'>
      {bundle.source === 'local' && (
        <p className='text-muted-foreground text-xs'>{t('agent.groundingLocalNote')}</p>
      )}
      {bundle.tables.map((table) => (
        <div key={`${table.database}.${table.name}`} className='min-w-0 text-xs'>
          <div className='flex min-w-0 items-center gap-1.5'>
            <Icons.table className='text-muted-foreground size-3.5 shrink-0' />
            {catalogBase ? (
              <Link
                href={`${catalogBase}?database=${encodeURIComponent(table.database ?? '')}&table=${encodeURIComponent(table.name)}`}
                className='text-primary-strong min-w-0 truncate underline-offset-2 hover:underline'
              >
                {table.database ? `${table.database}.${table.name}` : table.name}
              </Link>
            ) : (
              <span className='min-w-0 truncate font-medium'>
                {table.database ? `${table.database}.${table.name}` : table.name}
              </span>
            )}
            <span className='text-muted-foreground shrink-0'>
              {t('agent.groundingColumns', { count: table.columns.length })}
            </span>
          </div>
          {table.columns.length > 0 && (
            <p className='text-muted-foreground mt-0.5 truncate font-mono text-xs'>
              {table.columns
                .slice(0, 8)
                .map((column) => column.name)
                .join(', ')}
              {table.columns.length > 8 ? '…' : ''}
            </p>
          )}
        </div>
      ))}
      {bundle.metrics.map((metric) => (
        <div key={metric.name} className='flex min-w-0 items-center gap-1.5 text-xs'>
          <Icons.chartLine className='text-muted-foreground size-3.5 shrink-0' />
          <span className='min-w-0 truncate font-medium'>{metric.name}</span>
          {metric.formula && (
            <span className='text-muted-foreground truncate font-mono'>{metric.formula}</span>
          )}
          {metric.modelName && (
            <span className='text-muted-foreground shrink-0'>· {metric.modelName}</span>
          )}
        </div>
      ))}
      {bundle.docs.map((doc) => (
        <div key={doc.fileId} className='flex min-w-0 items-center gap-1.5 text-xs'>
          <Icons.post className='text-muted-foreground size-3.5 shrink-0' />
          <span className='min-w-0 truncate'>{doc.name}</span>
          <span className='text-muted-foreground truncate'>{doc.excerpt}</span>
        </div>
      ))}
    </div>
  );
}
