'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { useUpdateNotebook } from '../api/queries';
import type { Notebook } from '../api/types';

/**
 * Rename / re-describe a pipeline. Writes through the notebook PATCH
 * endpoint; cell content is untouched (the working copy on the Notebook
 * page stays authoritative for cells while it is open).
 */
export function NotebookRenameDialog({
  open,
  onOpenChange,
  notebook
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  notebook: Notebook;
}) {
  const { t } = useTranslation();
  const [title, setTitle] = React.useState(notebook.title);
  const [description, setDescription] = React.useState(notebook.description ?? '');
  const [saving, setSaving] = React.useState(false);
  const updateMutation = useUpdateNotebook(notebook.id);

  React.useEffect(() => {
    if (open) {
      setTitle(notebook.title);
      setDescription(notebook.description ?? '');
    }
  }, [open, notebook.title, notebook.description]);

  async function handleSave() {
    if (!title.trim() || saving) return;
    setSaving(true);
    try {
      await updateMutation.mutateAsync({
        title: title.trim(),
        description: description.trim() ? description.trim() : null
      });
      toast.success(t('notebooks.renamed'));
      onOpenChange(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('notebooks.renameFailed'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>{t('notebooks.renameTitle')}</DialogTitle>
          <DialogDescription>{t('notebooks.renameDescription')}</DialogDescription>
        </DialogHeader>
        <div className='space-y-3'>
          <div className='space-y-1.5'>
            <Label htmlFor='notebook-rename-title'>{t('notebooks.titleLabel')}</Label>
            <Input
              id='notebook-rename-title'
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              maxLength={160}
            />
          </div>
          <div className='space-y-1.5'>
            <Label htmlFor='notebook-rename-description'>
              {t('notebooks.renameDescriptionLabel')}
            </Label>
            <Textarea
              id='notebook-rename-description'
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              rows={2}
              maxLength={2000}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant='outline' onClick={() => onOpenChange(false)} disabled={saving}>
            {t('common.cancel')}
          </Button>
          <Button
            onClick={() => void handleSave()}
            disabled={saving || !title.trim()}
            aria-busy={saving}
          >
            {t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
