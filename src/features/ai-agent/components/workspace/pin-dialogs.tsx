'use client';

import { useQuery } from '@tanstack/react-query';
import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { Icons } from '@/components/icons';
import { Modal } from '@/components/ui/modal';
import { listKnowledgeFiles } from '@/features/knowledge/api/service';
import {
  explorerConnectionsQueryOptions,
  explorerDatabasesQueryOptions,
  explorerTablesQueryOptions
} from '@/features/sql-editor/api/queries';
import { getRecentUploads, pinWorkspaceItem, type PinTarget } from '../../utils/workspace';

function useDebounced(value: string, ms = 200): string {
  const [debounced, setDebounced] = React.useState(value);
  React.useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

function DialogShell({
  title,
  description,
  open,
  onClose,
  children
}: {
  title: string;
  description: string;
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <Modal title={title} description={description} isOpen={open} onClose={onClose}>
      <div className='max-h-80 overflow-y-auto'>{children}</div>
    </Modal>
  );
}

function SearchRow({
  value,
  onChange,
  placeholder
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
}) {
  return (
    <input
      type='text'
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      aria-label={placeholder}
      className='mb-2 w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-sm outline-none placeholder:text-muted-foreground focus:ring-1 focus:ring-ring'
    />
  );
}

function PickRow({
  label,
  hint,
  onPick,
  disabled
}: {
  label: string;
  hint?: string;
  onPick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type='button'
      disabled={disabled}
      onClick={onPick}
      className='hover:bg-muted flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left disabled:cursor-default disabled:opacity-50'
    >
      <Icons.page className='size-4 shrink-0 text-muted-foreground' />
      <span className='min-w-0 flex-1 truncate text-sm'>{label}</span>
      {hint ? <span className='shrink-0 text-dense text-muted-foreground'>{hint}</span> : null}
    </button>
  );
}

export function KnowledgePinDialog({
  workspaceId,
  threadId,
  open,
  onClose,
  onPinned
}: {
  workspaceId: string;
  threadId: string | null;
  open: boolean;
  onClose: () => void;
  onPinned: () => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = React.useState('');
  const debounced = useDebounced(query);
  const [busy, setBusy] = React.useState<string | null>(null);
  const knowledgeQuery = useQuery({
    queryKey: ['mention', 'knowledge'],
    queryFn: () => listKnowledgeFiles({}),
    enabled: open,
    staleTime: 30_000
  });
  const files = React.useMemo(() => {
    const all = knowledgeQuery.data?.files ?? [];
    const q = debounced.trim().toLowerCase();
    return all.filter((f) => f.kind !== 'table' && (!q || f.name.toLowerCase().includes(q)));
  }, [knowledgeQuery.data, debounced]);

  async function pin(fileId: string) {
    if (!threadId || busy) return;
    setBusy(fileId);
    try {
      await pinWorkspaceItem(workspaceId, threadId, { itemType: 'knowledge_doc', fileId });
      onPinned();
      onClose();
    } finally {
      setBusy(null);
    }
  }

  return (
    <DialogShell
      title={t('workspace.pinKnowledgeTitle')}
      description={t('workspace.pinKnowledgeDesc')}
      open={open}
      onClose={onClose}
    >
      <SearchRow value={query} onChange={setQuery} placeholder={t('workspace.mentionSearch')} />
      {knowledgeQuery.isLoading ? (
        <p className='py-4 text-center text-xs text-muted-foreground'>{t('workspace.loading')}</p>
      ) : files.length === 0 ? (
        <p className='py-4 text-center text-xs text-muted-foreground'>
          {t('workspace.mentionEmpty')}
        </p>
      ) : (
        files.map((f) => (
          <PickRow
            key={f.fileId}
            label={f.name}
            hint={f.kind}
            onPick={() => void pin(f.fileId)}
            disabled={busy !== null}
          />
        ))
      )}
    </DialogShell>
  );
}

export function TablePinDialog({
  workspaceId,
  threadId,
  open,
  onClose,
  onPinned
}: {
  workspaceId: string;
  threadId: string | null;
  open: boolean;
  onClose: () => void;
  onPinned: () => void;
}) {
  const { t } = useTranslation();
  const [connId, setConnId] = React.useState<string | null>(null);
  const [database, setDatabase] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const connectionsQuery = useQuery({
    ...explorerConnectionsQueryOptions(workspaceId),
    enabled: open
  });
  const databasesQuery = useQuery({
    ...explorerDatabasesQueryOptions(workspaceId, connId),
    enabled: open && Boolean(connId)
  });
  const tablesQuery = useQuery({
    ...explorerTablesQueryOptions(workspaceId, database ?? '', undefined, connId),
    enabled: open && Boolean(connId && database)
  });
  const connections = connectionsQuery.data ?? [];
  const databasesNode = databasesQuery.data as
    | { databases?: { name: string }[] }
    | { name: string }[]
    | undefined;
  const databases: string[] = Array.isArray(databasesNode)
    ? databasesNode.map((d) => d.name)
    : (databasesNode?.databases ?? []).map((d) => d.name);
  const tables = tablesQuery.data ?? [];

  async function pin(table: string) {
    if (!threadId || !connId || !database || busy) return;
    setBusy(true);
    try {
      const target: PinTarget = {
        itemType: 'db_table',
        ref: { dataConnectionId: connId, database, table }
      };
      await pinWorkspaceItem(workspaceId, threadId, target);
      onPinned();
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <DialogShell
      title={t('workspace.pinTableTitle')}
      description={t('workspace.pinTableDesc')}
      open={open}
      onClose={onClose}
    >
      {!connId ? (
        connections.map((c) => (
          <PickRow key={c.id} label={c.name} hint={c.dbType} onPick={() => setConnId(c.id)} />
        ))
      ) : !database ? (
        <>
          <PickRow label={`← ${t('workspace.back')}`} onPick={() => setConnId(null)} />
          {databases.map((d) => (
            <PickRow key={d} label={d} onPick={() => setDatabase(d)} />
          ))}
        </>
      ) : (
        <>
          <PickRow label={`← ${database}`} onPick={() => setDatabase(null)} />
          {tables.map((tb) => (
            <PickRow
              key={tb.name}
              label={tb.name}
              hint={tb.type}
              onPick={() => void pin(tb.name)}
              disabled={busy}
            />
          ))}
          {tables.length === 0 ? (
            <p className='py-4 text-center text-xs text-muted-foreground'>
              {t('workspace.mentionEmpty')}
            </p>
          ) : null}
        </>
      )}
      {!connId && connections.length === 0 && !connectionsQuery.isLoading ? (
        <p className='py-4 text-center text-xs text-muted-foreground'>
          {t('workspace.mentionEmpty')}
        </p>
      ) : null}
    </DialogShell>
  );
}

export function RecentPinDialog({
  threadId,
  open,
  onClose,
  onPinned,
  workspaceId
}: {
  threadId: string | null;
  open: boolean;
  onClose: () => void;
  onPinned: () => void;
  workspaceId: string;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = React.useState<string | null>(null);
  const recentQuery = useQuery({
    queryKey: ['ai-agent', 'recent-uploads', threadId],
    queryFn: () => (threadId ? getRecentUploads(threadId, 20) : Promise.resolve([])),
    enabled: open && Boolean(threadId),
    staleTime: 15_000
  });
  const files = recentQuery.data ?? [];

  async function pin(fileId: string) {
    if (!threadId || busy) return;
    setBusy(fileId);
    try {
      await pinWorkspaceItem(workspaceId, threadId, { itemType: 'upload', fileId });
      onPinned();
      onClose();
    } finally {
      setBusy(null);
    }
  }

  return (
    <DialogShell
      title={t('workspace.pinRecentTitle')}
      description={t('workspace.pinRecentDesc')}
      open={open}
      onClose={onClose}
    >
      {recentQuery.isLoading ? (
        <p className='py-4 text-center text-xs text-muted-foreground'>{t('workspace.loading')}</p>
      ) : files.length === 0 ? (
        <p className='py-4 text-center text-xs text-muted-foreground'>
          {t('workspace.mentionEmpty')}
        </p>
      ) : (
        files.map((f) => (
          <PickRow
            key={f.fileId}
            label={f.name}
            hint={new Date(f.expiresAt).toLocaleDateString()}
            onPick={() => void pin(f.fileId)}
            disabled={busy !== null}
          />
        ))
      )}
    </DialogShell>
  );
}
