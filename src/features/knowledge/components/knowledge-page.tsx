'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { Icons } from '@/components/icons';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { useRouter } from '@/spa/router';
import { cn, formatBytes } from '@/lib/utils';

import { getKnowledgeFile, knowledgeDownloadUrl } from '../api/service';
import { knowledgeListQueryOptions } from '../api/queries';
import type { KnowledgeFile, KnowledgeStatus } from '../api/types';
import { KnowledgeDrawer } from './knowledge-drawer';
import { KnowledgeTable, type KnowledgeSort } from './knowledge-table';
import { userFacingError } from '@/lib/user-error';

type KindTab = 'all' | 'document' | 'table' | 'image';

const KIND_TABS: KindTab[] = ['all', 'document', 'table', 'image'];

export function KnowledgePage() {
  const { t, i18n } = useTranslation();
  const routes = useWorkspaceRoutes();
  const workspaceId = routes?.workspaceId ?? '';
  const router = useRouter();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();

  const [query, setQuery] = React.useState('');
  const [appliedQuery, setAppliedQuery] = React.useState('');
  const [kindTab, setKindTab] = React.useState<KindTab>('all');
  const [statusFilter, setStatusFilter] = React.useState<'' | KnowledgeStatus>('');
  // Knowledge-binding scope: the Catalog Volume owns file lifecycle; this
  // read-only surface can filter to bound / unbound assets.
  const [boundFilter, setBoundFilter] = React.useState<'' | 'bound' | 'unbound'>('');
  // No explicit sort by default: the backend falls back to creation
  // order (newest uploads first), which retries/re-indexes never
  // reshuffle. Clicking a header opts into that column's sort.
  const [sort, setSort] = React.useState<KnowledgeSort | null>(null);
  const [order, setOrder] = React.useState<'asc' | 'desc'>('desc');
  const [selected, setSelected] = React.useState<Set<string>>(new Set());

  // Sliding tab pill (Cloudflare-style): measure the active kind tab and
  // glide an absolute pill behind it. `translate` + `width` transition in
  // CSS; positions come from getBoundingClientRect so padding/fonts can't
  // desync it.
  const tabsRef = React.useRef<HTMLDivElement>(null);
  const [pill, setPill] = React.useState({ left: 0, width: 0, ready: false });
  React.useLayoutEffect(() => {
    const root = tabsRef.current;
    if (!root) return;
    const update = () => {
      const active = root.querySelector<HTMLElement>(`[data-kind="${kindTab}"]`);
      if (!active) return;
      const rootBox = root.getBoundingClientRect();
      const activeBox = active.getBoundingClientRect();
      setPill({
        left: activeBox.left - rootBox.left,
        width: activeBox.width,
        ready: true
      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(root);
    return () => observer.disconnect();
  }, [kindTab, i18n.language]);

  React.useEffect(() => {
    const timer = setTimeout(() => setAppliedQuery(query.trim()), 300);
    return () => clearTimeout(timer);
  }, [query]);

  const listParams = React.useMemo(
    () => ({
      ...(kindTab !== 'all' ? { kind: kindTab } : {}),
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(boundFilter ? { bound: boundFilter === 'bound' } : {}),
      ...(appliedQuery ? { q: appliedQuery } : {}),
      // No explicit sort: omit both params and let the backend fall back
      // to its default (updated desc). The headers show the unsorted ⇅.
      ...(sort ? { sort, order } : {}),
      limit: 100
    }),
    [kindTab, statusFilter, boundFilter, appliedQuery, sort, order]
  );
  const listQuery = useQuery({
    ...knowledgeListQueryOptions(listParams),
    // Keep the current rows on screen while a sort/filter refetch is in
    // flight -- otherwise the table flashes to the loading state on every
    // header click, which reads as rows being filtered out.
    placeholderData: keepPreviousData,
    refetchInterval: (query) => (query.state.data?.summary.processing ? 5000 : false)
  });
  const files = React.useMemo(() => listQuery.data?.files ?? [], [listQuery.data]);
  const summary = listQuery.data?.summary;

  // READ-ONLY module: no upload / delete / reindex entry points here.
  // Files enter through the Volume (Catalog), which owns the whole file
  // lifecycle; Knowledge only browses and consumes.

  // Drawer <-> ?file= sync (shareable, survives refresh).
  const openFileId = searchParams.get('file');
  // Legacy `?upload=1` deep links (Add-data-source dialog) now land in the
  // Catalog Volume — the single upload surface.
  React.useEffect(() => {
    if (searchParams.get('upload') === '1' && routes) {
      router.replace(`${routes.catalog}?volume=1`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const openDrawer = React.useCallback(
    (fileId: string | null) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (fileId) next.set('file', fileId);
          else next.delete('file');
          return next;
        },
        { replace: true }
      );
    },
    [setSearchParams]
  );

  // Prune selection of rows that disappeared (deletes).
  React.useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const alive = new Set(files.map((file) => file.fileId));
      const next = new Set([...prev].filter((id) => alive.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [files]);

  const toggle = React.useCallback((fileId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(fileId)) next.delete(fileId);
      else next.add(fileId);
      return next;
    });
  }, []);

  const toggleAll = React.useCallback(
    (checked: boolean) => {
      setSelected(checked ? new Set(files.map((file) => file.fileId)) : new Set());
    },
    [files]
  );

  const handleSort = React.useCallback(
    (key: KnowledgeSort) => {
      if (key === sort) {
        // Third click on the active column resets to the backend default
        // (no explicit sort): asc -> desc -> unset.
        if (order === 'asc') setOrder('desc');
        else setSort(null);
      } else {
        setSort(key);
        setOrder(key === 'name' ? 'asc' : 'desc');
      }
    },
    [sort, order]
  );

  const handleDownload = React.useCallback((file: KnowledgeFile) => {
    window.open(knowledgeDownloadUrl(file.fileId), '_blank', 'noopener');
  }, []);

  const handleQueryInCatalog = React.useCallback(
    (file: KnowledgeFile) => {
      void getKnowledgeFile(file.fileId)
        .then((detail) => {
          const table = detail.sheets.map((sheet) => sheet.table).find(Boolean);
          if (!table || !routes) throw new Error('No queryable table for this file.');
          router.push(routes.explorerTable('uploads', table));
        })
        .catch((error) => toast.error(userFacingError(error, String(error))));
    },
    [routes, router]
  );

  const handleViewInCatalog = React.useCallback(
    (file: KnowledgeFile) => {
      if (!routes) return;
      router.push(`${routes.catalog}?fileId=${encodeURIComponent(file.fileId)}`);
    },
    [routes, router]
  );

  const handleViewInVolume = React.useCallback(
    (file: KnowledgeFile) => {
      if (!routes) return;
      router.push(`${routes.catalog}?volume=1`);
    },
    [routes, router]
  );

  const hasFilters =
    appliedQuery !== '' || kindTab !== 'all' || statusFilter !== '' || boundFilter !== '';
  const allSelected = files.length > 0 && files.every((file) => selected.has(file.fileId));

  // The trigger text must be byte-identical to the clicked item (mockup
  // parity: a native <select> shows exactly the <option> text). Base-UI's
  // <SelectValue/> resolves labels from mounted items only -- the popup
  // unmounts when closed, so it would fall back to the raw value
  // ("all"/"processing"...). Passing the label explicitly avoids that.
  const statusLabel =
    statusFilter === 'processing'
      ? t('knowledge.statusFilterProcessing')
      : statusFilter === 'failed'
        ? t('knowledge.statusFilterFailed')
        : statusFilter === 'ready'
          ? t('knowledge.statusFilterReady')
          : t('knowledge.statusFilterAll');

  return (
    <div className='relative w-full'>
      {/* Summary line (doubles as the batch bar when selecting). */}
      <div className='text-muted-foreground mb-1.5 flex min-h-8 flex-wrap items-center gap-2 text-sm'>
        {selected.size > 0 ? (
          <>
            <b className='text-foreground font-medium'>
              {t('knowledge.selectedCount', { count: selected.size })}
            </b>
            <Button variant='ghost' size='sm' onClick={() => setSelected(new Set())}>
              {t('knowledge.clearSelection')}
            </Button>
          </>
        ) : (
          summary && (
            <>
              <span>{t('knowledge.summaryFiles', { count: summary.total })}</span>
              {summary.processing > 0 && (
                <span>· {t('knowledge.summaryProcessing', { count: summary.processing })}</span>
              )}
              {summary.failed > 0 && (
                <span>
                  ·{' '}
                  <button
                    type='button'
                    onClick={() => setStatusFilter('failed')}
                    className='text-destructive font-medium hover:underline'
                  >
                    {t('knowledge.summaryFailed', { count: summary.failed })}
                  </button>
                </span>
              )}
              <span>
                · {t('knowledge.summaryStorage', { used: formatBytes(summary.storageBytes) })}
              </span>
            </>
          )
        )}
      </div>

      {/* Toolbar: search + kind tabs + status + upload. */}
      <div className='mb-3 flex flex-wrap items-center gap-2'>
        <div className='relative'>
          <Icons.search className='text-muted-foreground absolute top-1/2 left-2.5 size-4 -translate-y-1/2' />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('knowledge.searchPlaceholder')}
            className='h-7 w-60 pl-8 text-xs md:text-xs'
            aria-label={t('knowledge.searchPlaceholder')}
          />
        </div>
        <div
          ref={tabsRef}
          className='bg-muted relative flex h-7 gap-0.5 rounded-lg p-0.5'
          role='tablist'
          aria-label={t('knowledge.colName')}
        >
          {/* Sliding active pill: bg + shadow live here (theme-aware via
              bg-background); the buttons stay transparent and only swap
              text color. Hidden until measured to avoid a left-edge flash. */}
          <div
            aria-hidden
            className={cn(
              'bg-background pointer-events-none absolute top-0.5 bottom-0.5 left-0 z-0 rounded-md shadow-xs motion-safe:transition-all motion-safe:duration-200',
              !pill.ready && 'opacity-0'
            )}
            style={{ translate: `${pill.left}px 0`, width: pill.width }}
          />
          {KIND_TABS.map((tab) => (
            <button
              key={tab}
              type='button'
              role='tab'
              data-kind={tab}
              aria-selected={kindTab === tab}
              onClick={() => setKindTab(tab)}
              className={cn(
                // font-medium on ALL tabs: swapping weight on activation
                // changes text width and makes the whole row (plus the
                // filter on the right) jitter left/right on every click.
                'relative z-[1] flex h-full cursor-pointer items-center rounded-md px-2.5 text-sm font-medium transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:-outline-offset-2',
                kindTab === tab ? 'text-foreground' : 'text-muted-foreground'
              )}
            >
              {tab === 'all'
                ? t('knowledge.tabAll')
                : tab === 'document'
                  ? t('knowledge.tabDocuments')
                  : tab === 'table'
                    ? t('knowledge.tabTables')
                    : t('knowledge.tabImages')}
            </button>
          ))}
        </div>
        <Select
          value={statusFilter || 'all'}
          onValueChange={(value) =>
            setStatusFilter(value === 'all' ? '' : (value as KnowledgeStatus))
          }
        >
          <SelectTrigger
            size='xs'
            className='w-36 cursor-pointer text-sm'
            aria-label={t('knowledge.colStatus')}
          >
            <SelectValue>{statusLabel}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value='all' className='cursor-pointer text-sm'>
              {t('knowledge.statusFilterAll')}
            </SelectItem>
            <SelectItem value='processing' className='cursor-pointer text-sm'>
              {t('knowledge.statusFilterProcessing')}
            </SelectItem>
            <SelectItem value='failed' className='cursor-pointer text-sm'>
              {t('knowledge.statusFilterFailed')}
            </SelectItem>
            <SelectItem value='ready' className='cursor-pointer text-sm'>
              {t('knowledge.statusFilterReady')}
            </SelectItem>
          </SelectContent>
        </Select>
        <Select
          value={boundFilter || 'all'}
          onValueChange={(value) =>
            setBoundFilter(value === 'all' ? '' : (value as 'bound' | 'unbound'))
          }
        >
          <SelectTrigger
            size='xs'
            className='w-32 cursor-pointer text-sm'
            aria-label={t('knowledge.boundFilter')}
          >
            <SelectValue>
              {boundFilter === 'bound'
                ? t('knowledge.boundFilterBound')
                : boundFilter === 'unbound'
                  ? t('knowledge.boundFilterUnbound')
                  : t('knowledge.boundFilterAll')}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value='all' className='cursor-pointer text-sm'>
              {t('knowledge.boundFilterAll')}
            </SelectItem>
            <SelectItem value='bound' className='cursor-pointer text-sm'>
              {t('knowledge.boundFilterBound')}
            </SelectItem>
            <SelectItem value='unbound' className='cursor-pointer text-sm'>
              {t('knowledge.boundFilterUnbound')}
            </SelectItem>
          </SelectContent>
        </Select>
        <span className='flex-1' />
        <Button
          variant='outline'
          onClick={() => routes && router.push(`${routes.catalog}?volume=1`)}
        >
          <Icons.inbox className='size-4' />
          {t('knowledge.uploadInVolume')}
        </Button>
      </div>
      <p className='text-muted-foreground text-xs'>{t('knowledge.storageNote')}</p>

      {listQuery.isLoading ? (
        <p className='text-muted-foreground py-16 text-center text-sm'>
          {t('knowledge.statusFilterProcessing')}…
        </p>
      ) : listQuery.isError && files.length === 0 ? (
        // A failed list fetch must not masquerade as "no files" (that reads
        // as rows being filtered out). Surface the error with a retry.
        <div className='py-16 text-center'>
          <p className='font-medium'>{t('knowledge.listError')}</p>
          <p className='text-muted-foreground mt-1 text-sm'>
            {userFacingError(listQuery.error, String(listQuery.error))}
          </p>
          <Button variant='outline' className='mt-4' onClick={() => void listQuery.refetch()}>
            <Icons.refresh className='size-4' />
            {t('knowledge.retry')}
          </Button>
        </div>
      ) : files.length === 0 ? (
        <div className='py-16 text-center'>
          <p className='font-medium'>{t('knowledge.emptyTitle')}</p>
          <p className='text-muted-foreground mt-1 text-sm'>
            {hasFilters ? t('knowledge.emptyNoMatch') : t('knowledge.emptyBody')}
          </p>
          {!hasFilters && (
            <Button
              variant='outline'
              className='mt-4'
              onClick={() => routes && router.push(`${routes.catalog}?volume=1`)}
            >
              <Icons.inbox className='size-4' />
              {t('knowledge.uploadInVolume')}
            </Button>
          )}
        </div>
      ) : (
        <div className='overflow-x-auto rounded-lg border'>
          <KnowledgeTable
            files={files}
            selected={selected}
            onToggle={toggle}
            onToggleAll={toggleAll}
            allSelected={allSelected}
            sort={sort}
            order={order}
            onSort={handleSort}
            actions={{
              onOpen: (file) => openDrawer(file.fileId),
              onDownload: handleDownload,
              onQueryInCatalog: handleQueryInCatalog,
              onViewInCatalog: handleViewInCatalog,
              onViewInVolume: handleViewInVolume
            }}
          />
        </div>
      )}

      <KnowledgeDrawer
        fileId={openFileId}
        workspaceId={workspaceId}
        onClose={() => openDrawer(null)}
      />
    </div>
  );
}
