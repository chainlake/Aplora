'use client';

import * as React from 'react';
import * as ResizablePrimitive from 'react-resizable-panels';
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';

type ResizeHandleProps = React.ComponentProps<typeof ResizablePrimitive.PanelResizeHandle>;

interface UnifiedResizeHandleProps extends ResizeHandleProps {
  withHandle?: boolean;
}

export function UnifiedResizeHandle({
  className,
  withHandle = true,
  ...props
}: UnifiedResizeHandleProps) {
  return (
    <ResizablePrimitive.PanelResizeHandle
      data-slot='resizable-handle'
      hitAreaMargins={{ coarse: 15, fine: 6 }}
      className={cn(
        'bg-border relative flex w-px cursor-ew-resize items-center justify-center',
        'focus-visible:ring-ring focus-visible:ring-[2px] focus-visible:ring-offset-1 focus-visible:outline-hidden',
        'data-[panel-group-direction=vertical]:h-px data-[panel-group-direction=vertical]:w-full data-[panel-group-direction=vertical]:cursor-ns-resize',
        className
      )}
      {...props}
    >
      {withHandle && (
        <span
          data-slot='resize-handle-icon'
          className='pointer-events-none absolute left-1/2 top-1/2 z-10 -translate-x-1/2 -translate-y-1/2 text-muted-foreground'
        >
          <Icons.gripHorizontal className='size-3' />
        </span>
      )}
    </ResizablePrimitive.PanelResizeHandle>
  );
}
