'use client';

import { useTranslation } from 'react-i18next';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import { Icons } from '@/components/icons';

import type { ModelRelationship } from '../api/types';
import { relationshipLabel } from '../utils/model-graph';

export function ManageRelationshipsDialog({
  open,
  onOpenChange,
  relationships,
  onEdit,
  onDelete,
  onNew,
  onToggleActive
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  relationships: ModelRelationship[];
  onEdit: (relationship: ModelRelationship) => void;
  onDelete: (relationship: ModelRelationship) => void;
  onNew: () => void;
  onToggleActive: (relationship: ModelRelationship) => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-h-[85vh] max-w-4xl overflow-y-auto'>
        <DialogHeader>
          <DialogTitle>{t('model.canvas.manageRelationships')}</DialogTitle>
          <DialogDescription>{t('model.canvas.manageRelationshipsDesc')}</DialogDescription>
        </DialogHeader>
        <div className='flex items-center justify-between gap-2'>
          <span className='text-muted-foreground text-xs'>
            {t('model.canvas.relationshipCount', { count: relationships.length })}
          </span>
          <Button type='button' size='sm' onClick={onNew}>
            <Icons.add className='size-3.5' />
            {t('model.canvas.newRelationship')}
          </Button>
        </div>
        {relationships.length === 0 ? (
          <div className='border-border/70 flex min-h-32 flex-col items-center justify-center gap-1 rounded-lg border border-dashed p-6 text-center'>
            <p className='text-sm font-medium'>{t('model.canvas.noRelationships')}</p>
            <p className='text-muted-foreground text-xs'>{t('model.canvas.noRelationshipsHint')}</p>
          </div>
        ) : (
          <div className='overflow-x-auto rounded-md border'>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('model.canvas.relationshipFrom')}</TableHead>
                  <TableHead>{t('model.canvas.relationshipTo')}</TableHead>
                  <TableHead>{t('model.canvas.cardinality')}</TableHead>
                  <TableHead>{t('model.canvas.active')}</TableHead>
                  <TableHead>{t('model.canvas.source')}</TableHead>
                  <TableHead className='text-right'>{t('model.canvas.actions')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {relationships.map((relationship) => (
                  <TableRow key={relationship.id}>
                    <TableCell>
                      <div className='text-xs font-medium'>{relationship.sourceModelName}</div>
                      <div className='text-muted-foreground font-mono text-dense'>
                        {relationship.sourceColumns.join(', ')}
                      </div>
                    </TableCell>
                    <TableCell>
                      <div className='text-xs font-medium'>{relationship.targetModelName}</div>
                      <div className='text-muted-foreground font-mono text-dense'>
                        {relationship.targetColumns.join(', ')}
                      </div>
                    </TableCell>
                    <TableCell>
                      <Badge variant='secondary'>
                        {t(`model.canvas.cardinalityShort_${relationship.cardinality}`)}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <button
                        type='button'
                        className='text-xs underline-offset-2 hover:underline'
                        onClick={() => onToggleActive(relationship)}
                        disabled={!relationship.canMutate}
                      >
                        {relationship.isActive
                          ? t('model.canvas.active')
                          : t('model.canvas.inactive')}
                      </button>
                    </TableCell>
                    <TableCell>
                      <Badge variant='outline'>
                        {relationship.source === 'ai_agent'
                          ? t('model.sourceAgent')
                          : t('model.sourceManual')}
                      </Badge>
                    </TableCell>
                    <TableCell className='text-right'>
                      <div className='flex items-center justify-end gap-1'>
                        <button
                          type='button'
                          className='text-muted-foreground hover:bg-accent hover:text-accent-foreground grid size-7 place-items-center rounded-md'
                          aria-label={t('model.canvas.editRelationshipAria', {
                            name: relationshipLabel(relationship)
                          })}
                          onClick={() => onEdit(relationship)}
                        >
                          <Icons.edit className='size-3.5' />
                        </button>
                        <button
                          type='button'
                          className='text-muted-foreground hover:bg-destructive/10 hover:text-destructive grid size-7 place-items-center rounded-md'
                          aria-label={t('model.canvas.deleteRelationshipAria', {
                            name: relationshipLabel(relationship)
                          })}
                          onClick={() => onDelete(relationship)}
                          disabled={!relationship.canMutate}
                        >
                          <Icons.trash className='size-3.5' />
                        </button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
