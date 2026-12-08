'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { focusOnMount } from '@/lib/utils';

export interface ConfirmDeleteDialogProps {
  open: boolean;
  /** Optional so callers can lock the dialog while deleting (e.g. pass
      `deleting ? undefined : setOpen`), mirroring Base-UI's own prop. */
  onOpenChange?: (open: boolean) => void;
  /** Dialog title — may embed the resource name. Long unbroken names wrap
      via the shared AlertDialog styles, no per-site fixups needed. */
  title: React.ReactNode;
  description?: React.ReactNode;
  /** Delete-button label (and its pending label while `loading`). */
  confirmLabel: string;
  loadingLabel?: string;
  cancelLabel?: string;
  loading?: boolean;
  /** Server error rendered above the footer (keeps the dialog open). */
  error?: React.ReactNode;
  /**
   * L3 typed confirmation: when set, the user must type this exact text
   * (e.g. the org name) to enable the confirm button. Omit for L1/L2
   * single-click confirmation. See AGENTS.md "Delete confirmations".
   */
  requireText?: string;
  requireLabel?: React.ReactNode;
  onConfirm: () => void;
  /** Fires after the close transition (e.g. to clear a server error). */
  onClosed?: () => void;
}

/**
 * The single shared destructive-confirmation dialog. Every delete /
 * remove / revoke flow renders this instead of assembling AlertDialog /
 * Dialog primitives or `window.confirm` by hand, so destructive confirms
 * share one shell, one transition, and one button style.
 */
export function ConfirmDeleteDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  loadingLabel,
  cancelLabel,
  loading = false,
  error,
  requireText,
  requireLabel,
  onConfirm,
  onClosed
}: ConfirmDeleteDialogProps) {
  const { t } = useTranslation();
  const [confirmText, setConfirmText] = React.useState('');

  React.useEffect(() => {
    if (!open) setConfirmText('');
  }, [open]);

  const typed = requireText === undefined || confirmText === requireText;
  const busy = loading;

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!typed || busy) return;
    onConfirm();
  };

  // The confirm button reuses the design-system destructive Button
  // (same component + variant as the Delete-organization dialog), so it
  // stays red in both themes. Do NOT hand-roll bg-destructive classes on
  // AlertDialogAction here: its base carries `dark:bg-white`, which
  // tailwind-merge keeps alongside a non-prefixed `bg-destructive` and
  // turns the button white in dark mode.
  const confirmButton = (
    <Button
      type={requireText !== undefined ? 'submit' : 'button'}
      variant='destructive'
      onClick={requireText !== undefined ? undefined : onConfirm}
      disabled={busy || !typed}
    >
      {busy && loadingLabel ? loadingLabel : confirmLabel}
    </Button>
  );

  const footer = (
    <AlertDialogFooter>
      <AlertDialogCancel disabled={busy}>{cancelLabel ?? t('common.cancel')}</AlertDialogCancel>
      {confirmButton}
    </AlertDialogFooter>
  );

  return (
    <AlertDialog
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) onClosed?.();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description ? <AlertDialogDescription>{description}</AlertDialogDescription> : null}
        </AlertDialogHeader>
        {error ? <p className='text-destructive text-sm'>{error}</p> : null}
        {requireText !== undefined ? (
          <form onSubmit={submit} className='space-y-4'>
            <div className='space-y-1.5'>
              {requireLabel ? <Label htmlFor='confirm-delete-input'>{requireLabel}</Label> : null}
              <Input
                id='confirm-delete-input'
                value={confirmText}
                onChange={(event) => setConfirmText(event.target.value)}
                autoComplete='off'
                disabled={busy}
                ref={focusOnMount}
              />
            </div>
            {footer}
          </form>
        ) : (
          footer
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
