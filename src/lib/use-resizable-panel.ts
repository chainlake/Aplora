'use client';

import { useState, useEffect, useCallback, useRef } from 'react';

interface HotZoneConfig {
  width: number;
  alignment: 'leading' | 'trailing' | 'center';
}

interface UseResizablePanelOptions {
  min: number;
  max: number;
  storageKey: string;
  defaultWidth?: number;
  side: 'left' | 'right';
  hasDismissOnLeaveRisk?: boolean;
}

function loadStored(key: string, fallback: number): number {
  try {
    const stored = Number(window.localStorage.getItem(key));
    return Number.isFinite(stored) ? stored : fallback;
  } catch {
    return fallback;
  }
}

export function useResizablePanel({
  min,
  max,
  storageKey,
  side,
  defaultWidth,
  hasDismissOnLeaveRisk = false
}: UseResizablePanelOptions) {
  const [width, setWidth] = useState(defaultWidth ?? loadStored(storageKey, min));

  const clamp = useCallback(
    (value: number) => Math.min(max, Math.max(min, Math.floor(value))),
    [min, max]
  );

  const setPersistedWidth = useCallback(
    (value: number) => {
      const next = clamp(value);
      setWidth(next);
      try {
        window.localStorage.setItem(storageKey, String(next));
      } catch {
        /* storage unavailable */
      }
    },
    [clamp, storageKey]
  );

  useEffect(() => {
    const stored = loadStored(storageKey, min);
    setWidth(clamp(stored));
  }, [storageKey, min, clamp]);

  useEffect(() => {
    const onResize = () => setWidth((current) => clamp(current));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [clamp]);

  const startRef = useRef({ x: 0, width });

  const beginResize = useCallback(() => {
    if (typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches) {
      return;
    }
    let initialised = false;
    let startX = 0;
    let startWidth = width;

    const onMove = (event: PointerEvent) => {
      if (!initialised) {
        startX = event.clientX;
        startWidth = width;
        initialised = true;
        return;
      }
      const delta = side === 'right' ? startX - event.clientX : event.clientX - startX;
      setPersistedWidth(startWidth + delta);
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, [side, width, setPersistedWidth]);

  // 热区配置：width 代表总宽度（对称场景表示总宽，单向场景也表示总宽）
  // 对称（常驻面板）：左右各占 width/2，即 left/right: -(width/2), 或 left: width/2; right: -(width/2)
  // 单向（Peek）：仅一侧占 width，即 left: boundary
  const hotZoneConfig: HotZoneConfig = hasDismissOnLeaveRisk
    ? { width: 12, alignment: side === 'left' ? 'leading' : 'trailing' }
    : { width: 12, alignment: 'center' };

  return { width, setWidth: setPersistedWidth, beginResize, startRef, hotZoneConfig };
}
