import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

const STICKY_TOLERANCE = 48;

/**
 * Sticky-bottom auto-scroll for a scroll container.
 *
 * - While the user stays at (or near) the bottom, content updates scroll the
 *   container to the latest content.
 * - Once the user scrolls up away from the bottom, following stops and is not
 *   restarted automatically.
 * - Scrolling back to the bottom resumes following.
 * - Programmatic scrolls are recorded by their exact target position so the
 *   `scroll` event they trigger is never mistaken for a user gesture that
 *   cancels the follow.
 *
 * The container element may mount/unmount (e.g. inside a collapsible or a
 * conditionally rendered list); the listener is (re)attached as needed.
 */
export function useStickyAutoScroll<T extends HTMLElement>(containerRef: RefObject<T | null>) {
  const stickToBottomRef = useRef(true);
  const [isStuck, setIsStuck] = useState(true);
  const lastProgrammaticTopRef = useRef<number | null>(null);
  const attachedElRef = useRef<HTMLElement | null>(null);

  const onScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;

    if (el.scrollTop === lastProgrammaticTopRef.current) {
      lastProgrammaticTopRef.current = null;
      if (!stickToBottomRef.current) {
        stickToBottomRef.current = true;
        setIsStuck(true);
      }
      return;
    }
    lastProgrammaticTopRef.current = null;

    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICKY_TOLERANCE;
    if (atBottom !== stickToBottomRef.current) {
      stickToBottomRef.current = atBottom;
      setIsStuck(atBottom);
    }
  }, [containerRef]);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    if (attachedElRef.current !== el) {
      attachedElRef.current?.removeEventListener('scroll', onScroll);
      el.addEventListener('scroll', onScroll, { passive: true });
      attachedElRef.current = el;
    }

    if (stickToBottomRef.current) {
      const target = el.scrollHeight - el.clientHeight;
      lastProgrammaticTopRef.current = target;
      el.scrollTop = target;
    }
  });

  useEffect(
    () => () => {
      attachedElRef.current?.removeEventListener('scroll', onScroll);
      attachedElRef.current = null;
    },
    [onScroll]
  );

  const scrollToBottom = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    setIsStuck(true);
    const target = el.scrollHeight - el.clientHeight;
    lastProgrammaticTopRef.current = target;
    el.scrollTop = target;
  }, [containerRef]);

  return { isStuck, scrollToBottom };
}
