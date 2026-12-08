'use client';

import { useAui, useAuiState } from '@assistant-ui/react';
import { useQuery } from '@tanstack/react-query';
import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { Icons } from '@/components/icons';
import { listKnowledgeFiles } from '@/features/knowledge/api/service';
import {
  explorerConnectionsQueryOptions,
  explorerDatabasesQueryOptions,
  explorerTablesQueryOptions
} from '@/features/sql-editor/api/queries';
import {
  getRecentUploads,
  threadWorkspaceQueryOptions,
  type OutgoingMention
} from '../../utils/workspace';
import { useMentions } from './mention-context';

export interface PickTarget {
  label: string;
  hint: string;
  target: OutgoingMention;
  kind: string;
  mime: string;
}

/**
 * Shared data layer for the composer context menu: thread uploads, recent
 * uploads, knowledge docs and data connections. `enabled` gates the
 * on-demand queries (the menu passes its open state) so a mounted-but-
 * closed menu costs nothing; the workspace query is cache-shared with the
 * context bar and stays ungated like before.
 */
export function useMentionSources({
  workspaceId,
  threadId,
  enabled = true
}: {
  workspaceId: string;
  threadId: string | null;
  enabled?: boolean;
}) {
  const { t } = useTranslation();

  const workspaceQuery = useQuery(threadWorkspaceQueryOptions(workspaceId, threadId));
  const recentQuery = useQuery({
    queryKey: ['ai-agent', 'recent-uploads', threadId],
    queryFn: () => (threadId ? getRecentUploads(threadId, 20) : Promise.resolve([])),
    enabled: enabled && Boolean(threadId),
    staleTime: 15_000
  });
  const knowledgeQuery = useQuery({
    queryKey: ['mention', 'knowledge'],
    queryFn: () => listKnowledgeFiles({}),
    enabled,
    staleTime: 30_000
  });
  const connectionsQuery = useQuery({
    ...explorerConnectionsQueryOptions(workspaceId),
    enabled
  });

  const threadFiles: PickTarget[] = React.useMemo(
    () =>
      (workspaceQuery.data ?? [])
        .filter((i) => i.itemType === 'upload')
        .map((i) => ({
          label: i.itemType === 'upload' ? i.name : i.refId,
          hint: t('workspace.mentionInThread'),
          target: { type: 'upload' as const, id: i.refId },
          kind: i.kind,
          mime: i.mime
        })),
    [workspaceQuery.data, t]
  );
  const recentFiles: PickTarget[] = React.useMemo(
    () =>
      (recentQuery.data ?? []).map((f) => ({
        label: f.name,
        hint: t('workspace.mentionRecent'),
        target: { type: 'upload' as const, id: f.fileId },
        kind: f.kind,
        mime: f.mime
      })),
    [recentQuery.data, t]
  );
  const knowledgeDocs: PickTarget[] = React.useMemo(
    () =>
      (knowledgeQuery.data?.files ?? [])
        .filter((f) => f.kind !== 'table')
        .map((f) => ({
          label: f.name,
          hint: t('workspace.mentionDoc'),
          target: { type: 'knowledge_doc' as const, id: f.fileId },
          kind: f.kind,
          mime: f.mime
        })),
    [knowledgeQuery.data, t]
  );
  const connections = connectionsQuery.data ?? [];

  return {
    threadFiles,
    recentFiles,
    knowledgeDocs,
    connections,
    filesCount: threadFiles.length + recentFiles.length,
    knowledgeCount: knowledgeDocs.length,
    // Tables drill starts at connections; the row shows the connection
    // count (per-table counts would need N extra queries).
    tablesCount: connections.length,
    filesPending: workspaceQuery.isLoading || recentQuery.isLoading,
    knowledgePending: knowledgeQuery.isLoading,
    tablesPending: connectionsQuery.isLoading
  };
}

/**
 * Stage a `@label` chip and insert `@label` text into the composer;
 * `onDone` (menu close) runs after. The send path resolves labels back to
 * mention targets, so the composer keeps working on plain text.
 */
export function useMentionPick() {
  const { addMention } = useMentions();
  const aui = useAui();
  const composerText = useAuiState((s) => s.composer.text);
  return React.useCallback(
    (label: string, target: OutgoingMention, onDone?: () => void) => {
      addMention(label, target);
      const base =
        composerText.endsWith(' ') || composerText.length === 0 ? composerText : `${composerText} `;
      try {
        aui.thread.composer().setText(`${base}@${label} `);
      } catch {
        // Composer unavailable (unmounted mid-pick) — chip still staged.
      }
      onDone?.();
    },
    [addMention, aui, composerText]
  );
}

export function TableDrill({
  workspaceId,
  connections,
  enabled = true,
  onPick
}: {
  workspaceId: string;
  connections: { id: string; name: string }[];
  enabled?: boolean;
  onPick: (label: string, target: OutgoingMention) => void;
}) {
  const { t } = useTranslation();
  const [connId, setConnId] = React.useState<string | null>(null);
  const [database, setDatabase] = React.useState<string | null>(null);
  const databasesQuery = useQuery({
    ...explorerDatabasesQueryOptions(workspaceId, connId),
    enabled: enabled && Boolean(connId)
  });
  const tablesQuery = useQuery({
    ...explorerTablesQueryOptions(workspaceId, database ?? '', undefined, connId),
    enabled: enabled && Boolean(connId && database)
  });
  const databasesNode = databasesQuery.data as
    | { databases?: { name: string }[] }
    | { name: string }[]
    | undefined;
  const databases: string[] = Array.isArray(databasesNode)
    ? databasesNode.map((d) => d.name)
    : (databasesNode?.databases ?? []).map((d) => d.name);
  const tables = tablesQuery.data ?? [];
  const crumbs: string[] = [];
  if (connId) crumbs.push(connections.find((c) => c.id === connId)?.name ?? connId);
  if (database) crumbs.push(database);
  return (
    <div className='max-h-64 overflow-y-auto p-1'>
      {crumbs.length > 0 ? (
        <div className='flex items-center gap-1 px-2 py-1 text-dense text-muted-foreground'>
          <button
            type='button'
            className='cursor-pointer hover:text-foreground'
            onClick={() => {
              setDatabase(null);
              setConnId(null);
            }}
          >
            {t('workspace.mentionAllConnections')}
          </button>
          {crumbs.map((c) => (
            <span key={c} className='truncate'>
              / {c}
            </span>
          ))}
        </div>
      ) : null}
      {!connId &&
        connections.map((c) => (
          <RowButton key={c.id} label={c.name} onClick={() => setConnId(c.id)} />
        ))}
      {connId &&
        !database &&
        databases.map((d) => <RowButton key={d} label={d} onClick={() => setDatabase(d)} />)}
      {connId &&
        database &&
        tables.map((tb) => (
          <RowButton
            key={tb.name}
            label={tb.name}
            hint={t('workspace.mentionTable')}
            onClick={() =>
              onPick(`${database}.${tb.name}`, {
                type: 'db_table',
                ref: {
                  dataConnectionId: connId as string,
                  database: database as string,
                  table: tb.name
                }
              })
            }
          />
        ))}
      {!connId && connections.length === 0 ? (
        <p className='px-2 py-4 text-center text-xs text-muted-foreground'>
          {t('workspace.mentionEmpty')}
        </p>
      ) : null}
    </div>
  );
}

function RowButton({
  label,
  hint,
  onClick
}: {
  label: string;
  hint?: string;
  onClick: () => void;
}) {
  return (
    <button
      type='button'
      onClick={onClick}
      className='hover:bg-muted flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left'
    >
      <Icons.database className='size-3.5 shrink-0 text-muted-foreground' />
      <span className='min-w-0 flex-1 truncate text-sm'>{label}</span>
      {hint ? <span className='shrink-0 text-dense text-muted-foreground'>{hint}</span> : null}
    </button>
  );
}
