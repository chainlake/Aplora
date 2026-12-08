'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { Icons } from '@/components/icons';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { Sheet, SheetContent } from '@/components/ui/sheet';
import { getMyActivityLog, type MyActivityEvent } from '@/features/settings/self-service';
import { userFacingError } from '@/lib/user-error';
import { cn } from '@/lib/utils';

type ActivityAction = 'created' | 'updated' | 'deleted' | 'other';

interface UiEvent {
  key: string;
  timestamp: number;
  dateLabel: string;
  detailLabel: string;
  action: ActivityAction;
  actionLabel: string;
  resourceName: string;
  resourceType?: string;
  changeSummary: string;
  changes: Array<{ path: string; before?: string; after?: string }>;
  actorLabel: string;
  actorEmail?: string;
  actorId?: string;
  actorInitial: string;
  source?: string;
  resourceId?: string;
  requestId?: string;
  eventId: string;
}

const ACTION_DOT: Record<ActivityAction, string> = {
  created: 'bg-emerald-500',
  updated: 'bg-blue-500',
  deleted: 'bg-destructive',
  other: 'bg-muted-foreground'
};

function parseTime(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

function formatShort(iso: string | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
}

function formatDetail(iso: string | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short'
  });
}

function initialOf(label: string): string {
  const trimmed = label.trim();
  return trimmed ? [...trimmed][0]!.toUpperCase() : '•';
}

/**
 * Account audit log (Supabase's Account > Audit Logs equivalent, opencode
 * console style): searchable/filterable table of the signed-in user's own
 * events with a right-side detail drawer per row (changes + metadata with
 * copy buttons, prev/next navigation).
 *
 * Backed by chainlake-gateway GET /api/profile/activity, which normalizes
 * both adapters (Zitadel user changes, Logto audit logs) to one event
 * shape -- see self-service.ts MyActivityEvent. Read-only; no filters are
 * sent to the server (the list is capped at 100 and filtered client-side).
 */
export function ActivityLogCard() {
  const { t } = useTranslation();
  const [events, setEvents] = React.useState<MyActivityEvent[] | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [query, setQuery] = React.useState('');
  const [actionFilter, setActionFilter] = React.useState<'all' | ActivityAction>('all');
  const [range, setRange] = React.useState<'all' | '7d' | '30d'>('all');
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null);

  const actionLabelFor = (value: 'all' | ActivityAction): string =>
    value === 'all'
      ? t('auditLog.filterAll')
      : value === 'created'
        ? t('auditLog.actionCreated')
        : value === 'updated'
          ? t('auditLog.actionUpdated')
          : t('auditLog.actionDeleted');

  const rangeLabelFor = (value: 'all' | '7d' | '30d'): string =>
    value === 'all'
      ? t('auditLog.rangeAllTime')
      : value === '7d'
        ? t('auditLog.rangeLast7Days')
        : t('auditLog.rangeLast30Days');

  const refetch = React.useCallback(() => {
    setLoadError(null);
    getMyActivityLog()
      .then((data) => setEvents(data.events))
      .catch((error) => {
        const message = userFacingError(error);
        console.error('Failed to load activity log.', error);
        setEvents(null);
        setLoadError(message);
      });
  }, []);

  React.useEffect(() => {
    refetch();
  }, [refetch]);

  const uiEvents = React.useMemo<UiEvent[]>(() => {
    if (!events) return [];
    return events
      .map((event, index) => {
        const iso = event.createdAt ?? event.changeDate;
        const action = event.action ?? 'other';
        const actorLabel =
          event.actorName ??
          event.editorDisplayName ??
          event.actorEmail ??
          event.editorLoginName ??
          t('auditLog.system');
        return {
          key: event.id ?? `${iso ?? 'unknown'}#${index}`,
          timestamp: parseTime(iso),
          dateLabel: formatShort(iso),
          detailLabel: formatDetail(iso),
          action,
          actionLabel: event.actionLabel ?? t('auditLog.filterAll'),
          resourceName: event.resourceName ?? event.summary ?? event.description,
          resourceType: event.resourceType,
          changeSummary: event.summary ?? event.description,
          changes: (event.changes ?? []).slice(0, 8),
          actorLabel,
          actorEmail: event.actorEmail ?? event.editorLoginName,
          actorId: event.actorId,
          actorInitial: initialOf(
            event.actorName ??
              event.editorDisplayName ??
              event.actorEmail ??
              event.editorLoginName ??
              ''
          ),
          source: event.source,
          resourceId: event.resourceId,
          requestId: event.requestId,
          eventId: event.id ?? ''
        };
      })
      .toSorted((a, b) => b.timestamp - a.timestamp);
  }, [events, t]);

  const filtered = React.useMemo(() => {
    const needle = query.trim().toLowerCase();
    const now = Date.now();
    const cutoff =
      range === '7d' ? now - 7 * 86400_000 : range === '30d' ? now - 30 * 86400_000 : 0;
    return uiEvents.filter((event) => {
      if (actionFilter !== 'all' && event.action !== actionFilter) return false;
      if (event.timestamp < cutoff) return false;
      if (!needle) return true;
      const haystack =
        `${event.resourceName} ${event.resourceType ?? ''} ${event.changeSummary} ${event.actorLabel} ${event.actorEmail ?? ''}`.toLowerCase();
      return haystack.includes(needle);
    });
  }, [uiEvents, query, actionFilter, range]);

  const selectedIndex =
    selectedId === null ? -1 : filtered.findIndex((event) => event.key === selectedId);
  const selected = selectedIndex >= 0 ? filtered[selectedIndex] : undefined;
  const openDetail = (id: string) => setSelectedId(id);
  const closeDetail = () => setSelectedId(null);
  const stepDetail = (delta: -1 | 1) => {
    if (selectedIndex < 0) return;
    const next = filtered[selectedIndex + delta];
    if (next) setSelectedId(next.key);
  };

  const copyValue = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((current) => (current === key ? null : current));
      }, 1500);
    } catch {
      // Clipboard can fail (permissions, non-secure context); the value
      // stays visible and selectable as the fallback.
    }
  };

  return (
    <div className='space-y-4'>
      <div className='flex flex-wrap items-center gap-2'>
        <div className='relative min-w-0 flex-1 basis-48'>
          <Icons.search className='text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2' />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('auditLog.searchPlaceholder')}
            aria-label={t('auditLog.searchPlaceholder')}
            className='h-8 pl-8 text-body'
          />
        </div>
        {/* SelectValue children render verbatim and follow `value` on
            re-render (a bare <SelectValue/> shows the raw option value
            instead of its label in this Base UI setup). */}
        <Select
          value={actionFilter}
          onValueChange={(value) => setActionFilter(value as 'all' | ActivityAction)}
        >
          <SelectTrigger
            aria-label={t('auditLog.filterByAction')}
            className='h-8 w-auto gap-1.5 text-body'
          >
            <SelectValue>{actionLabelFor(actionFilter)}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value='all'>{t('auditLog.filterAll')}</SelectItem>
            <SelectItem value='created'>{t('auditLog.actionCreated')}</SelectItem>
            <SelectItem value='updated'>{t('auditLog.actionUpdated')}</SelectItem>
            <SelectItem value='deleted'>{t('auditLog.actionDeleted')}</SelectItem>
          </SelectContent>
        </Select>
        <Select value={range} onValueChange={(value) => setRange(value as 'all' | '7d' | '30d')}>
          <SelectTrigger
            aria-label={t('auditLog.rangeLabel')}
            className='h-8 w-auto gap-1.5 text-body'
          >
            <SelectValue>{rangeLabelFor(range)}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value='all'>{t('auditLog.rangeAllTime')}</SelectItem>
            <SelectItem value='7d'>{t('auditLog.rangeLast7Days')}</SelectItem>
            <SelectItem value='30d'>{t('auditLog.rangeLast30Days')}</SelectItem>
          </SelectContent>
        </Select>
        <div className='flex-1' />
        {events !== null && !loadError ? (
          <span className='text-muted-foreground text-body'>
            {t('auditLog.viewingEvents', { count: filtered.length })}
          </span>
        ) : null}
        <Button
          type='button'
          variant='outline'
          size='sm'
          onClick={refetch}
          aria-label={t('common.refresh')}
        >
          <Icons.refresh className='size-3.5' />
        </Button>
      </div>

      {loadError ? (
        <div className='border-destructive/30 bg-destructive/5 flex items-center justify-between rounded-lg border p-4'>
          <div>
            <p className='text-destructive text-sm font-medium'>{t('auditLog.errorAccount')}</p>
            <p className='text-muted-foreground text-body'>{loadError}</p>
          </div>
          <Button type='button' variant='outline' size='sm' onClick={refetch}>
            {t('common.retry')}
          </Button>
        </div>
      ) : events === null ? (
        <p className='text-muted-foreground text-body'>{t('common.loading')}</p>
      ) : filtered.length === 0 ? (
        <p className='text-muted-foreground rounded-lg border border-dashed py-6 text-center text-body'>
          {events.length === 0 ? t('auditLog.noActivity') : t('auditLog.noMatch')}
        </p>
      ) : (
        <div className='overflow-x-auto rounded-lg border bg-card'>
          <table className='w-full min-w-[42rem] text-body'>
            <thead className='text-muted-foreground bg-card text-left text-sm font-medium uppercase'>
              <tr className='border-b'>
                <th className='px-4 py-2.5 font-mono tracking-wide whitespace-nowrap'>
                  {t('auditLog.colTime')}
                </th>
                <th className='px-4 py-2.5 font-mono tracking-wide whitespace-nowrap'>
                  {t('auditLog.colAction')}
                </th>
                <th className='px-4 py-2.5 font-mono tracking-wide'>{t('auditLog.colResource')}</th>
                <th className='px-4 py-2.5 font-mono tracking-wide'>{t('auditLog.colChange')}</th>
                <th className='px-4 py-2.5 font-mono tracking-wide whitespace-nowrap'>
                  {t('auditLog.colChangedBy')}
                </th>
              </tr>
            </thead>
            <tbody className='divide-y divide-border'>
              {filtered.map((event) => (
                <tr
                  key={event.key}
                  tabIndex={0}
                  role='button'
                  aria-label={t('auditLog.openDetail')}
                  onClick={() => openDetail(event.key)}
                  onKeyDown={(keyboardEvent) => {
                    if (keyboardEvent.key === 'Enter' || keyboardEvent.key === ' ') {
                      keyboardEvent.preventDefault();
                      openDetail(event.key);
                    }
                  }}
                  className='hover:bg-muted/40 cursor-pointer transition-colors outline-none focus-visible:bg-muted/40'
                >
                  <td className='text-muted-foreground px-4 py-2.5 whitespace-nowrap tabular-nums'>
                    {event.dateLabel}
                  </td>
                  <td className='px-4 py-2.5 whitespace-nowrap'>
                    <span className='inline-flex items-center gap-1.5'>
                      <span
                        aria-hidden
                        className={cn('size-1.5 shrink-0 rounded-full', ACTION_DOT[event.action])}
                      />
                      {event.actionLabel}
                    </span>
                  </td>
                  <td className='max-w-56 px-4 py-2.5'>
                    <span className='block truncate font-medium'>{event.resourceName}</span>
                    {event.resourceType && event.resourceType !== event.resourceName ? (
                      <span className='text-muted-foreground block truncate text-xs'>
                        {event.resourceType}
                      </span>
                    ) : null}
                  </td>
                  <td className='max-w-72 px-4 py-2.5'>
                    {event.changes.length > 0 ? (
                      <span className='block truncate'>
                        <span className='text-muted-foreground'>{event.changes[0]?.path} </span>
                        {event.changes[0]?.before ? (
                          <span className='text-muted-foreground'>
                            {event.changes[0]?.before} →{' '}
                          </span>
                        ) : null}
                        <span>{event.changes[0]?.after ?? ''}</span>
                        {event.changes.length > 1 ? (
                          <span className='text-muted-foreground'>
                            {' '}
                            +{event.changes.length - 1}
                          </span>
                        ) : null}
                      </span>
                    ) : (
                      <span className='block truncate'>{event.changeSummary}</span>
                    )}
                  </td>
                  <td className='max-w-48 px-4 py-2.5'>
                    {/* oxlint-disable-next-line jsx-a11y/control-has-associated-label -- layout-only wrapper: the avatar is decorative and the name is plain text labelled by the "Changed by" column header, not a form control. */}
                    <span className='flex min-w-0 items-center gap-1.5'>
                      <Avatar className='size-5 shrink-0'>
                        <AvatarFallback className='text-dense font-medium'>
                          {event.actorInitial}
                        </AvatarFallback>
                      </Avatar>
                      <span className='truncate'>{event.actorLabel}</span>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Sheet open={selected !== undefined} onOpenChange={(open) => !open && closeDetail()}>
        <SheetContent
          className='gap-0 overflow-y-auto p-0 sm:max-w-md'
          aria-describedby={undefined}
        >
          {selected ? (
            <div className='flex min-h-full flex-col'>
              <div className='flex items-center gap-1 border-b py-3 pr-10 pl-5'>
                <span className='flex min-w-0 flex-1 items-center gap-1.5 text-body'>
                  <span
                    aria-hidden
                    className={cn('size-1.5 shrink-0 rounded-full', ACTION_DOT[selected.action])}
                  />
                  <span className='truncate'>{selected.actionLabel}</span>
                </span>
                <Button
                  type='button'
                  variant='ghost'
                  size='icon'
                  className='size-7'
                  disabled={selectedIndex <= 0}
                  onClick={() => stepDetail(-1)}
                  aria-label={t('auditLog.prevEntry')}
                >
                  <Icons.chevronLeft className='size-4' />
                </Button>
                <Button
                  type='button'
                  variant='ghost'
                  size='icon'
                  className='size-7'
                  disabled={selectedIndex >= filtered.length - 1}
                  onClick={() => stepDetail(1)}
                  aria-label={t('auditLog.nextEntry')}
                >
                  <Icons.chevronRight className='size-4' />
                </Button>
              </div>
              <div className='flex-1 px-5 py-4'>
                <p className='text-base font-semibold wrap-break-word'>{selected.resourceName}</p>
                <p className='text-muted-foreground mt-0.5 text-xs'>
                  {[selected.resourceType, selected.detailLabel].filter(Boolean).join(' · ')}
                </p>
                {selected.changes.length > 0 ? (
                  <div className='mt-5'>
                    <p className='text-body font-medium'>{t('auditLog.detailChanges')}</p>
                    <div className='divide-border mt-2 divide-y rounded-lg border bg-card'>
                      {selected.changes.map((change, index) => (
                        <div
                          key={`${change.path}-${index}`}
                          className='flex items-baseline justify-between gap-3 px-3 py-2.5 text-body'
                        >
                          <span className='text-muted-foreground min-w-0 flex-1 truncate'>
                            {change.path}
                          </span>
                          <span className='shrink-0 text-right wrap-break-word'>
                            {change.before ? (
                              <span className='text-muted-foreground'>{change.before} → </span>
                            ) : null}
                            <span className='font-medium'>{change.after ?? '—'}</span>
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <p className='text-muted-foreground mt-4 text-body wrap-break-word'>
                    {selected.changeSummary}
                  </p>
                )}
                <div className='mt-5'>
                  <p className='text-body font-medium'>{t('auditLog.detailDetails')}</p>
                  <dl className='mt-2 space-y-3 text-body'>
                    <div className='flex items-start justify-between gap-3'>
                      <dt className='text-muted-foreground shrink-0'>
                        {t('auditLog.detailChangedBy')}
                      </dt>
                      <dd className='min-w-0 text-right'>
                        <span className='flex items-center justify-end gap-1.5'>
                          <Avatar className='size-5 shrink-0'>
                            <AvatarFallback className='text-dense font-medium'>
                              {selected.actorInitial}
                            </AvatarFallback>
                          </Avatar>
                          <span className='truncate'>{selected.actorLabel}</span>
                        </span>
                        {selected.actorId ? (
                          <span className='text-muted-foreground mt-0.5 block truncate font-mono text-xs'>
                            {selected.actorId}
                          </span>
                        ) : null}
                      </dd>
                    </div>
                    {selected.source ? (
                      <div className='flex items-start justify-between gap-3'>
                        <dt className='text-muted-foreground shrink-0'>
                          {t('auditLog.detailSource')}
                        </dt>
                        <dd className='truncate'>{selected.source}</dd>
                      </div>
                    ) : null}
                    {selected.resourceId ? (
                      <DetailCopyRow
                        label={t('auditLog.detailResourceId')}
                        value={selected.resourceId}
                        copied={copiedKey === `resource:${selected.key}`}
                        onCopy={() =>
                          copyValue(`resource:${selected.key}`, selected.resourceId ?? '')
                        }
                        copyLabel={t('common.copy')}
                        copiedLabel={t('common.copied')}
                      />
                    ) : null}
                    {selected.requestId ? (
                      <DetailCopyRow
                        label={t('auditLog.detailRequestId')}
                        value={selected.requestId}
                        copied={copiedKey === `request:${selected.key}`}
                        onCopy={() =>
                          copyValue(`request:${selected.key}`, selected.requestId ?? '')
                        }
                        copyLabel={t('common.copy')}
                        copiedLabel={t('common.copied')}
                      />
                    ) : null}
                    <div className='flex items-start justify-between gap-3'>
                      <dt className='text-muted-foreground shrink-0'>
                        {t('auditLog.detailEventId')}
                      </dt>
                      <dd className='min-w-0 truncate font-mono text-xs'>{selected.eventId}</dd>
                    </div>
                  </dl>
                </div>
              </div>
            </div>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}

function DetailCopyRow({
  label,
  value,
  copied,
  onCopy,
  copyLabel,
  copiedLabel
}: {
  label: string;
  value: string;
  copied: boolean;
  onCopy: () => void;
  copyLabel: string;
  copiedLabel: string;
}) {
  return (
    <div className='flex items-start justify-between gap-3'>
      <dt className='text-muted-foreground shrink-0'>{label}</dt>
      <dd className='flex min-w-0 items-center justify-end gap-1'>
        <span className='min-w-0 truncate font-mono text-xs'>{value}</span>
        <Button
          type='button'
          variant='ghost'
          size='icon'
          className='size-6 shrink-0'
          onClick={onCopy}
          aria-label={copied ? copiedLabel : copyLabel}
        >
          <Icons.check className={cn('size-3.5', !copied && 'hidden')} aria-hidden />
          <Icons.copy className={cn('size-3.5', copied && 'hidden')} aria-hidden />
        </Button>
      </dd>
    </div>
  );
}
