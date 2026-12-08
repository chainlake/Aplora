'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { userFacingError } from '@/lib/user-error';
import { createPromotionRequest } from '@/components/data-sources/permissions';
import { patchKnowledgeFile } from '@/features/knowledge/api/service';

/**
 * DataBuddy-style detail tabs shared by catalog assets:
 * 概览 (description / owner / tags + children table with pagination),
 * 权限 (owner / visibility / access note + request flow),
 * 详情 (created / updated / storage metadata).
 * Every field renders only backend-real data; unsupported sections hide.
 */

export interface AssetChildRow {
  key: string;
  icon: React.ComponentType<{ className?: string }>;
  name: string;
  description?: string | null;
  createdAt?: string | null;
  onOpen: () => void;
}

export function PaginatedAssetTable({
  rows,
  nameHeader,
  emptyLabel
}: {
  rows: AssetChildRow[];
  nameHeader: string;
  emptyLabel: string;
}) {
  const { t, i18n } = useTranslation();
  const [pageSize, setPageSize] = React.useState(10);
  const [page, setPage] = React.useState(1);
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const safePage = Math.min(page, pageCount);
  const visible = rows.slice((safePage - 1) * pageSize, safePage * pageSize);
  const showCreated = rows.some((row) => row.createdAt);

  React.useEffect(() => {
    setPage(1);
  }, [rows.length, pageSize]);

  return (
    <div className='space-y-2'>
      <div className='overflow-x-auto rounded-md border border-border/60'>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{nameHeader}</TableHead>
              <TableHead>{t('catalog.colDescription')}</TableHead>
              {showCreated && <TableHead>{t('catalog.colCreated')}</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((row) => {
              const Icon = row.icon;
              return (
                <TableRow key={row.key}>
                  <TableCell className='max-w-64'>
                    <button
                      type='button'
                      onClick={row.onOpen}
                      className='flex items-center gap-1.5 text-left font-medium text-primary-strong hover:underline'
                    >
                      <Icon className='size-3.5 shrink-0' />
                      <span className='truncate'>{row.name}</span>
                    </button>
                  </TableCell>
                  <TableCell className='text-muted-foreground max-w-96 truncate text-xs'>
                    {row.description || '—'}
                  </TableCell>
                  {showCreated && (
                    <TableCell className='text-muted-foreground text-xs whitespace-nowrap'>
                      {row.createdAt ? new Date(row.createdAt).toLocaleString(i18n.language) : '—'}
                    </TableCell>
                  )}
                </TableRow>
              );
            })}
            {visible.length === 0 && (
              <TableRow>
                <TableCell
                  colSpan={showCreated ? 3 : 2}
                  className='text-muted-foreground py-8 text-center text-xs'
                >
                  {emptyLabel}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      <div className='text-muted-foreground flex flex-wrap items-center gap-2 text-xs'>
        <span>{t('catalog.totalCount', { count: rows.length })}</span>
        <span className='flex-1' />
        <Select
          value={String(pageSize)}
          onValueChange={(value) => setPageSize(Number(value) || 10)}
        >
          <SelectTrigger className='h-7 w-24 text-xs' aria-label={t('catalog.pageSize')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {[10, 20, 50].map((size) => (
              <SelectItem key={size} value={String(size)} className='text-xs'>
                {t('catalog.pageSizeOption', { count: size })}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          size='sm'
          variant='ghost'
          className='h-7 w-7 px-0'
          disabled={safePage <= 1}
          onClick={() => setPage((p) => Math.max(1, p - 1))}
          aria-label={t('catalog.prevPage')}
        >
          <Icons.chevronLeft className='size-3.5' />
        </Button>
        <span className='flex items-center gap-1'>
          {t('catalog.jumpTo')}
          <Input
            value={String(safePage)}
            onChange={(event) => {
              const next = Number.parseInt(event.target.value, 10);
              if (Number.isFinite(next)) setPage(Math.min(Math.max(1, next), pageCount));
            }}
            className='h-7 w-12 px-1 text-center text-xs tabular-nums'
            aria-label={t('catalog.pageNumber')}
          />
          / {pageCount} {t('catalog.pageUnit')}
        </span>
        <Button
          size='sm'
          variant='ghost'
          className='h-7 w-7 px-0'
          disabled={safePage >= pageCount}
          onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
          aria-label={t('catalog.nextPage')}
        >
          <Icons.chevronRight className='size-3.5' />
        </Button>
      </div>
    </div>
  );
}

export function AssetDescription({
  value,
  editable,
  onSave
}: {
  value: string | null;
  editable: boolean;
  onSave: (description: string | null) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState(value ?? '');
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => {
    setDraft(value ?? '');
    setEditing(false);
  }, [value]);

  async function save() {
    setSaving(true);
    try {
      await onSave(draft.trim() ? draft.trim() : null);
      setEditing(false);
    } catch (error) {
      toast.error(userFacingError(error, String(error)));
    } finally {
      setSaving(false);
    }
  }

  if (!editing) {
    return (
      <p className='flex items-center gap-1.5 text-sm'>
        <span className='text-muted-foreground'>{t('catalog.fieldDescription')}:</span>
        <span>{value || t('catalog.noDescription')}</span>
        {editable && (
          <button
            type='button'
            onClick={() => setEditing(true)}
            className='text-muted-foreground hover:text-foreground'
            aria-label={t('catalog.editDescription')}
          >
            <Icons.edit className='size-3.5' />
          </button>
        )}
      </p>
    );
  }
  return (
    <div className='flex items-center gap-2'>
      <Input
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        maxLength={2000}
        className='h-8 max-w-md text-sm'
        aria-label={t('catalog.fieldDescription')}
      />
      <Button size='sm' onClick={() => void save()} disabled={saving} aria-busy={saving}>
        {t('common.save')}
      </Button>
      <Button
        size='sm'
        variant='ghost'
        onClick={() => {
          setDraft(value ?? '');
          setEditing(false);
        }}
        disabled={saving}
      >
        {t('common.cancel')}
      </Button>
    </div>
  );
}

export function AssetTags({
  fileId,
  tags,
  ownerLabel
}: {
  fileId: string;
  tags: string[];
  ownerLabel: string;
}) {
  const { t } = useTranslation();
  const [current, setCurrent] = React.useState(tags);
  const [draft, setDraft] = React.useState('');
  React.useEffect(() => setCurrent(tags), [tags]);

  async function persist(next: string[]) {
    const previous = current;
    setCurrent(next);
    try {
      await patchKnowledgeFile(fileId, { tags: next });
    } catch (error) {
      setCurrent(previous);
      toast.error(userFacingError(error, String(error)));
    }
  }

  return (
    <p className='flex flex-wrap items-center gap-1.5 text-sm'>
      <span className='text-muted-foreground'>{t('catalog.fieldOwner')}:</span>
      <span>{ownerLabel}</span>
      <span className='text-muted-foreground ml-2'>·</span>
      <span className='text-muted-foreground'>{t('catalog.fieldTags')}:</span>
      {current.map((tag) => (
        <Badge key={tag} variant='secondary' className='gap-1 text-xs font-normal'>
          {tag}
          <button
            type='button'
            onClick={() => void persist(current.filter((item) => item !== tag))}
            className='hover:text-destructive'
            aria-label={t('catalog.removeTag', { tag })}
          >
            <Icons.close className='size-3' />
          </button>
        </Badge>
      ))}
      <input
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229 && draft.trim()) {
            event.preventDefault();
            const tag = draft.trim().slice(0, 32);
            if (!current.includes(tag) && current.length < 10) void persist([...current, tag]);
            setDraft('');
          }
        }}
        placeholder={t('catalog.addTag')}
        aria-label={t('catalog.addTag')}
        className='h-6 w-24 border-b border-input bg-transparent text-xs outline-none placeholder:text-muted-foreground/70 focus:border-primary-strong'
      />
    </p>
  );
}

export function PermissionRequestDialog({
  open,
  onOpenChange,
  resourceType,
  resourceId,
  resourceName
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  resourceType: string;
  resourceId: string;
  resourceName: string;
}) {
  const { t } = useTranslation();
  const [reason, setReason] = React.useState('');
  const [scope, setScope] = React.useState<'org' | 'platform'>('org');
  const [submitting, setSubmitting] = React.useState(false);

  async function submit() {
    setSubmitting(true);
    try {
      await createPromotionRequest({
        resourceType,
        resourceId,
        requestedScope: scope,
        reason: reason.trim() || undefined
      });
      toast.success(t('catalog.permissionRequested'));
      setReason('');
      onOpenChange(false);
    } catch (error) {
      toast.error(userFacingError(error, String(error)));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>{t('catalog.requestPermissionTitle', { name: resourceName })}</DialogTitle>
          <DialogDescription>{t('catalog.requestPermissionHint')}</DialogDescription>
        </DialogHeader>
        <div className='space-y-3'>
          <div className='space-y-1.5'>
            <Label htmlFor='permission-scope'>{t('catalog.requestScopeLabel')}</Label>
            <Select
              value={scope}
              onValueChange={(value) => setScope(value === 'platform' ? 'platform' : 'org')}
            >
              <SelectTrigger id='permission-scope' className='w-full'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='org'>{t('catalog.requestScopeOrg')}</SelectItem>
                <SelectItem value='platform'>{t('catalog.requestScopePlatform')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className='space-y-1.5'>
            <Label htmlFor='permission-reason'>{t('catalog.requestReasonLabel')}</Label>
            <Textarea
              id='permission-reason'
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              rows={3}
              maxLength={500}
              placeholder={t('catalog.requestReasonPlaceholder')}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant='outline' onClick={() => onOpenChange(false)} disabled={submitting}>
            {t('common.cancel')}
          </Button>
          <Button onClick={() => void submit()} disabled={submitting} aria-busy={submitting}>
            {t('catalog.requestPermissionSubmit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function NoPermissionNote({ owner }: { owner?: string | null }) {
  const { t } = useTranslation();
  return (
    <p
      className={cn(
        'text-muted-foreground rounded-md border border-border/60 bg-muted/30 px-3 py-2 text-xs'
      )}
    >
      <Icons.info className='mr-1 inline size-3.5 align-[-2px]' />
      {t('catalog.noPermissionNote', { owner: owner ?? t('catalog.fieldOwnerUnknown') })}
    </p>
  );
}
