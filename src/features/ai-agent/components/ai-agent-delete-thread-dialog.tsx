import { useTranslation } from 'react-i18next';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';

interface AiAgentDeleteThreadDialogProps {
  open: boolean;
  isDeleting: boolean;
  error: string | null;
  onOpenChange: (open: boolean) => void;
  onClosed: () => void;
  onConfirm: () => void;
}

export function AiAgentDeleteThreadDialog({
  open,
  isDeleting,
  error,
  onOpenChange,
  onClosed,
  onConfirm
}: AiAgentDeleteThreadDialogProps) {
  const { t } = useTranslation();
  return (
    <ConfirmDeleteDialog
      open={open}
      onOpenChange={onOpenChange}
      onClosed={onClosed}
      title={t('agent.deleteTitle')}
      description={t('agent.deleteDesc')}
      confirmLabel={t('agent.delete')}
      loadingLabel={t('agent.deleting')}
      loading={isDeleting}
      error={error}
      onConfirm={onConfirm}
    />
  );
}
