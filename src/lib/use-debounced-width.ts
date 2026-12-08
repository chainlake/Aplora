import { useCallback, useEffect, useRef, useState } from 'react';

export function useDebouncedWidth(delay = 150) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1280);

  const measure = useCallback(() => {
    if (ref.current && ref.current.offsetWidth > 0) {
      setWidth(ref.current.offsetWidth);
    }
  }, []);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    let timer: ReturnType<typeof setTimeout>;
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(measure, delay);
    });
    observer.observe(node);
    measure();
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [delay, measure]);

  useEffect(() => {
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [measure]);

  return { ref, width };
}
