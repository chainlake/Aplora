# Chainlake App — Interaction Patterns

> Canonical usage for every shared overlay/navigation/input pattern. Each
> entry: when to use / when not / visual + interaction behavior / keyboard /
> responsive. Implementations live in `src/components/ui/*` and the named
> feature components; do not rebuild these per page.

## Overlays (all share: `rounded-lg` container, `shadow-md`, `shadow-lg` for dialog/sheet/subcontent, hairline `bg-border/60` separators, instant hover, tight `ring-2` focus, Escape closes, focus trapped in modal ones)

| Pattern | Use | Do not use | Notes |
|---|---|---|---|
| Dropdown menu | Row actions, account menu, table row menus | Forms, navigation, anything needing search (use command menu) | `ui/dropdown-menu`; rows `text-xs`, icons `size-3.5`, no `mr-*` |
| Nested submenu | Account popup: Workspace / Theme / Language / Notifications | More than 2 levels | `DropdownMenuSub*`; trigger shows current value; rows `text-body` in account popup (density exception); flyout `w-56` (`w-80` only for notification content preview); placement right, offset 8, `shadow-lg` |
| Popover | Non-modal contextual panels (filters, pickers) | Modal confirmation (use dialog) | `ui/popover`; light dismiss, no focus trap |
| Dialog | Forms, multi-step flows, confirmations | Full-page editing (use a page) | `ui/dialog`; destructive deletes only via `ConfirmDeleteDialog` |
| Drawer (vaul) | Mobile sheets (phone More sheet, bottom sheets) | Desktop editing | `ui/drawer` |
| Tooltip | Icon buttons, rail, truncated text | Sole carrier of critical info (touch users) | Base UI tooltip; instant, no delay on rail |
| Command menu | Global search / navigation (`Ctrl+K`, kbar) | Inside forms | `kbar`; lazily mounted as sibling so it never remounts the tree |

## Navigation

- **PrimaryRail (Tier1)**: brand + search + collapse top row (toggle fixed
  top-right in both states), grouped destinations (AI agent standalone;
  engineering / consumption groups), Ask AI row, bottom account button.
  Collapsed = icon rail with tooltips; never hover-expands.
- **AppSidebar (Tier2)**: per-section tree; tablet = overlay drawer, phone =
  hidden (bottom nav replaces rail + Tier2).
- **Breadcrumb / PageContainer**: `PageContainer` owns title/description/
  header action; never hand-assemble headings. Account/settings use the 240px
  inner sidebar (`AccountSettingsLayout`).
- **Tabs**: Base UI tabs; secondary panels use `secondary-panel-tabs`.

## Inputs & data

- **Search**: toolbar search inputs `h-7` matching adjacent buttons; global
  search always via kbar.
- **Form**: `useAppForm + useFormFields` (TanStack Form + Zod); inputs `h-9`,
  `SelectTrigger h-8` (`xs` = `h-7`); field error inline under the field;
  submit/result feedback via `sonner` toast — never both for one event.
- **Data table**: TanStack Table + pagination; header `text-sm mono
  uppercase`, body `text-xs` (settings content tables `text-body`); row hover
  instant via `--row-hover`; every table ships skeleton / empty-with-action /
  error-with-retry.
- **Filter menu**: popover panel with search field + checkable rows; counts in
  meta text.
- **Status badge**: `badge.tsx`, `text-dense`; third-party marks via
  `vendor-badge` only.

## Account / workspace / preference selectors

- **Workspace selector**: lives inside the account popup as a submenu
  (trigger = current workspace avatar + name); flyout holds scrollable list
  (current checked) + All workspaces + New workspace. Switching preserves the
  current section.
- **Account menu**: upward popup — profile header (avatar, name, email with
  copy), then Workspace / Notifications / Settings / Billing / Theme /
  Language submenus and rows, Switch account, Sign out. Never grows with list
  content; lists live one level down.
- **Notification menu**: submenu with up to 5 recent items (unread dot,
  mark-read) + View all → `/notifications`; full management on the page.
- **Theme selector**: submenu with System / Dark / Light radio rows; trigger
  shows current choice with its icon.
- **Language selector**: submenu with radio rows (`SUPPORTED_LANGUAGES`).

## Cards, states, AI

- **Card**: floating white card — `bg-card`, **no border**, `rounded-lg`,
  `shadow-md` (opencode parity, D16; 8px gutters/grid). Header / body /
  action zones. The old bordered `bg-card + border-border` shell card is
  retired — do not reintroduce borders on floating surfaces.
- **Empty state**: icon/illustration + one line + guiding-action button; never
  a blank page.
- **Loading**: skeletons for regions, `isLoading` zero-shift spinners for
  buttons, typing indicator for AI streams.
- **Error**: what happened + remedy + retry; technical detail folded.
- **Agent composer**: `@` mentions + context menu + in-input model selector,
  pinned bottom; panel mirrors full-page composer. Borderless floating card
  (`shadow-md`); header + composer fades over scrolled content. Tool calls /
  traces render collapsed by default (title + status icon + duration),
  expand to mono code with copy. SQL blocks carry dialect label + copy +
  run affordances. Chat tables use the chat dialect (muted frame + white
  raised body, 13px tabular), NOT the management data-table look.
