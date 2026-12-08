'use client';

import * as React from 'react';

import { Icons } from '@/components/icons';
import Image from '@/spa/image';
import { gatewayFetch } from '@/lib/gateway-client';
import { cn } from '@/lib/utils';

/** Gateway file-bytes path (auth via gatewayFetch — never a raw <img src>). */
export function workspaceFileContentPath(fileId: string): string {
  return `/api/ai-chat/files/${encodeURIComponent(fileId)}/content`;
}

export type ThumbState =
  | { status: 'loading' }
  | { status: 'ready'; url: string }
  | { status: 'failed' };

/**
 * 2.5 (post-review): blob thumbnails with auth. gatewayFetch attaches the
 * bearer token and resolves the gateway base URL; the bytes become a
 * blob: URL (revoked on unmount / fileId change). Loading shows a muted
 * placeholder, failure shows an icon — never a broken <img>.
 */
export function useWorkspaceThumbUrl(fileId: string | null): ThumbState {
  const [state, setState] = React.useState<ThumbState>({ status: 'loading' });
  React.useEffect(() => {
    if (!fileId) {
      setState({ status: 'failed' });
      return;
    }
    let cancelled = false;
    let objectUrl: string | undefined;
    setState({ status: 'loading' });
    void gatewayFetch(workspaceFileContentPath(fileId), { method: 'GET' })
      .then((response) => {
        if (!response.ok) throw new Error(`thumb fetch failed: ${response.status}`);
        return response.blob();
      })
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setState({ status: 'ready', url: objectUrl });
      })
      .catch(() => {
        if (!cancelled) setState({ status: 'failed' });
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [fileId]);
  return state;
}

export function WorkspaceThumb({
  fileId,
  alt,
  className,
  fallbackClassName
}: {
  fileId: string;
  alt: string;
  className?: string;
  fallbackClassName?: string;
}) {
  const thumb = useWorkspaceThumbUrl(fileId);
  if (thumb.status === 'ready') {
    return <Image src={thumb.url} alt={alt} className={className} />;
  }
  if (thumb.status === 'failed') {
    return (
      <span
        className={cn(
          'flex items-center justify-center text-muted-foreground',
          fallbackClassName ?? className
        )}
      >
        <Icons.page className='size-5' aria-hidden />
      </span>
    );
  }
  return <span aria-hidden className={cn('animate-pulse bg-muted', className)} />;
}
