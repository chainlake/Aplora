import { createElement, lazy, Suspense } from 'react';

type DynamicOptions = {
  loading?: () => React.ReactNode;
  ssr?: boolean;
};

// This helper accepts lazily imported components with arbitrary prop shapes.
// oxlint-disable-next-line typescript/no-explicit-any
export default function dynamic<T extends React.ComponentType<any>>(
  loader: () => Promise<{ default: T } | T>,
  options: DynamicOptions = {}
): React.ComponentType<React.ComponentProps<T>> {
  const LazyComponent = lazy(async () => {
    const loaded = await loader();
    return typeof loaded === 'function' ? { default: loaded } : loaded;
  });

  return function DynamicComponent(props: React.ComponentProps<T>): React.ReactElement {
    return (
      <Suspense fallback={options.loading?.() ?? null}>
        {createElement(LazyComponent, props)}
      </Suspense>
    );
  };
}
