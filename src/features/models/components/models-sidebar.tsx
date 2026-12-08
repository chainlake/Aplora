'use client';

// Models listing sidebar — Batch review fix (Problem 3).
//
// Unlike the Dashboard folder tree, Models have no `folder_id`, so the sidebar
// groups by `data_connection_id` (a pre-existing, fixed classification — not a
// user-creatable concept). Behaviour mirrors the Data Explorer sidebar:
//   - a search box filters the listing by model name (client-side);
//   - each data source is a collapsible group that lists its models;
//   - clicking a group title filters the right-hand table to that source
//     (toggle off to clear), matching Explorer's "select to filter" pattern;
//   - clicking a model inside a group jumps to that model's detail page.

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icons } from '@/components/icons';
import { ScrollArea } from '@/components/ui/scroll-area';
import { cn } from '@/lib/utils';
import { usePathname, useRouter } from '@/spa/router';
import type { DataConnection } from '@/components/data-sources/types';
import type { ModelSummary } from '../api/types';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';

const UNGROUPED = '__ungrouped__';

interface ModelsSidebarProps {
  models: ModelSummary[];
  connections: DataConnection[];
  search: string;
  onSearchChange: (value: string) => void;
  selectedConnection: string | null;
  onSelectConnection: (id: string | null) => void;
}

export function ModelsSidebar({
  models,
  connections,
  search,
  onSearchChange,
  selectedConnection,
  onSelectConnection
}: ModelsSidebarProps) {
  const { t } = useTranslation();
  const router = useRouter();
  const pathname = usePathname();
  const isCanvas = pathname.endsWith('/models/canvas');
  const projectRoutes = useWorkspaceRoutes();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const connectionName = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of connections) map.set(c.id, c.name);
    return map;
  }, [connections]);

  const normalizedSearch = search.trim().toLowerCase();

  // Group models by data connection, sorted for stable presentation.
  const groups = useMemo(() => {
    const byConn = new Map<string, ModelSummary[]>();
    for (const m of models) {
      const key = m.dataConnectionId || UNGROUPED;
      const arr = byConn.get(key) ?? [];
      arr.push(m);
      byConn.set(key, arr);
    }
    const result = [...byConn.entries()].map(([id, items]) => ({
      id,
      name: id === UNGROUPED ? t('model.otherSources') : (connectionName.get(id) ?? id),
      items: [...items].toSorted((a, b) => a.name.localeCompare(b.name))
    }));
    return [...result].toSorted((a, b) => a.name.localeCompare(b.name));
  }, [models, connectionName]);

  // Mirror Explorer: when searching, drop groups with no matching models (but
  // keep a group whose own name matches the query).
  const visibleGroups = normalizedSearch
    ? groups
        .map((g) => ({
          ...g,
          items: g.items.filter((m) => m.name.toLowerCase().includes(normalizedSearch))
        }))
        .filter((g) => g.items.length > 0 || g.name.toLowerCase().includes(normalizedSearch))
    : groups;

  const toggleCollapse = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const openModel = (id: string) => {
    const href = isCanvas
      ? `${projectRoutes?.modelCanvas ?? '/models/canvas'}?focus=${encodeURIComponent(id)}`
      : (projectRoutes?.model(id) ?? `/models/${id}`);
    router.push(href);
  };

  return (
    <div className='sticky top-0 flex max-h-[calc(100dvh-var(--top-bar-height)-2rem)] w-64 shrink-0 flex-col overflow-hidden rounded-lg border border-border/60 bg-card'>
      <div className='flex h-9 shrink-0 items-center gap-2 border-b px-3'>
        <Icons.database className='text-muted-foreground size-3.5' />
        <span className='text-body font-medium'>{t('model.dataSources')}</span>
      </div>
      <div className='flex shrink-0 items-center gap-1 border-b px-2 py-2'>
        <div className='border-input focus-within:border-ring focus-within:ring-ring/30 flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md border px-2 focus-within:ring-[2px]'>
          <Icons.search className='text-muted-foreground size-3.5 shrink-0' />
          <input
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder={t('model.searchModels')}
            className='placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-xs outline-none'
          />
        </div>
      </div>
      <ScrollArea className='min-h-0 flex-1'>
        <div className='space-y-0.5 p-2'>
          {visibleGroups.length === 0 && (
            <p className='text-muted-foreground px-2 py-3 text-xs'>
              {normalizedSearch ? t('model.noMatch') : t('model.noSources')}
            </p>
          )}
          {visibleGroups.map((group) => {
            const isCollapsed = collapsed.has(group.id);
            const isActive = selectedConnection === group.id;
            return (
              <div key={group.id}>
                <div
                  className={cn(
                    'group/src flex h-7 items-center gap-1 rounded-md px-1.5 transition-colors',
                    isActive ? 'bg-accent' : 'hover:bg-accent/50'
                  )}
                >
                  <button
                    type='button'
                    onClick={() => toggleCollapse(group.id)}
                    aria-label={isCollapsed ? t('model.expandGroup') : t('model.collapseGroup')}
                    aria-expanded={!isCollapsed}
                    className='text-muted-foreground hover:text-foreground flex size-5 shrink-0 cursor-pointer items-center justify-center rounded'
                  >
                    <Icons.chevronRight
                      className={cn('size-3.5 transition-transform', !isCollapsed && 'rotate-90')}
                    />
                  </button>
                  <button
                    type='button'
                    onClick={() => onSelectConnection(isActive ? null : group.id)}
                    className='flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left'
                    aria-pressed={isActive}
                  >
                    <span className='truncate text-body font-medium'>{group.name}</span>
                    <span className='text-muted-foreground text-xs'>{group.items.length}</span>
                  </button>
                </div>
                {!isCollapsed &&
                  group.items.map((model) => (
                    <button
                      key={model.id}
                      type='button'
                      onClick={() => openModel(model.id)}
                      className='flex h-7 min-w-0 items-center gap-2 rounded-md pr-2 pl-8 text-left transition-colors hover:bg-accent/50'
                    >
                      <span className='truncate text-body'>{model.name}</span>
                    </button>
                  ))}
              </div>
            );
          })}
        </div>
      </ScrollArea>
    </div>
  );
}
