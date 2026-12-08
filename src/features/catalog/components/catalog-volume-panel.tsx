'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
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
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { ErrorState } from '@/components/ui/error-state';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { userFacingError } from '@/lib/user-error';
import {
  deleteKnowledgeFile,
  patchKnowledgeFile,
  reindexKnowledgeFile
} from '@/features/knowledge/api/service';
import { knowledgeKeys, knowledgeListQueryOptions } from '@/features/knowledge/api/queries';
import type { KnowledgeFile } from '@/features/knowledge/api/types';
import { LearningBadge } from '@/features/knowledge/components/learning-badge';
import { UploadQueuePanel, useUploadQueue } from '@/features/knowledge/components/upload-queue';
import { DedupDialog } from '@/features/knowledge/components/dedup-dialog';
import {
  createVolumeFolder,
  deleteVolumeFolder,
  moveVolumeFiles,
  renameVolumeFolder,
  volumeFoldersQueryOptions,
  volumeKeys,
  type VolumeFolder
} from '../api/volumes';

/**
 * Volume — the ONLY file upload entry point in the product. Original files
 * are preserved here as-is. Volume uploads are stored UNBOUND (no automatic
 * knowledge processing); the user binds explicitly. Folders are logical
 * grouping only — storage keys never move. Reuses the existing Gateway
 * upload pipeline (dedup probe + multipart) — no second storage path.
 */

const UPLOAD_ACCEPT = '.csv,.xlsx,.xls,.pdf,.docx,.txt,.md,.png,.jpeg,.jpg,.webp,.gif';

function classificationFor(file: KnowledgeFile): {
  key: 'dataPrep' | 'knowledge';
  icon: React.ComponentType<{ className?: string }>;
} {
  return file.kind === 'table'
    ? { key: 'dataPrep', icon: Icons.table }
    : { key: 'knowledge', icon: Icons.bookOpen };
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 || unit === 0 ? 0 : 1)} ${unit}`;
}

export function CatalogVolumePanel({
  workspaceId,
  folderId,
  newFolderRequest,
  isFavorite,
  onToggleFavorite,
  onOpenFile,
  onOpenFolder
}: {
  workspaceId: string;
  /** Active folder (null = Volume root). */
  folderId: string | null;
  /** External new-folder requests (e.g. left-panel "+" button). */
  newFolderRequest: { nonce: number; parentId: string | null } | null;
  isFavorite: boolean;
  onToggleFavorite: () => void;
  onOpenFile: (fileId: string) => void;
  onOpenFolder: (folderId: string | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const filesQuery = useQuery(
    knowledgeListQueryOptions({ limit: 200, folderId: folderId ?? 'root' })
  );
  const foldersQuery = useQuery(volumeFoldersQueryOptions());
  const files = filesQuery.data?.files ?? [];
  const folders = foldersQuery.data ?? [];
  const [search, setSearch] = React.useState('');
  const [deleteTarget, setDeleteTarget] = React.useState<KnowledgeFile | null>(null);
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [folderDialog, setFolderDialog] = React.useState<
    { mode: 'create'; parentId: string | null } | { mode: 'rename'; folder: VolumeFolder } | null
  >(null);
  const [folderName, setFolderName] = React.useState('');
  const [folderBusy, setFolderBusy] = React.useState(false);
  const [deleteFolderTarget, setDeleteFolderTarget] = React.useState<VolumeFolder | null>(null);
  const [moveOpen, setMoveOpen] = React.useState(false);
  const [moveTarget, setMoveTarget] = React.useState<string | 'root'>('root');
  const [descriptionTarget, setDescriptionTarget] = React.useState<KnowledgeFile | null>(null);
  const [descriptionDraft, setDescriptionDraft] = React.useState('');
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const [copiedPath, setCopiedPath] = React.useState(false);
  const isVolumeFavorite = isFavorite;
  const onToggleVolumeFavorite = onToggleFavorite;

  async function copyVolumePath() {
    const path = activeFolder ? activeFolder.path : '/';
    try {
      await navigator.clipboard.writeText(path);
    } catch {
      const area = document.createElement('textarea');
      area.value = path;
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      document.body.removeChild(area);
    }
    setCopiedPath(true);
    setTimeout(() => setCopiedPath(false), 1500);
  }

  const invalidateAll = React.useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: knowledgeKeys.all });
    void queryClient.invalidateQueries({ queryKey: volumeKeys.all });
  }, [queryClient]);
  const queue = useUploadQueue(invalidateAll);

  // External new-folder requests (left-panel "+"): open the dialog once
  // per nonce, targeted at the requested parent.
  const lastFolderNonce = React.useRef(0);
  React.useEffect(() => {
    if (newFolderRequest && newFolderRequest.nonce !== lastFolderNonce.current) {
      lastFolderNonce.current = newFolderRequest.nonce;
      openFolderDialog({ mode: 'create', parentId: newFolderRequest.parentId });
    }
  }, [newFolderRequest]);

  // Prune selection when the folder/search changes the visible rows.
  React.useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const alive = new Set(files.map((file) => file.fileId));
      const next = new Set([...prev].filter((id) => alive.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [files]);

  React.useEffect(() => {
    setSelected(new Set());
  }, [folderId]);

  const activeFolder = folderId ? (folders.find((f) => f.id === folderId) ?? null) : null;
  const childFolders = React.useMemo(
    () => folders.filter((f) => (f.parentId ?? null) === folderId),
    [folders, folderId]
  );
  const crumbs = React.useMemo(() => {
    if (!activeFolder) return [];
    const byId = new Map(folders.map((f) => [f.id, f]));
    const chain: VolumeFolder[] = [];
    let current: VolumeFolder | undefined = activeFolder;
    while (current) {
      chain.unshift(current);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return chain;
  }, [activeFolder, folders]);

  const normalized = search.trim().toLowerCase();
  const filtered = React.useMemo(
    () => files.filter((file) => !normalized || file.name.toLowerCase().includes(normalized)),
    [files, normalized]
  );

  async function handleDelete() {
    if (!deleteTarget) return;
    try {
      await deleteKnowledgeFile(deleteTarget.fileId);
      toast.success(t('catalog.volume.fileDeleted'));
      invalidateAll();
    } catch (error) {
      toast.error(userFacingError(error, String(error)));
    } finally {
      setDeleteTarget(null);
    }
  }

  async function handleRetry(file: KnowledgeFile) {
    try {
      await reindexKnowledgeFile(file.fileId);
      toast.success(t('catalog.volume.retryStarted'));
      invalidateAll();
    } catch (error) {
      toast.error(userFacingError(error, String(error)));
    }
  }

  function openFolderDialog(
    mode: { mode: 'create'; parentId: string | null } | { mode: 'rename'; folder: VolumeFolder }
  ) {
    setFolderName(mode.mode === 'rename' ? mode.folder.name : '');
    setFolderDialog(mode);
  }

  async function handleFolderSubmit() {
    if (!folderName.trim() || folderBusy) return;
    setFolderBusy(true);
    try {
      if (folderDialog?.mode === 'create') {
        await createVolumeFolder({ name: folderName.trim(), parentId: folderDialog.parentId });
        toast.success(t('catalog.volume.folderCreated'));
      } else if (folderDialog?.mode === 'rename') {
        await renameVolumeFolder(folderDialog.folder.id, folderName.trim());
        toast.success(t('catalog.volume.folderRenamed'));
      }
      setFolderDialog(null);
      void queryClient.invalidateQueries({ queryKey: volumeKeys.folders() });
    } catch (error) {
      toast.error(userFacingError(error, String(error)));
    } finally {
      setFolderBusy(false);
    }
  }

  async function handleDeleteFolder() {
    if (!deleteFolderTarget) return;
    try {
      await deleteVolumeFolder(deleteFolderTarget.id);
      toast.success(t('catalog.volume.folderDeleted'));
      if (deleteFolderTarget.id === folderId) onOpenFolder(deleteFolderTarget.parentId);
      void queryClient.invalidateQueries({ queryKey: volumeKeys.folders() });
    } catch (error) {
      toast.error(userFacingError(error, String(error)));
    } finally {
      setDeleteFolderTarget(null);
    }
  }

  async function handleMove() {
    if (selected.size === 0) return;
    try {
      const result = await moveVolumeFiles(
        [...selected],
        moveTarget === 'root' ? null : moveTarget
      );
      toast.success(t('catalog.volume.filesMoved', { count: result.moved }));
      setSelected(new Set());
      setMoveOpen(false);
      invalidateAll();
    } catch (error) {
      toast.error(userFacingError(error, String(error)));
    }
  }

  async function handleSaveDescription() {
    if (!descriptionTarget) return;
    try {
      await patchKnowledgeFile(descriptionTarget.fileId, {
        description: descriptionDraft.trim() ? descriptionDraft.trim() : null
      });
      toast.success(t('catalog.volume.descriptionSaved'));
      setDescriptionTarget(null);
      invalidateAll();
    } catch (error) {
      toast.error(userFacingError(error, String(error)));
    }
  }

  return (
    <div className='space-y-4'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <div>
          {/* Breadcrumb: Volume root → folder chain. */}
          <nav
            aria-label={t('catalog.volume.breadcrumb')}
            className='flex flex-wrap items-center gap-1 text-sm'
          >
            <button
              type='button'
              onClick={() => onOpenFolder(null)}
              className={cn(
                'flex items-center gap-1 rounded-md px-1.5 py-0.5 font-semibold hover:bg-accent/40',
                folderId === null && 'text-foreground'
              )}
            >
              <Icons.inbox className='size-3.5' />
              {t('catalog.volumeRoot')}
            </button>
            <Button
              size='sm'
              variant='ghost'
              className='h-6 w-6 px-0'
              onClick={() => void copyVolumePath()}
              aria-label={t('catalog.copyName')}
            >
              {copiedPath ? (
                <Icons.check className='size-3.5' />
              ) : (
                <Icons.copy className='size-3.5' />
              )}
            </Button>
            <Button
              size='sm'
              variant='ghost'
              className='h-6 w-6 px-0'
              onClick={onToggleVolumeFavorite}
              aria-label={t('catalog.toggleFavorite')}
              aria-pressed={isVolumeFavorite}
            >
              <Icons.star
                className={cn('size-3.5', isVolumeFavorite && 'fill-amber-400 text-amber-400')}
              />
            </Button>
            {crumbs.map((crumb) => (
              <React.Fragment key={crumb.id}>
                <Icons.chevronRight className='text-muted-foreground size-3' />
                <button
                  type='button'
                  onClick={() => onOpenFolder(crumb.id)}
                  className={cn(
                    'rounded-md px-1.5 py-0.5 hover:bg-accent/40',
                    crumb.id === folderId ? 'font-semibold' : 'text-muted-foreground'
                  )}
                >
                  {crumb.name}
                </button>
              </React.Fragment>
            ))}
          </nav>
          <p className='text-muted-foreground mt-0.5 max-w-xl text-xs'>
            {t('catalog.volume.description')}
          </p>
        </div>
        <div className='flex items-center gap-2'>
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t('catalog.searchPlaceholder')}
            aria-label={t('catalog.searchPlaceholder')}
            className='h-8 max-w-48'
          />
          <Button
            size='sm'
            variant='outline'
            onClick={() => openFolderDialog({ mode: 'create', parentId: folderId })}
          >
            <Icons.folderPlus className='size-3.5' />
            {t('catalog.volume.newFolder')}
          </Button>
          <Button size='sm' onClick={() => fileInputRef.current?.click()}>
            <Icons.upload className='size-3.5' />
            {t('catalog.volume.upload')}
          </Button>
          <input
            ref={fileInputRef}
            type='file'
            multiple
            accept={UPLOAD_ACCEPT}
            className='hidden'
            onChange={(event) => {
              const selectedFiles = Array.from(event.target.files ?? []);
              // Volume uploads are stored UNBOUND — no automatic knowledge
              // processing. The user binds explicitly from file detail.
              if (selectedFiles.length > 0) queue.upload(selectedFiles, { autoIndex: false });
              event.target.value = '';
            }}
          />
        </div>
      </div>

      {(filesQuery.isLoading || foldersQuery.isLoading) && <Skeleton className='h-64 w-full' />}
      {filesQuery.error instanceof Error && (
        <ErrorState error={filesQuery.error} onRetry={() => void filesQuery.refetch()} />
      )}

      {!filesQuery.isLoading && !(filesQuery.error instanceof Error) && (
        <>
          {selected.size > 0 && (
            <div className='flex flex-wrap items-center gap-2 rounded-md border border-border/60 bg-muted/30 px-3 py-1.5 text-xs'>
              <span className='font-medium'>
                {t('catalog.volume.selectedCount', { count: selected.size })}
              </span>
              <Button
                size='sm'
                variant='outline'
                className='h-7 text-xs'
                onClick={() => setMoveOpen(true)}
              >
                <Icons.folder className='size-3.5' />
                {t('catalog.volume.move')}
              </Button>
              <Button
                size='sm'
                variant='ghost'
                className='h-7 text-xs'
                onClick={() => setSelected(new Set())}
              >
                {t('knowledge.clearSelection')}
              </Button>
            </div>
          )}
          <div className='bg-card overflow-x-auto rounded-md border border-border/60'>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className='w-8'>
                    <input
                      type='checkbox'
                      checked={filtered.length > 0 && filtered.every((f) => selected.has(f.fileId))}
                      onChange={(event) => {
                        if (event.target.checked)
                          setSelected(new Set(filtered.map((f) => f.fileId)));
                        else setSelected(new Set());
                      }}
                      aria-label={t('catalog.volume.selectAll')}
                      className='size-3.5 accent-primary'
                    />
                  </TableHead>
                  <TableHead>{t('catalog.volume.colName')}</TableHead>
                  <TableHead>{t('catalog.volume.colClassification')}</TableHead>
                  <TableHead>{t('catalog.volume.colKnowledge')}</TableHead>
                  <TableHead>{t('catalog.volume.colStatus')}</TableHead>
                  <TableHead className='text-right'>{t('catalog.volume.colSize')}</TableHead>
                  <TableHead>{t('catalog.volume.colUpdated')}</TableHead>
                  <TableHead className='w-28' aria-label={t('common.actions')} />
                </TableRow>
              </TableHeader>
              <TableBody>
                {search.trim() === '' &&
                  childFolders.map((folder) => (
                    <TableRow key={folder.id} className='group'>
                      <TableCell />
                      <TableCell className='max-w-56'>
                        <button
                          type='button'
                          className='flex items-center gap-1.5 text-left font-medium hover:underline'
                          onClick={() => onOpenFolder(folder.id)}
                        >
                          <Icons.folder className='text-muted-foreground size-3.5 shrink-0' />
                          <span className='truncate'>{folder.name}</span>
                        </button>
                      </TableCell>
                      <TableCell>
                        <Badge variant='outline'>
                          {t('catalog.volume.folderBadge', { count: folder.fileCount })}
                        </Badge>
                      </TableCell>
                      <TableCell />
                      <TableCell />
                      <TableCell />
                      <TableCell />
                      <TableCell>
                        <div className='flex items-center justify-end gap-1'>
                          <Button
                            size='sm'
                            variant='ghost'
                            className='h-7 w-7 px-0'
                            onClick={() => openFolderDialog({ mode: 'rename', folder })}
                            aria-label={t('catalog.volume.renameFolder')}
                          >
                            <Icons.edit className='size-3.5' />
                          </Button>
                          <Button
                            size='sm'
                            variant='ghost'
                            className={cn('h-7 w-7 px-0 hover:text-destructive')}
                            onClick={() => setDeleteFolderTarget(folder)}
                            aria-label={t('catalog.volume.deleteFolder')}
                          >
                            <Icons.trash className='size-3.5' />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                {filtered.map((file) => {
                  const classification = classificationFor(file);
                  const Icon = classification.icon;
                  return (
                    <TableRow key={file.fileId} className='group'>
                      <TableCell>
                        <input
                          type='checkbox'
                          checked={selected.has(file.fileId)}
                          onChange={() => {
                            setSelected((prev) => {
                              const next = new Set(prev);
                              if (next.has(file.fileId)) next.delete(file.fileId);
                              else next.add(file.fileId);
                              return next;
                            });
                          }}
                          aria-label={file.name}
                          className='size-3.5 accent-primary'
                        />
                      </TableCell>
                      <TableCell className='max-w-56'>
                        <button
                          type='button'
                          className='flex items-center gap-1.5 text-left font-medium hover:underline'
                          onClick={() => onOpenFile(file.fileId)}
                        >
                          <Icon className='text-muted-foreground size-3.5 shrink-0' />
                          <span className='truncate'>{file.name}</span>
                        </button>
                        {file.description && (
                          <span className='text-muted-foreground block max-w-56 truncate text-xs font-normal'>
                            {file.description}
                          </span>
                        )}
                      </TableCell>
                      <TableCell>
                        <Badge variant='outline' className='gap-1'>
                          <Icon className='size-3' />
                          {t(`catalog.volume.classification.${classification.key}`)}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        {file.knowledgeBound ? (
                          <Badge variant='secondary' className='gap-1'>
                            <Icons.sparkles className='size-3' />
                            {t('catalog.volume.bound')}
                          </Badge>
                        ) : (
                          <span className='text-muted-foreground text-xs'>
                            {t('catalog.volume.fileOnly')}
                          </span>
                        )}
                      </TableCell>
                      <TableCell>
                        {file.status === 'ready' ? (
                          <Badge variant='secondary' className='gap-1'>
                            <Icons.circleCheck className='size-3' />
                            {t('knowledge.statusFilterReady')}
                          </Badge>
                        ) : (
                          <LearningBadge status={file.status} />
                        )}
                      </TableCell>
                      <TableCell className='text-right text-xs tabular-nums'>
                        {formatBytes(file.sizeBytes)}
                      </TableCell>
                      <TableCell className='text-muted-foreground text-xs'>
                        {file.updatedAt
                          ? new Date(file.updatedAt).toLocaleString(i18n.language)
                          : '—'}
                      </TableCell>
                      <TableCell>
                        <div className='flex items-center justify-end gap-1'>
                          <Button
                            size='sm'
                            variant='ghost'
                            className='h-7 w-7 px-0'
                            onClick={() => onOpenFile(file.fileId)}
                            aria-label={t('catalog.volume.details')}
                          >
                            <Icons.eye className='size-3.5' />
                          </Button>
                          <Button
                            size='sm'
                            variant='ghost'
                            className='h-7 w-7 px-0'
                            onClick={() => {
                              setDescriptionTarget(file);
                              setDescriptionDraft(file.description ?? '');
                            }}
                            aria-label={t('catalog.volume.editDescription')}
                          >
                            <Icons.edit className='size-3.5' />
                          </Button>
                          {file.status === 'failed' && (
                            <Button
                              size='sm'
                              variant='ghost'
                              className='h-7 w-7 px-0'
                              onClick={() => void handleRetry(file)}
                              aria-label={t('knowledge.reindex')}
                            >
                              <Icons.refresh className='size-3.5' />
                            </Button>
                          )}
                          <Button
                            size='sm'
                            variant='ghost'
                            className={cn('h-7 w-7 px-0 hover:text-destructive')}
                            onClick={() => setDeleteTarget(file)}
                            aria-label={t('knowledge.deleteFile')}
                          >
                            <Icons.trash className='size-3.5' />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
                {filtered.length === 0 && childFolders.length === 0 && (
                  <TableRow>
                    <TableCell
                      colSpan={8}
                      className='text-muted-foreground py-10 text-center text-sm'
                    >
                      {files.length === 0
                        ? t('catalog.volume.empty')
                        : t('dataPrep.noSearchResults')}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
        </>
      )}

      <UploadQueuePanel items={queue.items} onClose={queue.clear} />
      <DedupDialog
        item={queue.items.find((entry) => entry.status === 'needs-decision') ?? null}
        onDecide={queue.decide}
      />
      <ConfirmDeleteDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title={t('knowledge.deleteConfirmTitle', { name: deleteTarget?.name ?? '' })}
        description={t('knowledge.deleteConfirmBody')}
        confirmLabel={t('knowledge.deleteConfirmAction')}
        onConfirm={() => void handleDelete()}
      />

      <Dialog open={folderDialog !== null} onOpenChange={(open) => !open && setFolderDialog(null)}>
        <DialogContent className='sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>
              {folderDialog?.mode === 'rename'
                ? t('catalog.volume.renameFolderTitle')
                : t('catalog.volume.newFolderTitle')}
            </DialogTitle>
            <DialogDescription>{t('catalog.volume.folderHint')}</DialogDescription>
          </DialogHeader>
          <div className='space-y-1.5'>
            <Label htmlFor='volume-folder-name'>{t('catalog.volume.folderNameLabel')}</Label>
            <Input
              id='volume-folder-name'
              value={folderName}
              onChange={(event) => setFolderName(event.target.value)}
              maxLength={100}
            />
          </div>
          <DialogFooter>
            <Button variant='outline' onClick={() => setFolderDialog(null)} disabled={folderBusy}>
              {t('common.cancel')}
            </Button>
            <Button
              onClick={() => void handleFolderSubmit()}
              disabled={folderBusy || !folderName.trim()}
              aria-busy={folderBusy}
            >
              {folderDialog?.mode === 'rename'
                ? t('common.save')
                : t('catalog.volume.createFolder')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDeleteDialog
        open={deleteFolderTarget !== null}
        onOpenChange={(open) => !open && setDeleteFolderTarget(null)}
        title={t('catalog.volume.deleteFolderTitle', { name: deleteFolderTarget?.name ?? '' })}
        description={t('catalog.volume.deleteFolderBody')}
        confirmLabel={t('common.remove')}
        onConfirm={() => void handleDeleteFolder()}
      />

      <Dialog open={moveOpen} onOpenChange={setMoveOpen}>
        <DialogContent className='sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>{t('catalog.volume.moveTitle', { count: selected.size })}</DialogTitle>
            <DialogDescription>{t('catalog.volume.moveHint')}</DialogDescription>
          </DialogHeader>
          <div className='space-y-1.5'>
            <Label htmlFor='volume-move-target'>{t('catalog.volume.moveTargetLabel')}</Label>
            <Select value={moveTarget} onValueChange={(value) => setMoveTarget(value ?? 'root')}>
              <SelectTrigger id='volume-move-target' className='w-full'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='root'>{t('catalog.volumeRoot')}</SelectItem>
                {folders.map((folder) => (
                  <SelectItem key={folder.id} value={folder.id}>
                    {folder.path}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <DialogFooter>
            <Button variant='outline' onClick={() => setMoveOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button onClick={() => void handleMove()} disabled={selected.size === 0}>
              {t('catalog.volume.move')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={descriptionTarget !== null}
        onOpenChange={(open) => !open && setDescriptionTarget(null)}
      >
        <DialogContent className='sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>
              {t('catalog.volume.descriptionTitle', { name: descriptionTarget?.name ?? '' })}
            </DialogTitle>
          </DialogHeader>
          <div className='space-y-1.5'>
            <Label htmlFor='volume-file-description'>{t('catalog.volume.descriptionLabel')}</Label>
            <Input
              id='volume-file-description'
              value={descriptionDraft}
              onChange={(event) => setDescriptionDraft(event.target.value)}
              maxLength={2000}
            />
          </div>
          <DialogFooter>
            <Button variant='outline' onClick={() => setDescriptionTarget(null)}>
              {t('common.cancel')}
            </Button>
            <Button onClick={() => void handleSaveDescription()}>{t('common.save')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
