'use client';

import * as React from 'react';
import { Separator as SeparatorPrimitive } from '@base-ui/react/separator';

import { cn } from '@/lib/utils';

function Separator({ className, orientation = 'horizontal', ...props }: SeparatorPrimitive.Props) {
  return (
    <SeparatorPrimitive
      data-slot='separator'
      orientation={orientation}
      className={cn(
        'bg-border shrink-0',
        // Apply sizing from the orientation prop directly. The base-ui Separator
        // primitive does not emit a `data-orientation` attribute, so the previous
        // `data-[orientation=...]` variants never matched and vertical separators
        // rendered with zero width (invisible).
        orientation === 'vertical' ? 'w-px' : 'h-px w-full',
        className
      )}
      {...props}
    />
  );
}

export { Separator };
