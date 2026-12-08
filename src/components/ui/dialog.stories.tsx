import type { Meta, StoryObj } from '@storybook/react-vite';
import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';

/**
 * Dialog + the shared destructive-confirmation tiers (L1/L2/L3).
 * All copy comes from the real locale bundles via `useTranslation`,
 * same as production call sites.
 */
function FormDialog() {
  const { t } = useTranslation();
  return (
    <Dialog>
      <DialogTrigger render={<Button variant='outline'>{t('common.save')}</Button>} />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('orgDetails.orgName')}</DialogTitle>
          <DialogDescription>{t('orgDetails.title')}</DialogDescription>
        </DialogHeader>
        <div className='grid gap-2'>
          <Label htmlFor='ws-name'>{t('orgDetails.orgName')}</Label>
          <Input id='ws-name' defaultValue='BSC' />
        </div>
        <DialogFooter>
          <DialogClose render={<Button variant='outline'>{t('common.cancel')}</Button>} />
          <DialogClose render={<Button>{t('common.save')}</Button>} />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DeleteL1() {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(true);
  return (
    <ConfirmDeleteDialog
      open={open}
      onOpenChange={setOpen}
      title={t('agentV2.deleteThreadTitle')}
      description={t('agentV2.deleteThreadDescription', { title: 'Q4 forecast' })}
      confirmLabel={t('agent.delete')}
      onConfirm={() => setOpen(false)}
    />
  );
}

function DeleteL2() {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(true);
  return (
    <ConfirmDeleteDialog
      open={open}
      onOpenChange={setOpen}
      title={t('dashboard.deleteDashboardConfirm', { title: 'Q4 forecast' })}
      description={t('common.actionCannotBeUndone')}
      confirmLabel={t('agent.delete')}
      requireText='Q4 forecast'
      onConfirm={() => setOpen(false)}
    />
  );
}

function DeleteL3() {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(true);
  return (
    <ConfirmDeleteDialog
      open={open}
      onOpenChange={setOpen}
      title={t('danger.dialogTitle')}
      description={t('danger.dialogDesc')}
      confirmLabel={t('danger.deleteButton')}
      requireText={t('danger.confirmPlaceholder')}
      requireLabel={t('danger.confirmLabel')}
      onConfirm={() => setOpen(false)}
    />
  );
}

const meta: Meta = {
  title: 'Overlays/Dialog',
  parameters: { layout: 'centered' }
};

export default meta;

export const Form: StoryObj = { render: () => <FormDialog /> };
export const DeleteL1SingleClick: StoryObj = { render: () => <DeleteL1 /> };
export const DeleteL2NamedResource: StoryObj = { render: () => <DeleteL2 /> };
export const DeleteL3TypedConfirmation: StoryObj = { render: () => <DeleteL3 /> };
