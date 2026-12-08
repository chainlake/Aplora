'use client';

import { useEffect, useState } from 'react';
import { useAuiState } from '@assistant-ui/react';
import { useShallow } from 'zustand/react/shallow';

import { gatewayFetch } from '@/lib/gateway-client';

const useFileSrc = (file: File | undefined) => {
  const [entry, setEntry] = useState<{ file: File; url: string } | undefined>(undefined);

  useEffect(() => {
    if (!file) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setEntry(undefined);
      return;
    }
    const objectUrl = URL.createObjectURL(file);
    setEntry({ file, url: objectUrl });
    return () => {
      URL.revokeObjectURL(objectUrl);
    };
  }, [file]);

  return entry !== undefined && entry.file === file ? entry.url : undefined;
};

const useGatewayImageUrl = (src: string | undefined) => {
  const [blobUrl, setBlobUrl] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (!src || src.startsWith('blob:') || src.startsWith('data:')) {
      setBlobUrl(undefined);
      return;
    }
    // Only gateway URLs need authenticated fetch; external URLs pass through.
    if (!src.includes('/api/ai-chat/files/')) {
      setBlobUrl(src);
      return;
    }
    let cancelled = false;
    let objectUrl: string | undefined;
    void gatewayFetch(src, { method: 'GET' })
      .then((res) => {
        if (!res.ok) throw new Error(`Image fetch failed: ${res.status}`);
        return res.blob();
      })
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setBlobUrl(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setBlobUrl(src);
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [src]);
  return blobUrl;
};

export const useAttachmentSrc = () => {
  const { file, src: rawSrc } = useAuiState(
    useShallow((s): { file?: File; src?: string } => {
      if (s.attachment?.type !== 'image') return {};
      if (s.attachment.file) return { file: s.attachment.file };
      // Composer/history attachments can carry holes in `content` while an
      // upload is being recycled — one undefined entry would make this
      // selector throw ('reading type' of undefined) inside
      // useSyncExternalStore and white-screen the thread.
      const src = s.attachment?.content?.filter(
        (c) => !!c && typeof c === 'object' && c.type === 'image'
      )[0]?.image;
      if (!src) return {};
      return { src: typeof src === 'string' ? src : undefined };
    })
  );

  const fileUrl = useFileSrc(file);
  const gatewayUrl = useGatewayImageUrl(rawSrc);
  return fileUrl ?? gatewayUrl ?? rawSrc;
};
