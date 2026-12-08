'use client';

import { Icons } from '@/components/icons';

/**
 * File-type icon by (kind, mime) — same visual language as the composer
 * attachment `KindIcon`, plus image/video which that one leaves generic.
 * Tabler set only (no lucide): this directory is outside the DESIGN §2.4
 * icon exception.
 */
export function FileKindIcon({
  kind,
  mime,
  className = 'size-4.5 shrink-0 text-muted-foreground'
}: {
  kind?: string;
  mime?: string;
  className?: string;
}) {
  const m = mime ?? '';
  if (kind === 'table') return <Icons.table className={className} />;
  if (kind === 'audio' || m.startsWith('audio/')) return <Icons.music className={className} />;
  if (kind === 'image' || m.startsWith('image/')) return <Icons.media className={className} />;
  if (m.startsWith('video/')) return <Icons.video className={className} />;
  if (m === 'application/pdf') return <Icons.fileTypePdf className={className} />;
  if (m.includes('wordprocessing') || m === 'application/msword')
    return <Icons.fileTypeDoc className={className} />;
  if (m.includes('spreadsheet') || m === 'application/vnd.ms-excel')
    return <Icons.fileTypeXls className={className} />;
  if (m === 'application/zip') return <Icons.fileZip className={className} />;
  if (kind === 'document' || kind === 'other') return <Icons.page className={className} />;
  return <Icons.paperclip className={className} />;
}
