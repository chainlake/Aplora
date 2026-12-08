import * as React from 'react';
import { Button as ButtonPrimitive } from '@base-ui/react/button';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';
import { Spinner } from '@/components/ui/spinner';

/** UI-008: single compact size shared by `default` and the deprecated `sm` alias. */
const COMPACT_SIZE = 'h-7 px-2.5 py-1';

const buttonVariants = cva(
  "inline-flex cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-md text-xs font-medium transition-colors disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-3.5 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:border-ring focus-visible:ring-[2px] focus-visible:ring-ring/30 aria-invalid:border-destructive aria-invalid:ring-[2px] aria-invalid:ring-destructive/30",
  {
    variants: {
      variant: {
        // High-contrast monochrome primary (Claude-style): white text on
        // near-black in light theme, flipped in dark theme (near-black
        // text on white). Deliberately NOT derived from --primary so
        // primary CTAs read as neutral chrome rather than brand. This is
        // the global primary — every bare <Button/> (save/create/run/
        // invite/upgrade/new-project…) gets it; destructive (Delete) and
        // the secondary chrome (outline/ghost/secondary) are untouched.
        default:
          'bg-zinc-950 text-white border border-zinc-950 shadow-xs hover:bg-zinc-800 dark:bg-white dark:text-zinc-950 dark:border-white dark:hover:bg-zinc-200',
        destructive:
          'bg-destructive-solid text-white border border-destructive-solid/75 shadow-xs hover:bg-destructive-solid/90 hover:border-destructive-solid focus-visible:ring-[2px] focus-visible:ring-destructive/30',
        outline:
          'border bg-background shadow-xs hover:bg-accent hover:text-accent-foreground dark:bg-input/30 dark:border-input dark:hover:bg-input/50',
        secondary: 'bg-secondary text-secondary-foreground shadow-xs hover:bg-secondary/80',
        ghost: 'hover:bg-accent hover:text-accent-foreground',
        link: 'text-primary-strong underline-offset-4 hover:underline'
      },
      size: {
        // h-7 (28px) / px-2.5 (10px) / py-1 (4px) -- refined from h-8
        // (32px) on 2026-08-25: Mike measured the default button
        // against the Card footer height (min-h-12 = 48px) on
        // /organizations/new and asked for a flatter overall button
        // silhouette; 28px reads as in-proportion to a 48px footer
        // without dwarfing the form text.
        default: COMPACT_SIZE,
        // UI-008: deprecated alias -- `sm` renders exactly `default`.
        // Kept (not deleted) because dozens of call sites pass
        // size='sm'; deleting the variant would force a large,
        // error-prone mechanical rename for zero visual change.
        sm: COMPACT_SIZE,
        lg: 'h-10 rounded-md px-6 has-[>svg]:px-4',
        icon: 'size-9'
      }
    },
    defaultVariants: {
      variant: 'default',
      size: 'default'
    }
  }
);

function Button({
  className,
  variant,
  size,
  isLoading,
  children,
  disabled,
  ...props
}: ButtonPrimitive.Props &
  VariantProps<typeof buttonVariants> & {
    isLoading?: boolean;
  }) {
  // Normal button — no loading support, default shadcn behavior
  if (isLoading === undefined) {
    return (
      <ButtonPrimitive
        data-slot='button'
        className={cn(buttonVariants({ variant, size, className }))}
        disabled={disabled}
        {...props}
      >
        {children}
      </ButtonPrimitive>
    );
  }

  // Loading-aware button — grid overlap for zero layout shift.
  // Children are always wrapped in a span so has-[>svg] padding
  // stays consistent between loading and non-loading states.
  return (
    <ButtonPrimitive
      data-slot='button'
      className={cn(
        buttonVariants({ variant, size }),
        'grid place-items-center [&>*]:col-start-1 [&>*]:row-start-1',
        className
      )}
      disabled={disabled || isLoading}
      aria-busy={isLoading || undefined}
      {...props}
    >
      <span className={cn('inline-flex items-center gap-2', isLoading && 'invisible')}>
        {children}
      </span>
      <span className={cn('flex items-center justify-center', !isLoading && 'invisible')}>
        <Spinner />
      </span>
    </ButtonPrimitive>
  );
}

export { Button, buttonVariants };
