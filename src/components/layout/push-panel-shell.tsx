'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { useMediaQuery } from '@/hooks/use-media-query';

export type PushPanelMode = 'side' | 'float' | 'full';

type PushPanelShellProps = {
  open: boolean;
  overlay: boolean;
  width: number;
  onWidthChange: (width: number) => void;
  children: React.ReactNode;
  className?: string;
  resizeSide?: 'left' | 'right';
  resizable?: boolean;
  rightOffset?: number;
  hasDismissOnLeaveRisk?: boolean;
  /**
   * Shell geometry. `side` is the classic docked rail (pushes content);
   * `float` is a floating card that never pushes; `full` covers the
   * viewport. Defaults to `side` so existing callers are unaffected.
   */
  mode?: PushPanelMode;
  /**
   * opencode-style floating card for `side` mode: rounded corners with an
   * 8px margin to the viewport's top/right/bottom edges (and to the pushed
   * content on desktop) instead of a flush full-height dock. `float` keeps
   * its own card geometry, `full` stays square, and the phone sheet is
   * untouched.
   */
  card?: boolean;
  /**
   * Docked (non-card) side mode extends to the viewport top and bottom
   * edge-to-edge. There is no app header anymore, so nothing needs to sit
   * below chrome. Floating cards (`card`) always use the 8px grid instead.
   */
  topEdge?: boolean;
};

export function PushPanelShell({
  open,
  overlay,
  width,
  onWidthChange,
  children,
  className,
  resizeSide = 'right',
  resizable = true,
  rightOffset = 0,
  hasDismissOnLeaveRisk = false,
  mode = 'side',
  topEdge = false,
  card = false
}: PushPanelShellProps) {
  const { t } = useTranslation();
  const [isResizing, setIsResizing] = React.useState(false);
  // Phone sheet: floating cards dock to the bottom edge instead of
  // floating at the right.
  const { isOpen: isPhone } = useMediaQuery('(max-width: 767px)');
  // hotZoneWidth 代表总宽度（左右各占一半）
  // hasDismissOnLeaveRisk 仅影响对齐方向，两种情况宽度都是 12px
  const hotZoneWidth = 12;

  function handlePointerDown(event: React.PointerEvent) {
    if (overlay) return;
    event.preventDefault();

    setIsResizing(true);
    let startX = event.clientX;
    const startWidth = width;

    const onMove = (move: PointerEvent) => {
      const delta = resizeSide === 'right' ? startX - move.clientX : move.clientX - startX;
      onWidthChange(startWidth + delta);
    };

    const onUp = () => {
      setIsResizing(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  const isFloat = mode === 'float';
  const isFull = mode === 'full';
  // Full-height side panel sits above page content (z-30) but below
  // dialogs and tooltips (z-50). Floating/fullscreen are overlays too.
  const zIndex = isFull ? 'z-50' : mode !== 'side' || topEdge ? 'z-40' : overlay ? 'z-50' : 'z-30';

  return (
    <aside
      data-slot='ask-ai-panel'
      // Closed panels stay mounted (width transition) but must never take
      // focus: `inert` removes the whole subtree from focus/tab order, which
      // is what kept stealing the caret into this invisible 0-width panel
      // when another surface (e.g. the agent page's New chat) remounted.
      inert={!open}
      aria-hidden={!open || undefined}
      className={cn(
        // `max-w-[100vw]`: the AI panel persists a 400px width and metadata
        // 316px — both wider than a 360px phone. The pixel `width` style
        // below still drives desktop sizing; this only caps the visual box
        // on narrow viewports (Batch 4 phone pass).
        'fixed flex max-w-[100vw] flex-col bg-background transition-[width,opacity] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]',
        zIndex,
        !open && 'overflow-hidden border-0 opacity-0 pointer-events-none',
        // Docked rail: push shadow, no border (opencode parity: floating
        // cards separate by shadow, not hairlines). Floating card and
        // fullscreen paint their own chrome.
        mode === 'side' && !card && 'shadow-xl',
        (isFloat || (card && !isPhone && !isFull)) && 'rounded-lg shadow-md',
        className
      )}
      style={
        isFull
          ? { top: 0, bottom: 0, left: 0, right: 0 }
          : isFloat
            ? isPhone
              ? { top: 'auto', bottom: 12, left: 12, right: 12, maxHeight: '80dvh' }
              : {
                  top: 'auto',
                  bottom: 24,
                  right: 16,
                  width: open ? `${width}px` : '0px',
                  height: 'min(40rem, calc(100dvh - 7.5rem))'
                }
            : card && !isPhone
              ? // Floating card (desktop push + overlay alike): 8px off the
                // viewport's top/right/bottom edges, aligned with the
                // content card (the stage carries an 8px gutter on all
                // sides now that the app header is gone). The pushed
                // content's own 8px gutter supplies the gap between the
                // two cards.
                {
                  top: 8,
                  bottom: 8,
                  right: open ? `${rightOffset + 8}px` : '0px',
                  width: open ? `${width}px` : '0px'
                }
              : {
                  top: topEdge ? 0 : 'var(--top-bar-height)',
                  bottom: 0,
                  right: open ? `${rightOffset}px` : '0px',
                  width: open ? `${width}px` : '0px'
                }
      }
    >
      {mode === 'side' && !overlay && resizable && (
        <div
          className='group resize-handle-hotzone absolute inset-y-0 z-10 transition-all'
          style={resizeSide === 'right' ? { left: -6, width: 12 } : { right: -6, width: 12 }}
        >
          <button
            type='button'
            className='absolute inset-0 cursor-ew-resize'
            onPointerDown={handlePointerDown}
            aria-label={t('common.resizePanel')}
          />
          <div
            className={cn(
              'absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-all pointer-events-none',
              isResizing
                ? 'bg-primary-strong w-0.5'
                : 'bg-muted-foreground/40 opacity-0 group-hover:opacity-100'
            )}
          />
        </div>
      )}
      {children}
    </aside>
  );
}
