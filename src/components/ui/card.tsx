import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';

// Global Card surface — a single component for every Card-shaped container in
// the app (Settings sections, charts, forms, listings, etc.). Visual
// difference between "section card" and "form card" lives in CardTitle's
// `size` prop, NOT in a separate Card component — keeping one Card keeps the
// surface consistent and avoids the "which Card do I use?" decision at every
// call site.
//
// `rounded-lg shadow-xs` aligns the global surface with Supabase's
// `packages/ui/src/components/shadcn/ui/card.tsx` (the same Tailwind
// classes, just on a single div instead of the shadcn compound). We keep
// `py-6 gap-6` (project-local layout contract — many call sites rely on the
// Card adding inner vertical breathing room between header / content /
// footer); the global `rounded` + `shadow` change is the cross-project
// visual baseline.
function Card({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot='card'
      className={cn(
        'bg-card text-card-foreground flex flex-col gap-6 rounded-lg border py-6 shadow-xs',
        className
      )}
      {...props}
    />
  );
}

function CardHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot='card-header'
      className={cn(
        '@container/card-header grid min-w-0 grid-cols-[minmax(0,1fr)] auto-rows-min grid-rows-[auto_auto] items-start gap-1.5 px-6 has-data-[slot=card-action]:grid-cols-[minmax(0,1fr)_auto] [.border-b]:pb-6',
        className
      )}
      {...props}
    />
  );
}

// CardTitle `size` prop — two sizes for the two real CardTitle shapes
// observed in the codebase. Title and description on the same Card must
// read as DIFFERENT visual weight: the title is the heading, the
// description is the muted context. An earlier `form` variant tried to
// shrink the title to 13px / font-normal to mimic a form label, but
// that made the title indistinguishable from the description next to
// it -- see the post-`0511399` review of /organizations/new. Removed.
//
//   - `section` (default): Settings / Account / Org-section headers --
//     the bold title that reads as the page's primary section heading
//     (e.g. "Profile information", "Sessions", "MFA"). Font size is
//     INHERITED from the parent so PageContainer's Heading stack
//     (text-2xl / text-xl depending on context) controls the size.
//     `font-semibold` here is the contract.
//
//   - `compact`: small cards inside lists or grids (chart cards,
//     project cards). `text-sm font-medium` keeps it readable but
//     visibly smaller than a section header.
//
//   - `resource`: cards named after a resource (dashboard / file /
//     model cards in listings). `text-base font-semibold` — bigger
//     than `compact` because the name is the card's identity, smaller
//     than a section header because it lives inside a grid.
//
// If a card needs a font weight or color that the variant doesn't
// provide, pass a `className` override (e.g. `text-destructive` for
// danger zones, `font-semibold` on a `compact` card) -- `cn()` puts the
// caller's className AFTER the variant classes, so it always wins.
const cardTitleVariants = cva('leading-none', {
  variants: {
    size: {
      section: 'font-semibold',
      compact: 'text-sm font-medium',
      resource: 'text-base font-semibold'
    }
  },
  defaultVariants: {
    size: 'section'
  }
});

type CardTitleProps = React.ComponentProps<'div'> & VariantProps<typeof cardTitleVariants>;

function CardTitle({ className, size, ...props }: CardTitleProps) {
  return (
    <div data-slot='card-title' className={cn(cardTitleVariants({ size }), className)} {...props} />
  );
}

function CardDescription({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot='card-description'
      className={cn('text-muted-foreground text-body', className)}
      {...props}
    />
  );
}

function CardAction({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot='card-action'
      className={cn('col-start-2 row-span-2 row-start-1 self-start justify-self-end', className)}
      {...props}
    />
  );
}

function CardContent({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot='card-content' className={cn('px-6', className)} {...props} />;
}

function CardFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot='card-footer'
      className={cn('flex items-center px-6 [.border-t]:pt-6', className)}
      {...props}
    />
  );
}

export { Card, CardHeader, CardFooter, CardTitle, CardAction, CardDescription, CardContent };
