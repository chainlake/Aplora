'use client';

import { useTranslation } from 'react-i18next';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';

import type { DedupChoice, QueueItem } from './upload-queue';

/**
 * Dedup decision for one queued upload: the server already holds identical
 * bytes (any name) or the same name with different bytes. Replace overwrites
 * that row and re-indexes; keep both mints "name (2).ext"; cancel drops it.
 */
export function DedupDialog({
  item,
  onDecide
}: {
  item: QueueItem | null;
  onDecide: (id: string, choice: DedupChoice) => void;
}) {
  const { t } = useTranslation();
  const match = item?.match;
  return (
    <AlertDialog open={item !== null}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t('knowledge.dedupTitle', { name: item?.name ?? '' })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {match?.match === 'identical'
              ? t('knowledge.dedupIdentical', { existing: match.file?.name ?? '' })
              : t('knowledge.dedupSameName', { existing: match?.file?.name ?? '' })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className='flex-col items-stretch gap-2 sm:flex-col'>
          <div className='flex flex-col gap-2'>
            <AlertDialogAction onClick={() => item && onDecide(item.id, 'replace')}>
              {t('knowledge.dedupReplace')}
            </AlertDialogAction>
            <Button variant='outline' onClick={() => item && onDecide(item.id, 'keep-both')}>
              {t('knowledge.dedupKeepBoth')}
            </Button>
          </div>
          <AlertDialogCancel onClick={() => item && onDecide(item.id, 'cancel')}>
            {t('knowledge.cancel')}
          </AlertDialogCancel>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
