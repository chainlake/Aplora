'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { Icons } from '@/components/icons';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/**
 * Headless image-upload trigger (avatar or org logo). Used by both
 * `ProfileInfoCard` (user image) and the org settings flow — the parent
 * provides the `onUpload` / `onRemove` callbacks so the actual API lives
 * next to its hook. Frontend-only validation here: rejects non-image MIME
 * and files over `maxSizeBytes` (default 10 MB) before any network call.
 */
const ACCEPTED_MIME = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;

export function AvatarUploader({
  imageUrl,
  fallbackText,
  fallbackIcon,
  alt,
  canEdit,
  onUpload,
  onRemove,
  uploadLabel,
  removeLabel,
  sizeClassName = 'size-16',
  maxSizeBytes = DEFAULT_MAX_BYTES,
  shape = 'square',
  hint
}: {
  /** Current image URL. `null` / `undefined` = no image uploaded. */
  imageUrl: string | null | undefined;
  /** Text used in the avatar fallback (typically user initials or org slug). */
  fallbackText: string;
  /** Optional override for the fallback — e.g. an icon for org logos without
   * an imageUrl. When provided, the `AvatarFallback` renders this instead of
   * `fallbackText`. */
  fallbackIcon?: React.ReactNode;
  /** Alt text for the `<AvatarImage>`. */
  alt: string;
  /** When false, the controls are hidden (e.g. non-admins on the org logo). */
  canEdit: boolean;
  /** Called with the validated file. Throw to surface an error toast in the
   * parent. The component itself does NOT call any backend API. Required only
   * when `canEdit` is true. */
  onUpload?: (file: File) => Promise<void> | void;
  /** Called when the user removes the current image. Same contract. Required
   * only when `canEdit` is true. */
  onRemove?: () => Promise<void> | void;
  uploadLabel?: string;
  removeLabel?: string;
  sizeClassName?: string;
  maxSizeBytes?: number;
  /** Avatar contour. User avatars use `circle`; org logos keep `square`. */
  shape?: 'circle' | 'square';
  /** Optional helper text rendered under the upload controls (edit mode). */
  hint?: React.ReactNode;
}): React.ReactElement {
  const { t } = useTranslation();
  const resolvedUploadLabel = uploadLabel ?? t('common.change');
  const resolvedRemoveLabel = removeLabel ?? t('common.remove');
  const inputRef = React.useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = React.useState(false);
  const [removing, setRemoving] = React.useState(false);

  const handlePick = () => {
    inputRef.current?.click();
  };

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Always reset so re-selecting the same file fires onChange again.
    event.target.value = '';
    if (!file) return;
    if (!ACCEPTED_MIME.includes(file.type)) {
      toast.error(t('common.unsupportedFileType'));
      return;
    }
    if (file.size > maxSizeBytes) {
      const mb = Math.round(maxSizeBytes / 1024 / 1024);
      toast.error(t('common.fileTooLarge', { mb }));
      return;
    }
    setUploading(true);
    try {
      await onUpload?.(file);
    } finally {
      setUploading(false);
    }
  };

  const handleRemove = async () => {
    setRemoving(true);
    try {
      await onRemove?.();
    } finally {
      setRemoving(false);
    }
  };

  const hasImage = Boolean(imageUrl);
  const busy = uploading || removing;
  const radiusClass = shape === 'circle' ? 'rounded-full' : 'rounded-md';

  return (
    <div className='flex items-start gap-4'>
      <Avatar className={cn(sizeClassName, radiusClass)}>
        {imageUrl ? <AvatarImage src={imageUrl} alt={alt} /> : null}
        <AvatarFallback className={cn('text-sm font-medium', radiusClass)}>
          {fallbackIcon ?? (fallbackText.slice(0, 2).toUpperCase() || '?')}
        </AvatarFallback>
      </Avatar>
      {canEdit ? (
        <div className='flex flex-col items-start gap-2'>
          <input
            ref={inputRef}
            type='file'
            accept='image/png,image/jpeg,image/webp,image/gif'
            className='hidden'
            onChange={handleFileChange}
            disabled={busy}
          />
          <div className='flex items-center gap-3'>
            <Button
              type='button'
              size='sm'
              variant='outline'
              isLoading={uploading}
              disabled={busy}
              onClick={handlePick}
            >
              <Icons.upload className='mr-1.5 size-3.5' /> {resolvedUploadLabel}
            </Button>
            {hasImage ? (
              <Button
                type='button'
                size='sm'
                variant='ghost'
                isLoading={removing}
                disabled={busy}
                onClick={handleRemove}
                className='text-destructive hover:text-destructive h-auto px-2 py-0 text-xs'
              >
                {resolvedRemoveLabel}
              </Button>
            ) : null}
          </div>
          {hint ? <p className='text-muted-foreground text-body'>{hint}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
