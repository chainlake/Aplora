'use client';

import * as React from 'react';

import { cn } from '@/lib/utils';

/**
 * Platform-native `<select>` with the shared form-control skin (DESIGN §4).
 *
 * Dense filter builders and dialog forms use the native popup because it is
 * faster, fully keyboard/screen-reader native, and matches the compact h-8 /
 * `xs` control row better than a portalled Base UI Select. Every native
 * select must go through this primitive so the border, focus ring and
 * disabled state stay in lockstep with `ui/input`; use `ui/select` when a
 * styled, searchable popup is required.
 */
export const NativeSelect = React.forwardRef<HTMLSelectElement, React.ComponentProps<'select'>>(
  ({ className, ...props }, ref) => (
    <select
      ref={ref}
      data-slot='native-select'
      className={cn(
        'border-input bg-background focus-visible:border-ring focus-visible:ring-ring/30 h-9 rounded-md border px-3 text-sm shadow-xs outline-none focus-visible:ring-[2px] disabled:cursor-not-allowed disabled:opacity-50',
        className
      )}
      {...props}
    />
  )
);
NativeSelect.displayName = 'NativeSelect';
