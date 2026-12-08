'use client';

import * as React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { Icons, type Icon } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Dialog } from '@base-ui/react/dialog';
import {
  Dialog as SharedDialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { cn, panelCloseButtonClasses } from '@/lib/utils';
import { useRouter } from '@/spa/router';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { useDataSourcesDialogStore } from './data-sources-dialog-store';

import {
  getConnectorTypes,
  getPopularConnectorTypes,
  testConnection,
  saveConnection,
  updateConnection,
  listConnections,
  updateSharedWith,
  deleteConnection
} from './connections';
import type {
  ConnectorParameter,
  ConnectorType,
  DataConnection,
  PopularConnectorType
} from './types';
import { dataExplorerKeys } from '@/features/sql-editor/api/queries';
import { useIsActiveOrgAdmin } from '@/lib/auth/use-active-org-role';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { userFacingError } from '@/lib/user-error';

// ============================================================
// Layout & motion constants
// ============================================================

/**
 * Single dialog width shared by all three views (browse / search /
 * configure). The v2 design used a stepped width (600 → 460 → 400) that
 * caused visible jumps on every view switch; v3 unifies to a single token
 * for visual consistency, matching the OpenCode Providers / Connect
 * provider reference. Keep the value near 600px so short connection
 * fields still feel like a comfortable single-column form.
 */
const DIALOG_WIDTH_PX = 600;
const POPULAR_VISIBLE_COUNT = 8;

type TFn = (key: string, options?: Record<string, unknown>) => string;

/**
 * Per-row popovers (e.g. `ConnectionActionsMenu`) need to know the
 * `Dialog.Popup` element so their Base UI Positioner can use it as an
 * explicit `collisionBoundary` — the popover content is portalled to
 * `document.body`, so the dialog is not a clipping ancestor in the
 * `clipping-ancestors` sense, and the popup would otherwise happily
 * overflow the dialog's right edge (see the popover overflow bug).
 *
 * Kept local to this file because no other dialog currently needs it;
 * if a second dialog grows the same pattern, promote this to
 * `src/components/ui/dialog.tsx`.
 */
const DialogPopupBoundaryContext = React.createContext<React.RefObject<HTMLElement | null> | null>(
  null
);

/**
 * `data-closed:transition-none` is the flicker fix that survives the v3
 * width simplification. When the popup enters its exit animation we strip
 * every transition so no in-flight animation (scale, opacity, color, etc.)
 * can race the fade-out (see the reset() doc comment below). The explicit
 * `transition-[width] duration-200` was dropped because the dialog width
 * no longer changes between views, so the close-time race it caused is
 * structurally gone — the `data-closed` rule is now defensive only.
 */
const PANEL_TRANSITION_CLASSES = 'data-closed:transition-none';

// ============================================================
// Connector description & icon lookup
// ============================================================

/**
 * One-line description for each known connector type. The backend
 * `ConnectorType` payload does not include a description field, so the
 * frontend maintains this static lookup. When a new connector ships, add
 * its one-liner here; otherwise it falls back to `DEFAULT_CONNECTOR_DESCRIPTION`.
 */
const CONNECTOR_DESCRIPTION_KEYS: Record<string, string> = {
  clickhouse: 'dataSources.connectorDesc.clickhouse',
  pinot: 'dataSources.connectorDesc.pinot',
  bigquery: 'dataSources.connectorDesc.bigquery',
  duckdb: 'dataSources.connectorDesc.duckdb',
  postgres: 'dataSources.connectorDesc.postgres',
  mysql: 'dataSources.connectorDesc.mysql',
  mssql: 'dataSources.connectorDesc.mssql',
  snowflake: 'dataSources.connectorDesc.snowflake',
  redshift: 'dataSources.connectorDesc.redshift',
  databricks: 'dataSources.connectorDesc.databricks',
  oracle: 'dataSources.connectorDesc.oracle',
  sqlite: 'dataSources.connectorDesc.sqlite',
  trino: 'dataSources.connectorDesc.trino',
  presto: 'dataSources.connectorDesc.presto',
  spark: 'dataSources.connectorDesc.spark',
  mongodb: 'dataSources.connectorDesc.mongodb',
  cassandra: 'dataSources.connectorDesc.cassandra',
  redis: 'dataSources.connectorDesc.redis',
  elasticsearch: 'dataSources.connectorDesc.elasticsearch'
};
const DEFAULT_CONNECTOR_DESCRIPTION_KEY = 'dataSources.connectorDescDefault';

/**
 * Optional per-connector icon override. Default is the neutral `database`
 * icon (matches the rest of the app — we deliberately avoid vendor-colored
 * logos). Add a connector here only when a clearly better neutral symbol
 * exists (e.g. analytics vs. key-value).
 */
const CONNECTOR_ICONS: Record<string, Icon> = {
  clickhouse: Icons.chartBar,
  pinot: Icons.chartBar,
  bigquery: Icons.chartBar,
  duckdb: Icons.database,
  postgres: Icons.database,
  mysql: Icons.database,
  mssql: Icons.database,
  snowflake: Icons.database,
  redshift: Icons.database,
  databricks: Icons.stack2,
  oracle: Icons.database,
  sqlite: Icons.database,
  trino: Icons.terminal,
  presto: Icons.terminal,
  spark: Icons.activity,
  mongodb: Icons.product,
  cassandra: Icons.stack2,
  redis: Icons.database,
  elasticsearch: Icons.search
};

function getConnectorDescription(type: ConnectorType, t: TFn): string {
  const key = CONNECTOR_DESCRIPTION_KEYS[type.name.toLowerCase()];
  return t(key ?? DEFAULT_CONNECTOR_DESCRIPTION_KEY);
}

function getConnectorIcon(type: ConnectorType): Icon {
  // Defensive: if a CONNECTOR_ICONS entry ever resolves to `undefined` (e.g.
  // a typo in the keys above), fall back to a known-good icon. Rendering
  // an undefined component as a JSX element throws React #130, which kills
  // the whole dialog.
  return CONNECTOR_ICONS[type.name.toLowerCase()] ?? Icons.database;
}

/**
 * Like `getConnectorIcon` but keyed on a bare `db_type` string — used by the
 * edit view, whose `DataConnection` carries only `db_type` (not a full
 * `ConnectorType`). Defensive fallback to `Icons.database` for the same
 * React #130 reason as `getConnectorIcon`.
 */
function getConnectorIconByName(dbType: string): Icon {
  return CONNECTOR_ICONS[dbType.toLowerCase()] ?? Icons.database;
}

// ============================================================
// Reusable per-field renderer
// ============================================================

/**
 * Renders a single connection-form field. v3 dropped the v2 two-column
 * "short-vs-long" width heuristic — every field is now single-column, so
 * a long Hostname or cloud-VPC endpoint never gets squeezed. The label
 * uses the muted-foreground token + xs font-size + normal weight (not the
 * default `text-sm font-medium`) to match the OpenCode Connect-provider
 * reference; the input itself carries the visual weight. The required
 * star stays in muted-foreground so it does not out-shout the input.
 *
 * The placeholder is the backend's `default` value (already a per-type
 * sensible example, e.g. `127.0.0.1`, `8123`).
 */
function ConfigurableFormField({
  param,
  value,
  onChange,
  error,
  hideLabel
}: {
  param: ConnectorParameter;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  /**
   * When true, render only the control (no label/error wrapper). Used by the
   * edit form, which places each field inside a `SettingsFormRow` (label-left,
   * control-right) instead of the create form's label-on-top stack.
   */
  hideLabel?: boolean;
}) {
  const { t } = useTranslation();
  const isPassword = param.tags?.includes('privacy');
  const hasValidValues = param.valid_values && param.valid_values.length > 0;

  const control = hasValidValues ? (
    <Select value={value} onValueChange={(next) => onChange(next ?? '')}>
      <SelectTrigger id={param.name} className='w-full'>
        <SelectValue
          placeholder={t('dataSources.selectField', { label: param.label.toLowerCase() })}
        />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          <SelectLabel>{param.label}</SelectLabel>
          {param.valid_values!.map((v) => (
            <SelectItem key={v} value={v}>
              {v}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  ) : (
    <Input
      id={param.name}
      className='w-full'
      type={isPassword ? 'password' : param.type === 'int' ? 'number' : 'text'}
      value={value}
      placeholder={String(param.default ?? '')}
      onChange={(e) => onChange(e.target.value)}
    />
  );

  if (hideLabel) {
    return (
      <div className='flex w-full flex-col gap-1'>
        {control}
        {error && <p className='text-destructive text-xs'>{error}</p>}
      </div>
    );
  }

  return (
    <div className='space-y-1.5'>
      <Label htmlFor={param.name} className='text-muted-foreground text-xs font-normal'>
        {param.label}
        {param.required && <span className='text-muted-foreground ml-0.5'>*</span>}
      </Label>
      {control}
      {error && <p className='text-destructive text-xs'>{error}</p>}
    </div>
  );
}

// ============================================================
// Connect-form layout (single column, vertical scroll)
// ============================================================

/**
 * Renders the connection form as a single-column vertical stack — one field
 * per row, in the order the backend returns them, prefixed with the optional
 * Display-name field. The dialog body (`overflow-y-auto` on the parent in
 * `DataSourcesDialog`) handles vertical scroll when the form is taller than
 * the viewport; the header is `sticky` and stays put.
 *
 * Shared by the create step (`mode: 'create'`) and the edit dialog
 * (`mode: 'edit'`) so the two flows render the *same* field set with the same
 * layout — the user can predict what "Edit" looks like because it is literally
 * the create form, prefilled. In edit mode an extra read-only "Database type"
 * row sits on top of the field set: a live connection's SQL dialect may
 * already back queries/charts/metrics, so switching e.g. ClickHouse →
 * PostgreSQL would be a semantic break, not a config tweak. The gateway
 * enforces the same rule (see `updateConnection`'s `db_type` allowlist).
 *
 * v2 used a 2-column sub-grid driven by a name-token heuristic (port /
 * username paired, password / database full-width). v3 dropped the heuristic
 * entirely: real Hostnames and cloud-VPC endpoints vary wildly in length,
 * and squeezing them into a 220px column produced visibly truncated inputs.
 */
function ConnectionFormFields({
  mode,
  parameters,
  formValues,
  errors,
  onFieldChange,
  connectionName,
  setConnectionName,
  dbTypeLabel
}: {
  mode: 'create' | 'edit';
  parameters: ConnectorParameter[];
  formValues: Record<string, string>;
  errors: Record<string, string>;
  onFieldChange: (name: string, value: string) => void;
  /** Create mode only: the Display-name input is wired here directly so the
   * parent can hoist the value (it does not live in `formValues`). Edit mode
   * reads the same value from `formValues['conn_name']`. */
  connectionName?: string;
  setConnectionName?: (value: string) => void;
  /** Edit mode only: the read-only Database-type label rendered above the
   * parameter set. */
  dbTypeLabel?: string;
}) {
  const { t } = useTranslation();
  const displayNameField: ConnectorParameter = React.useMemo(
    () => ({
      name: 'conn_name',
      type: 'string',
      label: t('dataSources.displayNameLabel'),
      required: false
    }),
    [t]
  );

  const allFields = React.useMemo<ConnectorParameter[]>(
    () => [displayNameField, ...parameters],
    [displayNameField, parameters]
  );

  return (
    <div className='flex flex-col gap-4'>
      {mode === 'edit' && dbTypeLabel && (
        <div className='space-y-1.5'>
          <Label className='text-muted-foreground text-xs font-normal'>
            {t('dataSources.dbTypeLabel')}
          </Label>
          <p className='border-input bg-muted/40 text-muted-foreground flex h-9 w-full items-center rounded-md border px-3 text-sm'>
            {dbTypeLabel}
          </p>
          <p className='text-muted-foreground text-xs'>{t('dataSources.dbTypeChangeHint')}</p>
        </div>
      )}
      {allFields.map((field) => {
        // Edit mode reads Display name from formValues (the parent treats it
        // like any other field). Create mode keeps it in a separate piece of
        // parent state to avoid a backwards-compat rename of `formValues`.
        const value =
          mode === 'edit' || !setConnectionName
            ? (formValues[field.name] ?? '')
            : field.name === displayNameField.name
              ? (connectionName ?? '')
              : (formValues[field.name] ?? '');
        const onChange = (v: string) => {
          if (mode === 'create' && field.name === displayNameField.name && setConnectionName) {
            setConnectionName(v);
            return;
          }
          onFieldChange(field.name, v);
        };
        return (
          <ConfigurableFormField
            key={field.name}
            param={field}
            value={value}
            onChange={onChange}
            error={errors[field.name]}
          />
        );
      })}
    </div>
  );
}

// ============================================================
// View state
// ============================================================

/**
 * Four view states, all sharing the same Dialog instance:
 *  - 'browse'     — landing view: Connected + Popular + Show more link
 *  - 'search'     — full-text search over every connector type
 *  - 'configure'  — connection form (create); `from` records which view
 *                   spawned the configure step so the Back button can return.
 *  - 'edit'       — connection form (edit); renders the same shell/form as
 *                   'configure' but prefilled and submitted via PATCH. Lives
 *                   in the same `Dialog.Root` as the other views so it shares
 *                   the 600px shell and focus-trap (see the refactor notes).
 */
type ViewState =
  | 'browse'
  | 'search'
  | { configure: ConnectorType; from: 'browse' | 'search' }
  | { edit: DataConnection };

/**
 * Narrow to the create step. Explicit `'configure' in view` guard (not just
 * `typeof view === 'object'`) so the new `{ edit: DataConnection }` object
 * branch is *not* mis-classified as a configure view.
 */
function isConfigureView(
  view: ViewState
): view is { configure: ConnectorType; from: 'browse' | 'search' } {
  return typeof view === 'object' && 'configure' in view;
}

/** Narrow to the edit step. Mirrors `isConfigureView`. */
function isEditView(view: ViewState): view is { edit: DataConnection } {
  return typeof view === 'object' && 'edit' in view;
}

// ============================================================
// Main dialog component
// ============================================================

export type DataSourcesDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The project the dialog was opened from. New connections bind to it unless
   * the user opts into an org-wide shared connection. */
  workspaceId?: string;
  /**
   * Connection id to visually highlight when the dialog opens. Used by
   * the explorer's structured error banner ("Connected to ...") to
   * push the user straight at the relevant data source's settings.
   * The match scrolls the row into view and applies a transient
   * ring; the highlight clears as soon as the dialog closes (the
   * store resets the id on close).
   */
  highlightedConnectionId?: string | null;
};

export function DataSourcesDialog({
  open,
  onOpenChange,
  workspaceId,
  highlightedConnectionId = null
}: DataSourcesDialogProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  // `canDirectOrgLevel` is true only when the actor is an Org Admin. This
  // is the Batch 2 / Part 1 (post follow-up) rule: a Project Admin can
  // *request* a scope bump via the promotion-request flow but cannot
  // *create* an org-level data source directly — same gate as
  // `userCanCreateOrgLevelResource` on the backend and `canPromote`
  // for `targetScope === 'org'`. See the Batch 2 follow-up notes in
  // chainlake-gateway/src/permissions/org-admin-gate.ts.
  const organizationAdmin = useIsActiveOrgAdmin();
  const canDirectOrgLevel = organizationAdmin;
  const [view, setView] = React.useState<ViewState>('browse');
  const [configuredType, setConfiguredType] = React.useState<ConnectorType | null>(null);
  const [formValues, setFormValues] = React.useState<Record<string, string>>({});
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [connectionName, setConnectionName] = React.useState('');
  const [orgShared, setOrgShared] = React.useState(false);
  const [testing, setTesting] = React.useState(false);
  const [testResult, setTestResult] = React.useState<{ ok: boolean; error?: string } | null>(null);
  const [saving, setSaving] = React.useState(false);
  // The connection whose "Shared with users" dialog is open. Always
  // available (sharing is not gated on admin role at the UI level; the
  // gateway enforces per-field write permissions). The share dialog is
  // nested inside this Dialog.Root (rendered as a descendant) so Base UI's
  // nested-dialog coordination owns its open/close animation — see the
  // refactor notes for why it moved off the sibling position.
  const [sharing, setSharing] = React.useState<DataConnection | null>(null);

  // Search-view state. Lives across `browse → search → configure → search`
  // round-trips so the user does not lose their query when they preview a
  // connector and Back out. It is reset only when the dialog fully closes.
  const [searchQuery, setSearchQuery] = React.useState('');

  // Ref to the Dialog.Popup element. Forwarded to per-row popovers via
  // `DialogPopupBoundaryContext` so they can bound their `Positioner` to
  // the dialog's rect (otherwise the popover escapes the dialog's right
  // edge — see the comment on `DialogPopupBoundaryContext` above).
  const dialogPopupRef = React.useRef<HTMLDivElement>(null);

  // Guard for the gallery direct entry (see the effect in Derived data):
  // the store value persists for the whole open session, so the ref marks
  // the jump as consumed until `reset()` runs on full close.
  // Declared up here (before `reset`) to avoid a TDZ on close.
  const initialTypeConsumedRef = React.useRef<string | null>(null);

  const connectorTypesQuery = useQuery({
    queryKey: ['connector-types'],
    queryFn: () => getConnectorTypes().catch(() => [] as ConnectorType[]),
    staleTime: 5 * 60_000
  });
  // Popular list ranking (platform usage + global popularity). Fails soft to
  // null so the browse view falls back to the alphabetical slice below —
  // never a regression to an empty list.
  const popularTypesQuery = useQuery({
    queryKey: ['connector-popular-types'],
    queryFn: () => getPopularConnectorTypes().catch(() => null),
    staleTime: 5 * 60_000
  });
  const connectionsQuery = useQuery({
    queryKey: ['data-connections', workspaceId],
    queryFn: () => listConnections().catch(() => [] as DataConnection[]),
    enabled: open
  });

  /**
   * Resets the dialog to its initial browse state.
   *
   * **Do not call this from `onOpenChange(false)`.** The v1 implementation did
   * exactly that, and it caused a visible flicker when the user closed the
   * dialog from the connect step:
   *
   *   1. `onOpenChange(false)` fires synchronously.
   *   2. `reset()` synchronously calls `setView('browse')` →
   *      `Dialog.Popup` className flips from `w-[420px]` to `w-[600px]`.
   *   3. The 200ms `transition-[width]` starts at the same instant as the
   *      150ms `data-closed: fade-out-0 zoom-out-95` exit animation.
   *   4. The two animations run in opposite directions (popup shrinks +
   *      fades while content is being pulled wider), producing a visible
   *      horizontal jump on the way out.
   *
   * Instead we defer `reset()` to `onOpenChangeComplete(false)`, which base-ui
   * guarantees fires *after* every open/close animation has finished, by
   * which point the popup has been unmounted and our setState no longer
   * affects any visible DOM. The `data-closed:transition-none` belt on
   * `PANEL_TRANSITION_CLASSES` is the suspenders: even if some other code
   * path synchronously flipped `view` while the popup was closing, the
   * `data-closed` attribute strips every transition including `[width]`.
   */
  const reset = React.useCallback(() => {
    setView('browse');
    setConfiguredType(null);
    setFormValues({});
    setErrors({});
    setConnectionName('');
    setOrgShared(false);
    setTestResult(null);
    setSearchQuery('');
    setSharing(null);
    initialTypeConsumedRef.current = null;
  }, []);

  function handleOpenChange(next: boolean) {
    // Intentionally do NOT call `reset()` here. See the reset() doc above.
    onOpenChange(next);
  }

  /** Refetches the connected list (and anything that depends on it). Shared
   * by the per-row actions and the edit dialog so there is a single refresh
   * path (no second, divergent invalidation). */
  const refreshConnections = React.useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: ['data-connections'] });
    await queryClient.invalidateQueries({ queryKey: dataExplorerKeys.all });
  }, [queryClient]);

  function handleSelectType(connectorType: ConnectorType, from: 'browse' | 'search') {
    // Only Org Admins can create connections. The Browse/Search entry points
    // are already hidden for non-admins, but guard here too so no code path
    // (e.g. a future deep link) can drop a non-admin into the form.
    if (!canDirectOrgLevel) return;
    setConfiguredType(connectorType);
    const initial: Record<string, string> = {};
    for (const p of connectorType.parameters) {
      initial[p.name] = String(p.default ?? '');
    }
    setFormValues(initial);
    setConnectionName('');
    setOrgShared(false);
    setTestResult(null);
    setView({ configure: connectorType, from });
  }

  /**
   * Opens the edit step for an existing connection. Mirrors `handleSelectType`
   * but prefills the form from the connection's stored config and switches
   * the view to `{ edit }` instead of `{ configure }`. The connector type is
   * resolved from `connection.db_type` so `validate()` / `handleTest()` can
   * reuse the same `configuredType` machinery as the create flow; when the
   * type definition is unavailable (stale connector-types cache) we synthesize
   * params from the stored config keys so the form still renders.
   */
  function handleSelectEdit(connection: DataConnection) {
    const matched = connectorTypes.find(
      (t) => t.name.toLowerCase() === connection.db_type.toLowerCase()
    );
    const resolvedType: ConnectorType = matched ?? {
      name: connection.db_type,
      label: connection.db_type,
      parameters: Object.keys(connection.config as Record<string, unknown>).map((k) => ({
        name: k,
        type: 'string' as const,
        label: k,
        required: false
      }))
    };
    setConfiguredType(resolvedType);
    const initial: Record<string, string> = { conn_name: connection.name };
    for (const p of resolvedType.parameters) {
      const raw = (connection.config as Record<string, unknown>)[p.name];
      initial[p.name] = raw == null ? '' : String(raw);
    }
    setFormValues(initial);
    setErrors({});
    setConnectionName('');
    setOrgShared(false);
    setTestResult(null);
    setView({ edit: connection });
  }

  /** Back from the edit step returns to the browse landing view (edit is
   * always launched from a connected row in browse). */
  function handleBackFromEdit() {
    setView('browse');
  }

  function handleBackFromConfigure() {
    setView((prev) => (isConfigureView(prev) ? prev.from : prev));
  }

  function handleBackFromSearch() {
    setView('browse');
  }

  function handleShowMore() {
    setView('search');
  }

  function handleFieldChange(name: string, value: string) {
    setFormValues((prev) => ({ ...prev, [name]: value }));
    setErrors((prev) => {
      const next = { ...prev };
      delete next[name];
      return next;
    });
    setTestResult(null);
  }

  function validate(): boolean {
    if (!configuredType) return false;
    const newErrors: Record<string, string> = {};
    for (const p of configuredType.parameters) {
      if (p.required && !formValues[p.name]?.trim()) {
        newErrors[p.name] = t('dataSources.fieldRequired', { label: p.label });
      }
    }
    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  }

  async function handleTest() {
    if (!validate() || !configuredType) return;
    setTesting(true);
    try {
      const result = await testConnection(configuredType.name, formValues);
      setTestResult(result);
    } catch (err) {
      setTestResult({
        ok: false,
        error: userFacingError(err, t('dataSources.testFailed'))
      });
    } finally {
      setTesting(false);
    }
  }

  async function handleSave() {
    if (!validate() || !configuredType) return;

    if (isConfigureView(view)) {
      const name =
        connectionName.trim() || `${configuredType.label} @ ${formValues.host || 'localhost'}`;

      // Only Org Admins can reach the configure step (the Popular / Search
      // entry points are gated on `canDirectOrgLevel`), so `orgShared`
      // directly selects project vs org scope at create time — there is no
      // longer a "request promotion" self-service path (that flow was removed
      // from the gateway alongside this console change).
      setSaving(true);
      try {
        await saveConnection({
          name,
          db_type: configuredType.name,
          config: formValues
        });
        toast.success(t('dataSources.connected', { name }));
        await refreshConnections();
        // Returning to the browse list (just refetched above) — the
        // "save success auto-close" path, mirroring the edit branch below.
        // All views share the unified 600px dialog shell, so switching in
        // place causes no width flicker.
        setView('browse');
      } catch (err) {
        setErrors((prev) => ({
          ...prev,
          save: userFacingError(err, t('dataSources.saveFailed'))
        }));
      } finally {
        setSaving(false);
      }
      return;
    }

    if (isEditView(view)) {
      const connection = view.edit;
      const trimmedName = formValues.conn_name?.trim() || connection.name;
      setSaving(true);
      try {
        await updateConnection(connection.id, {
          name: trimmedName,
          // Strip the synthetic `conn_name` key before sending — the gateway
          // expects only the real per-type config fields, not the display name.
          config: Object.fromEntries(Object.entries(formValues).filter(([k]) => k !== 'conn_name'))
        });
        toast.success(t('dataSources.updated', { name: trimmedName }));
        await refreshConnections();
        // Editing lives inside the same Dialog.Root as browse; return to the
        // browse list (which just refetched above) instead of unmounting the
        // whole dialog. This is the "save success auto-close" path and stays
        // in-place (no flicker) because the 600px shell is shared.
        setView('browse');
      } catch (err) {
        setErrors((prev) => ({
          ...prev,
          save: userFacingError(err, t('dataSources.updateFailed'))
        }));
      } finally {
        setSaving(false);
      }
      return;
    }
  }

  // ============================================================
  // Derived data
  // ============================================================

  const connectorTypes = connectorTypesQuery.data ?? [];
  const connections = connectionsQuery.data ?? [];
  const availableTypes = connectorTypes
    .filter((t) => !t.import_error)
    .toSorted((a, b) => a.label.localeCompare(b.label));

  /**
   * Gallery direct entry: when opened with `initialTypeName` (data-source
   * gallery card click), jump straight to that type's create form instead
   * of the browse list. Consumed once per dialog session — `reset()` (run
   * on full close) clears the guard so a reopened dialog without the option
   * starts at browse as before. Unknown / driver-missing names fall back
   * to browse; the non-admin guard inside `handleSelectType` still applies.
   */
  const initialTypeName = useDataSourcesDialogStore((s) => s.initialTypeName);
  React.useEffect(() => {
    if (!open || view !== 'browse' || !initialTypeName) return;
    if (connectorTypesQuery.isLoading || initialTypeConsumedRef.current === initialTypeName) return;
    const match = connectorTypes.find(
      (t) => t.name.toLowerCase() === initialTypeName.toLowerCase()
    );
    if (!match || match.import_error) return;
    initialTypeConsumedRef.current = initialTypeName;
    handleSelectType(match, 'browse');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, view, initialTypeName, connectorTypesQuery.isLoading, connectorTypes]);

  const popularTypes = React.useMemo<PopularConnectorType[] | null>(
    () => popularTypesQuery.data ?? null,
    [popularTypesQuery.data]
  );
  // Ranking from the gateway when available; otherwise fall back to the
  // first few alphabetically-sorted types (pre-fix behaviour). ConnectorType
  // is assignable to PopularConnectorType (all added fields are optional).
  const displayPopularTypes: PopularConnectorType[] =
    popularTypes ?? availableTypes.slice(0, POPULAR_VISIBLE_COUNT);
  const allSearchableTypes = availableTypes; // alias for clarity in the search view

  // ============================================================
  // Render
  // ============================================================

  return (
    <>
      <Dialog.Root
        open={open}
        onOpenChange={handleOpenChange}
        onOpenChangeComplete={(isOpen) => {
          if (!isOpen) reset();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop
            className={cn(
              'fixed inset-0 z-50 bg-black/50',
              'data-open:animate-in data-closed:animate-out',
              'data-closed:fade-out-0 data-open:fade-in-0 duration-150'
            )}
          />
          <Dialog.Popup
            ref={dialogPopupRef}
            className={cn(
              'fixed top-[50%] left-[50%] z-50 grid translate-x-[-50%] translate-y-[-50%]',
              'h-[min(calc(100vh-92px),600px)] max-h-[600px] overflow-hidden',
              'rounded-lg border bg-popover shadow-lg',
              'data-open:animate-in data-closed:animate-out',
              'data-closed:fade-out-0 data-open:fade-in-0',
              'data-closed:zoom-out-95 data-open:zoom-in-95 duration-150',
              PANEL_TRANSITION_CLASSES
            )}
            style={{ width: DIALOG_WIDTH_PX, maxWidth: 'calc(100vw - 32px)' }}
          >
            <Dialog.Close className={cn(panelCloseButtonClasses, 'z-20 cursor-pointer')}>
              <Icons.close />
              <span className='sr-only'>{t('common.close')}</span>
            </Dialog.Close>

            <div className='flex h-full min-h-0 min-w-0 flex-col'>
              <DialogPopupBoundaryContext.Provider value={dialogPopupRef}>
                {view === 'browse' && <BrowseStepHeader />}

                {view === 'search' && (
                  <SearchStepHeader
                    searchQuery={searchQuery}
                    setSearchQuery={setSearchQuery}
                    onBack={handleBackFromSearch}
                  />
                )}

                {isConfigureView(view) && (
                  <FormStepHeader
                    icon={getConnectorIcon(view.configure)}
                    title={t('dataSources.connectTo', { label: view.configure.label })}
                    description={getConnectorDescription(view.configure, t)}
                    onBack={handleBackFromConfigure}
                  />
                )}

                {isEditView(view) && (
                  <FormStepHeader
                    icon={getConnectorIconByName(view.edit.db_type)}
                    title={t('dataSources.editName', { name: view.edit.name })}
                    onBack={handleBackFromEdit}
                  />
                )}

                <div className='min-h-0 min-w-0 flex-1 overflow-y-auto px-8 pb-8 [scrollbar-gutter:stable]'>
                  {view === 'browse' && (
                    <BrowseStepBody
                      connections={connections}
                      connectionsLoading={connectionsQuery.isLoading}
                      workspaceId={workspaceId}
                      popularLoading={connectorTypesQuery.isLoading || popularTypesQuery.isLoading}
                      popularTypes={displayPopularTypes}
                      moreCount={Math.max(availableTypes.length - POPULAR_VISIBLE_COUNT, 0)}
                      canDirectOrgLevel={canDirectOrgLevel}
                      highlightedConnectionId={highlightedConnectionId}
                      onAfterConnectionAction={refreshConnections}
                      onSelectType={(t) => handleSelectType(t, 'browse')}
                      onShowMore={handleShowMore}
                      onEdit={handleSelectEdit}
                      onShare={(conn) => setSharing(conn)}
                    />
                  )}

                  {view === 'search' && (
                    <SearchStepBody
                      searchQuery={searchQuery}
                      loading={connectorTypesQuery.isLoading}
                      allTypes={allSearchableTypes}
                      onSelectType={(t) => handleSelectType(t, 'search')}
                    />
                  )}

                  {isConfigureView(view) && (
                    <ConnectStepBody
                      mode='create'
                      connectionName={connectionName}
                      setConnectionName={setConnectionName}
                      parameters={view.configure.parameters}
                      formValues={formValues}
                      errors={errors}
                      onFieldChange={handleFieldChange}
                      testResult={testResult}
                      saveError={errors.save}
                      testing={testing}
                      saving={saving}
                      workspaceId={workspaceId}
                      orgShared={orgShared}
                      setOrgShared={setOrgShared}
                      canDirectOrgLevel={canDirectOrgLevel}
                      onTest={handleTest}
                      onSave={handleSave}
                    />
                  )}

                  {isEditView(view) && (
                    <ConnectStepBody
                      mode='edit'
                      parameters={configuredType?.parameters ?? []}
                      formValues={formValues}
                      errors={errors}
                      onFieldChange={handleFieldChange}
                      testResult={testResult}
                      saveError={errors.save}
                      testing={testing}
                      saving={saving}
                      canDirectOrgLevel={canDirectOrgLevel}
                      dbTypeLabel={view.edit.db_type}
                      onTest={handleTest}
                      onSave={handleSave}
                      onCancel={handleBackFromEdit}
                    />
                  )}
                </div>
              </DialogPopupBoundaryContext.Provider>
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
        {/* Share is rendered *inside* the outer Dialog.Root (but after the
            outer Portal) so it is a React descendant of the outer Root. Base
            UI detects nesting via React context (`DialogRootContext`), which
            makes this a true nested dialog: its focus-trap and open/close
            animation are coordinated with the outer dialog by Base UI itself,
            eliminating the flicker that occurred when the two Roots were
            siblings competing for focus restore. No extra prop is required. */}
        <ShareConnectionDialog
          connection={sharing}
          onOpenChange={(next) => {
            if (!next) setSharing(null);
          }}
          onAfterAction={refreshConnections}
        />
      </Dialog.Root>
    </>
  );
}

// ============================================================
// Browse step — header (title only; no search/filter/sort in this step)
// ============================================================

function BrowseStepHeader() {
  const { t } = useTranslation();
  return (
    <header
      className={cn(
        'sticky top-0 z-10 shrink-0 px-8 pt-8 pb-5',
        'bg-gradient-to-b from-popover via-popover to-popover/0'
      )}
    >
      <h2 className='text-base leading-none font-semibold tracking-tight'>
        {t('dataSources.addDataSource')}
      </h2>
      <p className='text-muted-foreground mt-1.5 text-sm leading-5'>
        {t('dataSources.addDataSourceDesc')}
      </p>
    </header>
  );
}

// ============================================================
// Upload-files row — reuses the Knowledge upload flow instead of a
// second implementation (Knowledge owns parsing/indexing/management).
// ============================================================

function UploadFilesRow({ workspaceId }: { workspaceId?: string }) {
  const { t } = useTranslation();
  const router = useRouter();
  const projectRoutes = useWorkspaceRoutes();
  const closeDialog = useDataSourcesDialogStore((s) => s.closeDataSourcesDialog);
  return (
    <section>
      <h3 className='text-muted-foreground pb-3 text-dense leading-none font-medium tracking-wider uppercase'>
        {t('dataSources.filesSection')}
      </h3>
      <ul className='divide-y divide-border rounded-lg border bg-card px-4'>
        <li className='group flex items-center gap-4 py-3'>
          <span className='bg-popover text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-md'>
            <Icons.upload className='size-4' />
          </span>
          <div className='min-w-0 flex-1'>
            <p className='text-sm leading-tight font-medium'>{t('dataSources.uploadFile')}</p>
            <p className='text-muted-foreground mt-0.5 line-clamp-1 text-xs leading-snug'>
              {t('dataSources.uploadFileDesc')}
            </p>
          </div>
          <button
            type='button'
            onClick={() => {
              closeDialog();
              // Volume (Catalog) is the single upload surface now.
              if (workspaceId && projectRoutes) router.push(`${projectRoutes.catalog}?volume=1`);
              else if (projectRoutes) router.push(projectRoutes.catalog);
            }}
            className='hover:bg-accent flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md'
            aria-label={t('dataSources.uploadFile')}
          >
            <Icons.chevronRight className='size-4' />
          </button>
        </li>
      </ul>
    </section>
  );
}

// ============================================================
// Browse step — body (Connected + Popular row list + Show more link)
// ============================================================

function BrowseStepBody({
  connections,
  connectionsLoading,
  workspaceId,
  popularLoading,
  popularTypes,
  moreCount,
  canDirectOrgLevel,
  highlightedConnectionId,
  onAfterConnectionAction,
  onSelectType,
  onShowMore,
  onEdit,
  onShare
}: {
  connections: DataConnection[];
  connectionsLoading: boolean;
  workspaceId?: string;
  popularLoading: boolean;
  popularTypes: ConnectorType[];
  moreCount: number;
  /**
   * Forwarded to the per-row `ConnectedGroup` so admin-only row actions
   * (edit / delete, direct scope changes) are only offered to admins of
   * the relevant org. Only Org Admin / Platform Admin can downgrade scope.
   */
  canDirectOrgLevel: boolean;
  /**
   * Connection id to scroll-into-view + ring when the dialog opens.
   * The match is local to the connected list (not the popular-types
   * row), so the effect and `listRef` both live in this component
   * rather than the outer `DataSourcesDialog`.
   */
  highlightedConnectionId?: string | null;
  /** Called after any per-row mutation so the list refetches. */
  onAfterConnectionAction: () => Promise<void> | void;
  onSelectType: (type: ConnectorType) => void;
  onShowMore: () => void;
  /** Opens the edit dialog for a connection (Org Admin only). */
  onEdit: (connection: DataConnection) => void;
  /** Opens the share dialog for a connection (always available). */
  onShare: (connection: DataConnection) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className='flex flex-col gap-7 pt-1'>
      <ConnectedGroup
        connections={connections}
        loading={connectionsLoading}
        workspaceId={workspaceId}
        highlightedConnectionId={highlightedConnectionId}
        canDirectOrgLevel={canDirectOrgLevel}
        onAfterAction={onAfterConnectionAction}
        onEdit={onEdit}
        onShare={onShare}
      />

      <UploadFilesRow workspaceId={workspaceId} />

      <section>
        <h3 className='text-muted-foreground pb-3 text-dense leading-none font-medium tracking-wider uppercase'>
          {t('dataSources.popular')}
        </h3>
        {canDirectOrgLevel ? (
          popularLoading ? (
            <div className='flex items-center gap-2 py-4'>
              <Spinner className='size-3.5' />
              <span className='text-muted-foreground text-sm'>{t('common.loading')}</span>
            </div>
          ) : popularTypes.length ? (
            <PopularConnectorList types={popularTypes} onSelect={onSelectType} />
          ) : (
            <p className='text-muted-foreground rounded-lg border border-dashed py-8 text-center text-sm'>
              {t('dataSources.noDatabaseTypes')}
            </p>
          )
        ) : (
          <p className='text-muted-foreground rounded-lg border border-dashed px-4 py-8 text-center text-sm leading-5'>
            {t('dataSources.adminOnly')}
          </p>
        )}
      </section>

      {canDirectOrgLevel && moreCount > 0 && (
        <button
          type='button'
          onClick={onShowMore}
          className='text-muted-foreground hover:text-foreground -mt-2 inline-flex w-fit cursor-pointer items-center gap-1 text-sm leading-none font-medium transition-colors'
        >
          {t('dataSources.showMore')}
          <Icons.chevronRight className='size-3.5' />
        </button>
      )}
    </div>
  );
}

// ============================================================
// Connected group (row layout — preserved from previous implementation)
// ============================================================

function ConnectedGroup({
  connections,
  loading,
  workspaceId,
  canDirectOrgLevel,
  highlightedConnectionId,
  onAfterAction,
  onEdit,
  onShare
}: {
  connections: DataConnection[];
  loading: boolean;
  workspaceId?: string;
  canDirectOrgLevel: boolean;
  highlightedConnectionId?: string | null;
  onAfterAction: () => Promise<void> | void;
  onEdit: (connection: DataConnection) => void;
  onShare: (connection: DataConnection) => void;
}) {
  const { t } = useTranslation();
  // When the dialog is opened with a specific connection id in scope
  // (e.g. from the explorer's structured error banner) we mark the
  // matching <li> with `data-connection-id` and scroll it into view on
  // the next frame. The selector keeps the implementation local; if
  // the list ever changes shape, the highlight silently no-ops
  // instead of throwing.
  const listRef = React.useRef<HTMLUListElement>(null);
  React.useEffect(() => {
    if (!highlightedConnectionId) return;
    const id = highlightedConnectionId;
    const frame = requestAnimationFrame(() => {
      const root = listRef.current;
      if (!root) return;
      const row = root.querySelector<HTMLElement>(`li[data-connection-id="${CSS.escape(id)}"]`);
      if (!row) return;
      row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    return () => cancelAnimationFrame(frame);
  }, [highlightedConnectionId]);
  return (
    <section>
      <h3 className='text-muted-foreground pb-3 text-dense leading-none font-medium tracking-wider uppercase'>
        {t('dataSources.connectedLabel')}
      </h3>
      {loading ? (
        <div className='flex items-center gap-2 py-4'>
          <Spinner className='size-3.5' />
          <span className='text-muted-foreground text-sm'>
            {t('dataSources.loadingConnections')}
          </span>
        </div>
      ) : connections.length ? (
        <ul ref={listRef} className='divide-y divide-border rounded-lg border bg-card px-4'>
          {connections.map((conn) => {
            // Compose the full connection string once so the visible label
            // and the hover tooltip stay in lockstep (no risk of one
            // diverging from the other after a future edit).
            const connString = `${conn.db_type}${conn.config.host ? ` @ ${conn.config.host}` : ''}`;
            const isHighlighted = conn.id === highlightedConnectionId;
            return (
              <li
                key={conn.id}
                data-connection-id={conn.id}
                className={cn(
                  'flex min-w-0 items-center gap-3 overflow-hidden py-3 transition-colors',
                  isHighlighted &&
                    '-mx-4 rounded-md bg-amber-500/10 px-4 ring-2 ring-amber-500/40 ring-inset'
                )}
              >
                <span className='bg-popover text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-md'>
                  <Icons.database className='size-4' />
                </span>
                <div className='min-w-0 flex-1 overflow-hidden'>
                  <p className='text-sm leading-tight font-medium truncate min-w-0'>{conn.name}</p>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <div className='text-muted-foreground mt-1 truncate text-xs leading-tight'>
                          {connString}
                        </div>
                      }
                    />
                    <TooltipContent side='top'>{connString}</TooltipContent>
                  </Tooltip>
                </div>
                <Badge
                  variant='outline'
                  className={cn(
                    'shrink-0 border font-medium',
                    'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                  )}
                >
                  {t('dataSources.badgeOrgShared')}
                </Badge>
                <ConnectionActionsMenu
                  connection={conn}
                  canDirectOrgLevel={canDirectOrgLevel}
                  onAfterAction={onAfterAction}
                  onEdit={onEdit}
                  onShare={onShare}
                />
              </li>
            );
          })}
        </ul>
      ) : (
        <p className='text-muted-foreground rounded-lg border border-dashed py-6 text-center text-sm'>
          {t('dataSources.noConnections')}
        </p>
      )}
    </section>
  );
}

// ============================================================
// Per-row "..." menu: edit, share, and delete. Aligned with the
// AI Models/Providers "⋮" menu in `models-tab.tsx` — same `w-52 p-1`
// width, same `<button>`-row structure, same icon + label pattern.
//
// Delete lives in the menu structure as well (so the row's action set is
// complete and matches `models-tab.tsx`) but is currently disabled with a
// tooltip: the gateway does not yet expose `DELETE /api/data-connections/:id`,
// and per the task brief we don't pretend to call a non-existent endpoint.
// Re-enable when the gateway ships the endpoint — see the delivery notes.
// ============================================================

function ConnectionActionsMenu({
  connection,
  canDirectOrgLevel,
  onAfterAction,
  onEdit,
  onShare
}: {
  connection: DataConnection;
  canDirectOrgLevel: boolean;
  /** Forwarded to the demote dialog so the connected list refetches after
   * a scope change. The share dialog manages its own refresh path (it lives
   * at the top of `DataSourcesDialog`). */
  onAfterAction: () => Promise<void> | void;
  /** Opens the edit dialog. Only surfaced to Org Admins (see `canDirectOrgLevel`). */
  onEdit: (connection: DataConnection) => void;
  /** Opens the share dialog (always available — sharing is not gated on
   * admin role at the UI level; the gateway enforces per-field write perms). */
  onShare: (connection: DataConnection) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  // Bound the popover to the surrounding `Dialog.Popup` so the
  // `Positioner` knows to flip / shift the panel back inside the dialog
  // when the trigger sits near the right edge. Falls back to Base UI's
  // default (`clipping-ancestors`) outside a dialog so this menu can be
  // reused elsewhere without behavioral change.
  const dialogPopupRef = React.useContext(DialogPopupBoundaryContext);

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type='button'
              aria-label={t('dataSources.manageConnectionAria')}
              className='text-muted-foreground hover:text-foreground hover:bg-muted inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors'
              onClick={(e: React.MouseEvent) => e.stopPropagation()}
            >
              <Icons.ellipsis className='size-4' />
            </button>
          }
        />
        <PopoverContent
          align='end'
          className='w-52 p-1'
          collisionBoundary={dialogPopupRef?.current ?? 'clipping-ancestors'}
          onClick={(e) => e.stopPropagation()}
        >
          {canDirectOrgLevel && (
            <button
              type='button'
              onClick={() => {
                setOpen(false);
                onEdit(connection);
              }}
              className='hover:bg-muted inline-flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm leading-none transition-colors'
            >
              <Icons.edit className='size-3.5' />
              {t('dataSources.edit')}
            </button>
          )}
          <button
            type='button'
            onClick={() => {
              setOpen(false);
              onShare(connection);
            }}
            className='hover:bg-muted inline-flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm leading-none transition-colors'
          >
            <Icons.share className='size-3.5' />
            {t('dataSources.sharedWithUsers')}
          </button>
          {canDirectOrgLevel && (
            <DeleteMenuItem connection={connection} onAfterAction={onAfterAction} />
          )}
        </PopoverContent>
      </Popover>
    </>
  );
}

/**
 * Delete row. Shown only to Org Admins (gated by `canDirectOrgLevel` at the
 * call site), mirroring the gating on Edit. Replaces the old disabled +
 * tooltip placeholder now that the gateway exposes
 * `DELETE /api/data-connections/:id` (see gateway task). Opens a confirm
 * dialog; on confirm it calls the gateway, toasts the outcome, and refreshes
 * the list via the shared `onAfterAction` path. A 409 from the gateway (the
 * connection is still referenced by a saved query / semantic model) surfaces
 * the gateway's own message and leaves the dialog open so the user can read
 * the reason — we deliberately do NOT pre-fetch dependents here, to avoid
 * duplicating the gateway's dependency accounting and an extra request.
 */
function DeleteMenuItem({
  connection,
  onAfterAction
}: {
  connection: DataConnection;
  onAfterAction: () => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);

  async function handleConfirm() {
    setBusy(true);
    try {
      await deleteConnection(connection.id);
      toast.success(t('dataSources.deleted', { name: connection.name }));
      setOpen(false);
      await onAfterAction();
    } catch (err) {
      toast.error(userFacingError(err, t('dataSources.deleteFailed')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type='button'
        onClick={() => setOpen(true)}
        className='text-destructive hover:bg-muted inline-flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm leading-none transition-colors'
      >
        <Icons.trash className='size-3.5' />
        {t('dataSources.delete')}
      </button>
      <ConfirmDeleteDialog
        open={open}
        onOpenChange={setOpen}
        title={t('dataSources.deleteTitle', { name: connection.name })}
        description={t('common.actionCannotBeUndone')}
        confirmLabel={t('dataSources.delete')}
        loadingLabel={t('dataSources.deleting')}
        cancelLabel={t('common.cancel')}
        loading={busy}
        onConfirm={() => void handleConfirm()}
      />
    </>
  );
}

function SharingSection({
  connection,
  onAfterAction
}: {
  connection: DataConnection;
  onAfterAction: () => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const currentUsers = connection.shared_with_users ?? [];

  async function addUser() {
    const trimmed = draft.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      const next = Array.from(new Set([...currentUsers, trimmed]));
      await updateSharedWith(connection.id, { sharedWithUsers: next });
      setDraft('');
      await onAfterAction();
    } catch (err) {
      toast.error(userFacingError(err, t('dataSources.addUserFailed')));
    } finally {
      setBusy(false);
    }
  }

  async function removeUser(userId: string) {
    setBusy(true);
    try {
      const next = currentUsers.filter((u) => u !== userId);
      await updateSharedWith(connection.id, { sharedWithUsers: next });
      await onAfterAction();
    } catch (err) {
      toast.error(userFacingError(err, t('dataSources.removeUserFailed')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className='space-y-3'>
      <div className='space-y-2'>
        <p className='text-dense leading-none font-medium tracking-wider uppercase'>
          {t('dataSources.currentUsers')}
        </p>
        <div className='flex flex-wrap gap-1.5'>
          {currentUsers.length === 0 ? (
            <p className='text-muted-foreground text-xs leading-4'>{t('dataSources.noUsers')}</p>
          ) : (
            currentUsers.map((u) => (
              <span
                key={u}
                className='border-border bg-muted text-foreground inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs leading-none'
              >
                {u}
                <button
                  type='button'
                  onClick={() => removeUser(u)}
                  disabled={busy}
                  aria-label={t('dataSources.removeUserAria', { user: u })}
                  className='text-muted-foreground hover:text-foreground'
                >
                  <Icons.close className='size-3' />
                </button>
              </span>
            ))
          )}
        </div>
      </div>
      <div className='flex gap-1.5'>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && addUser()}
          placeholder={t('dataSources.addUserPlaceholder')}
          className='border-input focus-visible:border-ring focus-visible:ring-[2px] focus-visible:ring-ring/30 flex h-8 w-full rounded-md border bg-transparent px-2 text-sm shadow-xs transition-colors outline-none'
        />
        <Button size='sm' variant='secondary' onClick={addUser} disabled={busy || !draft.trim()}>
          {t('dataSources.add')}
        </Button>
      </div>
    </div>
  );
}

/**
 * Share dialog. Wraps the existing `SharingSection` (list + add/remove) in
 * the same shared `Dialog` component used by the rest of the app's modals
 * (AI Models / Providers, Projects, Workspaces). Replaces the v1 inline
 * Popover mini-panel that lived inside `ConnectionActionsMenu` — that
 * layout was inconsistent with every other share/edit surface in the app,
 * and a Popover nested inside a row's Popover trigger produced an awkward
 * two-level overlay.
 */
function ShareConnectionDialog({
  connection,
  onOpenChange,
  onAfterAction
}: {
  connection: DataConnection | null;
  onOpenChange: (open: boolean) => void;
  onAfterAction: () => Promise<void> | void;
}) {
  const { t } = useTranslation();
  return (
    <SharedDialog open={connection !== null} onOpenChange={onOpenChange}>
      <DialogContent className='max-w-md'>
        <DialogHeader>
          <DialogTitle>{t('dataSources.sharedWithUsers')}</DialogTitle>
          <DialogDescription>
            {t('dataSources.shareDesc', {
              name: connection?.name ?? t('dataSources.thisConnection')
            })}
          </DialogDescription>
        </DialogHeader>
        {connection && <SharingSection connection={connection} onAfterAction={onAfterAction} />}
        <DialogFooter>
          <Button variant='outline' onClick={() => onOpenChange(false)}>
            {t('common.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </SharedDialog>
  );
}

// ============================================================
// Popular connector list (row layout)
// ============================================================

/**
 * Single-column row list for the Popular group. Rows are separated by
 * hairlines (no card borders / radii) so the list reads as one continuous
 * group. v4 narrows the interactive surface: only the right-side "Connect"
 * button is a clickable / focusable / hover-styled target. The icon and
 * text block are decorative, not interactive — previously the whole row
 * acted as a button which made the affordance unclear (looked clickable,
 * but only the button was the real trigger).
 */
function PopularConnectorList({
  types,
  onSelect
}: {
  types: PopularConnectorType[];
  onSelect: (type: ConnectorType) => void;
}) {
  const { t } = useTranslation();
  return (
    <ul className='divide-y divide-border rounded-lg border bg-card px-4'>
      {types.map((t2) => {
        const Icon = getConnectorIcon(t2);
        const description = getConnectorDescription(t2, t);
        const sourceLabel =
          t2.source === 'platform'
            ? t('dataSources.popularityOnPlatform', { count: t2.popularity ?? 0 })
            : t2.source === 'global_ranking'
              ? t('dataSources.globalRanking')
              : undefined;
        return (
          <li key={t2.name} className='group flex items-center gap-4 py-3'>
            <span className='bg-popover text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-md'>
              <Icon className='size-4' />
            </span>
            <div className='min-w-0 flex-1'>
              <p className='text-sm leading-tight font-medium'>{t2.label}</p>
              <p className='text-muted-foreground mt-0.5 line-clamp-1 text-xs leading-snug'>
                {sourceLabel ? `${description} · ${sourceLabel}` : description}
              </p>
            </div>
            <button
              type='button'
              onClick={() => onSelect(t2)}
              className={cn(
                'inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border bg-background px-2.5 py-1.5 text-xs font-medium transition-colors outline-none',
                'text-muted-foreground hover:text-foreground',
                'focus-visible:border-ring focus-visible:ring-[2px] focus-visible:ring-ring/30'
              )}
            >
              <Icons.add className='size-3' />
              {t('dataSources.connect')}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

// ============================================================
// Search step — header (back + search input)
// ============================================================

function SearchStepHeader({
  searchQuery,
  setSearchQuery,
  onBack
}: {
  searchQuery: string;
  setSearchQuery: (value: string) => void;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  // Focus the search input on mount. We use a ref + effect (not the
  // `autoFocus` prop) because our eslint jsx-a11y rule bans autoFocus.
  const inputRef = React.useRef<HTMLInputElement>(null);
  React.useEffect(() => {
    inputRef.current?.focus();
  }, []);

  return (
    <header
      className={cn(
        'sticky top-0 z-10 shrink-0 px-8 pt-7 pb-5',
        'bg-gradient-to-b from-popover via-popover to-popover/0'
      )}
    >
      <button
        type='button'
        onClick={onBack}
        className='text-muted-foreground hover:text-foreground -ml-1 inline-flex cursor-pointer items-center gap-1 rounded-sm px-1 py-0.5 text-sm transition-colors'
      >
        <Icons.chevronLeft className='size-3.5' />
        {t('dataSources.back')}
      </button>
      {/* v4: removed the redundant subtitle sentence (title + subtitle + placeholder
          all said "search" three times). Title is now the noun-form page label
          "All data sources"; the action prompt lives in the input placeholder. */}
      <h2 className='mt-3 text-base leading-none font-semibold tracking-tight'>
        {t('dataSources.allDataSources')}
      </h2>
      <div className='relative mt-4'>
        <Icons.search className='text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2' />
        <Input
          ref={inputRef}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={t('dataSources.searchPlaceholder')}
          className='h-9 pl-8 text-sm'
          aria-label={t('dataSources.searchPlaceholder')}
        />
      </div>
    </header>
  );
}

// ============================================================
// Search step — body (compact single-column result list)
// ============================================================

function SearchStepBody({
  searchQuery,
  loading,
  allTypes,
  onSelectType
}: {
  searchQuery: string;
  loading: boolean;
  allTypes: ConnectorType[];
  onSelectType: (type: ConnectorType) => void;
}) {
  const { t } = useTranslation();
  const filtered = React.useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return allTypes;
    return allTypes.filter(
      (t) => t.name.toLowerCase().includes(q) || t.label.toLowerCase().includes(q)
    );
  }, [allTypes, searchQuery]);

  return (
    <div className='pt-1'>
      {loading ? (
        <div className='flex items-center gap-2 py-4'>
          <Spinner className='size-3.5' />
          <span className='text-muted-foreground text-sm'>{t('common.loading')}</span>
        </div>
      ) : filtered.length ? (
        <ul className='flex flex-col'>
          {filtered.map((t) => {
            const Icon = getConnectorIcon(t);
            return (
              <li key={t.name}>
                <button
                  type='button'
                  onClick={() => onSelectType(t)}
                  className={cn(
                    'group flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2 py-2 text-left transition-colors outline-none',
                    'hover:bg-accent/40',
                    'focus-visible:bg-accent/40 focus-visible:border-ring focus-visible:ring-[2px] focus-visible:ring-ring/30'
                  )}
                >
                  <span className='bg-muted text-muted-foreground group-hover:text-foreground flex size-7 shrink-0 items-center justify-center rounded-md transition-colors'>
                    <Icon className='size-3.5' />
                  </span>
                  <span className='text-sm font-medium'>{t.label}</span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className='text-muted-foreground rounded-lg border border-dashed py-8 text-center text-sm'>
          {t('dataSources.noMatch', { query: searchQuery })}
        </p>
      )}
    </div>
  );
}

// ============================================================
// Form step — header (back + icon + title + optional description)
//
// Pure presentational shell shared by the create (`Connect to {label}`)
// and edit (`Edit {name}`) steps. It intentionally knows nothing about
// *which* flow it is serving — the caller assembles icon/title/description
// from either a `ConnectorType` or a `DataConnection`. Keeping it a dumb
// view component lets create and edit render byte-identical headers.
// ============================================================

function FormStepHeader({
  icon: Icon,
  title,
  description,
  onBack
}: {
  icon: Icon;
  title: string;
  description?: string;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  return (
    <header
      className={cn(
        'sticky top-0 z-10 shrink-0 px-8 pt-7 pb-6',
        'bg-gradient-to-b from-popover via-popover to-popover/0'
      )}
    >
      <button
        type='button'
        onClick={onBack}
        className='text-muted-foreground hover:text-foreground -ml-1 inline-flex cursor-pointer items-center gap-1 rounded-sm px-1 py-0.5 text-sm transition-colors'
      >
        <Icons.chevronLeft className='size-3.5' />
        {t('dataSources.back')}
      </button>
      <div className='mt-3 flex items-center gap-2.5'>
        <span className='bg-muted text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-md'>
          <Icon className='size-4' />
        </span>
        <div className='min-w-0'>
          <h2 className='text-base leading-none font-semibold tracking-tight'>{title}</h2>
          {description && (
            <p className='text-muted-foreground mt-1.5 text-sm leading-5'>{description}</p>
          )}
        </div>
      </div>
    </header>
  );
}

// ============================================================
// Connect step — body (form + result + org-shared + test/save)
// ============================================================

function ConnectStepBody({
  mode,
  connectionName,
  setConnectionName,
  parameters,
  formValues,
  errors,
  onFieldChange,
  testResult,
  saveError,
  testing,
  saving,
  workspaceId,
  orgShared,
  setOrgShared,
  canDirectOrgLevel,
  dbTypeLabel,
  onTest,
  onSave,
  onCancel
}: {
  mode: 'create' | 'edit';
  connectionName?: string;
  setConnectionName?: (value: string) => void;
  parameters: ConnectorParameter[];
  formValues: Record<string, string>;
  errors: Record<string, string>;
  onFieldChange: (name: string, value: string) => void;
  testResult: { ok: boolean; error?: string } | null;
  saveError?: string;
  testing: boolean;
  saving: boolean;
  workspaceId?: string;
  orgShared?: boolean;
  setOrgShared?: (value: boolean) => void;
  /**
   * True when the actor can create this connection at org scope (an org
   * owner/admin). Data connections are always created at org scope now that
   * `project` is no longer a resource scope (docs §3); `workspaceId` (when
   * present) only files the connection into a project folder. Sourced from
   * `useActiveProject()` in the parent. Create-only — edit-mode connections
   * never change scope from this form.
   */
  canDirectOrgLevel: boolean;
  /** Edit-mode only: the read-only Database-type label rendered above the
   * parameter set (forwarded to `ConnectionFormFields`). */
  dbTypeLabel?: string;
  onTest: () => void;
  onSave: () => void;
  /** Edit-mode only: renders a "Cancel" button that returns to the browse
   * view. Omitted in create mode, whose close paths are Back (header) / X. */
  onCancel?: () => void;
}) {
  const { t } = useTranslation();
  // Save is gated differently per mode:
  //  - create: must pass a successful Test Connection (`testResult?.ok`).
  //  - edit: never blocks on a test — editing an in-use connection shouldn't
  //    require re-testing just to rename it. `validate()` still runs on click
  //    to catch empty required fields.
  const canSave = mode === 'edit' ? !saving : !saving && !!testResult?.ok;

  return (
    <div className='flex flex-col gap-5'>
      <ConnectionFormFields
        mode={mode}
        parameters={parameters}
        formValues={formValues}
        errors={errors}
        onFieldChange={onFieldChange}
        connectionName={connectionName}
        setConnectionName={setConnectionName}
        dbTypeLabel={dbTypeLabel}
      />

      {testResult && (
        <div
          className={cn(
            'flex items-start gap-2 rounded-md border px-3 py-2 text-sm',
            testResult.ok
              ? 'border-green-200 bg-green-50 text-green-800 dark:border-green-800 dark:bg-green-950 dark:text-green-200'
              : 'border-red-200 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200'
          )}
        >
          {testResult.ok ? (
            <Icons.check className='size-4 shrink-0 text-green-600 dark:text-green-400' />
          ) : (
            <Icons.alertCircle className='size-4 shrink-0 text-red-600 dark:text-red-400' />
          )}
          <span className='flex-1 break-all'>
            {testResult.ok
              ? t('dataSources.testOk')
              : (testResult.error ?? t('dataSources.testFailedLabel'))}
          </span>
        </div>
      )}

      {saveError && <p className='text-destructive text-sm'>{saveError}</p>}

      {mode === 'create' &&
        (workspaceId ? (
          canDirectOrgLevel ? (
            <label className='flex cursor-pointer items-start gap-2.5'>
              <Checkbox
                className='mt-0.5'
                checked={orgShared ?? false}
                onCheckedChange={(checked) => setOrgShared?.(Boolean(checked))}
              />
              <span className='text-muted-foreground text-sm leading-5'>
                {t('dataSources.orgSharedCheckbox')}{' '}
                <span className='font-medium'>{t('dataSources.orgSharedNote')}</span>
              </span>
            </label>
          ) : null
        ) : canDirectOrgLevel ? (
          <p className='text-muted-foreground text-sm leading-5'>
            {t('dataSources.noWorkspaceContext')}
          </p>
        ) : (
          <p className='text-destructive text-sm leading-5'>{t('dataSources.noContextNoAdmin')}</p>
        ))}

      <div className='flex items-center gap-2'>
        <Button variant='secondary' onClick={onTest} disabled={testing}>
          {testing && <Icons.refresh className='mr-1.5 size-3.5 animate-spin' />}
          {t('dataSources.testConnection')}
        </Button>
        {onCancel && (
          <Button variant='outline' onClick={onCancel} disabled={saving}>
            {t('common.cancel')}
          </Button>
        )}
        <Button onClick={onSave} disabled={!canSave}>
          {saving
            ? t('common.saving')
            : mode === 'edit'
              ? t('common.saveChanges')
              : t('common.save')}
        </Button>
      </div>
    </div>
  );
}
