'use client';

import * as React from 'react';

import { cn } from '@/lib/utils';

/**
 * Shared visual primitive for the Settings dialog list pages (Profile /
 * Workspace / Members & access / Projects).
 *
 * Mirrors the list-row pattern that was already proven out in
 * `src/features/settings/sections/ai/ai-connections-page.tsx`: a single rounded
 * `<ul>` divided by `divide-y`, each `<li>` is an `icon + 2-line text
 * + badges + actions` row. The dialog is ~690px wide once the 240px nav is
 * subtracted, so we deliberately do NOT use `<Table>` here — column layouts
 * get squeezed/overflow at that width and force `hidden md:table-cell` style
 * patches. Two-line rows always fit.
 */
export function SettingsListSection({
  label,
  action,
  emptyState,
  children,
  className
}: {
  /** Optional uppercase mini-label above the list (e.g. "Connected providers"). */
  label?: string;
  /** Optional right-aligned action in the header row (e.g. "+ Add", "+ Invite"). */
  action?: React.ReactNode;
  /** Empty-state message rendered as a dashed-border placeholder when there
   * are no children. Pass a string for the standard message, or a node for a
   * custom message. */
  emptyState?: React.ReactNode;
  /** `SettingsListRow` children. When empty AND `emptyState` is provided,
   * the empty state is shown instead. */
  children?: React.ReactNode;
  className?: string;
}): React.ReactElement {
  const hasChildren = React.Children.count(children) > 0;
  return (
    <section className={className}>
      {(label || action) && (
        <div className='mb-2 flex items-center justify-between gap-3'>
          {label ? (
            <p className='text-muted-foreground text-dense font-medium uppercase tracking-wider'>
              {label}
            </p>
          ) : (
            <span />
          )}
          {action}
        </div>
      )}
      {hasChildren ? (
        <ul className='divide-y divide-border rounded-lg border bg-card px-4'>{children}</ul>
      ) : (
        emptyState != null && (
          <p className='text-muted-foreground rounded-lg border border-dashed py-6 text-center text-body'>
            {emptyState}
          </p>
        )
      )}
    </section>
  );
}

/**
 * One row in a `SettingsListSection`. Visual shape matches the
 * Providers/Models rows: a 32px square icon block on the left, a flexible
 * text block with a single-line title and a single-line subtitle, then any
 * badges, then the actions slot.
 *
 * The actions slot is intentionally `ReactNode` rather than a typed
 * "popover vs button" API because some pages (e.g. Members) need a `<Select>`
 * embedded inline in the row — forcing it into a popover would change the
 * UX. Callers render whatever control they need.
 */
export function SettingsListRow({
  icon,
  title,
  subtitle,
  badges,
  actions,
  disabled,
  className
}: {
  /** Left-side icon block. Render a small `Icons.*` element directly, or an
   * `Image` / `Avatar` for org/user rows with logos. */
  icon?: React.ReactNode;
  /** Single-line main text. Pass a string for a plain title, or a node
   * (e.g. `<>email <span>...suffix</span></>`) to compose title + small
   * inline suffix like Providers' `nativeSlug` style. */
  title: React.ReactNode;
  /** Single-line secondary text. Omit to render a title-only row. */
  subtitle?: React.ReactNode;
  /** Right-side badges (e.g. Verified / Default / Active). Rendered as-is,
   * typically one or two `<Badge>` elements. */
  badges?: React.ReactNode;
  /** Right-side actions. Rendered as-is — icon buttons, plain buttons,
   * `<Select>`, or a `<Popover>` trigger are all fine. */
  actions?: React.ReactNode;
  /** When true, dims the row to 60% opacity and sets `data-disabled`. Used
   * for disabled Projects and similar. */
  disabled?: boolean;
  className?: string;
}): React.ReactElement {
  return (
    <li
      data-disabled={disabled || undefined}
      className={cn('flex flex-wrap items-center gap-3 py-3', disabled && 'opacity-60', className)}
    >
      {icon ? (
        <span className='bg-popover text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-md'>
          {icon}
        </span>
      ) : (
        <span className='size-8 shrink-0' aria-hidden='true' />
      )}
      <div className='min-w-0 flex-1'>
        <p className='text-body leading-tight font-normal truncate'>{title}</p>
        {subtitle != null ? (
          <p className='text-muted-foreground mt-1 truncate text-body leading-tight'>{subtitle}</p>
        ) : null}
      </div>
      {badges}
      {actions}
    </li>
  );
}

/**
 * One row in a Settings edit form: a left-aligned field label paired with a
 * right-aligned control (Input, Select, or compound block like
 * `AvatarUploader`). Rows are separated by a soft `border-b` instead of a
 * rounded outer container, mirroring the "label-left, control-right" layout
 * used by claude.ai's Profile settings. The last row opts out of the divider
 * via `last:border-b-0`, so callers can simply stack these directly.
 *
 * The right column is a fixed `w-56` (224px) and right-aligned — Inputs
 * default to `w-full` so they fill that width on their own, while compound
 * children like `AvatarUploader` render at their natural size and hug the
 * right edge. The default `items-center` keeps single-line Inputs
 * vertically aligned with their label; pass `className='items-start'` on
 * rows whose right side is taller than the label (e.g. the Avatar/Logo row)
 * to top-align instead.
 */
export function SettingsFormRow({
  label,
  htmlFor,
  children,
  className
}: {
  /** Field label, rendered on the left (e.g. "Full name", "Avatar"). */
  label: React.ReactNode;
  /** Optional id of the control this label describes, for a11y. */
  htmlFor?: string;
  /** The input/control/avatar rendered on the right. */
  children: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return (
    <div
      className={cn(
        'flex items-center justify-between gap-6 border-b border-border/30 py-4 last:border-b-0',
        className
      )}
    >
      <label htmlFor={htmlFor} className='shrink-0 text-body font-normal'>
        {label}
      </label>
      <div className='flex w-56 justify-end'>{children}</div>
    </div>
  );
}
