import type { NotebookCell } from '../api/types';

/**
 * Client-side publish gate (Plan 022, batch 4). Mirrors the Gateway
 * `parseCells` limits so Agent-constructed payloads fail here — before any
 * request — instead of failing late at the API. Returns machine codes; the
 * dialog maps them to locale strings.
 *
 * Sources are typed structurally ({ id }) so this lib stays inside the
 * notebooks feature (see .dependency-cruiser.json no-features-cross-import):
 * every DataPrepSourceRef variant carries a string id.
 */

export type PublishValidationCode =
  | 'too-many-cells'
  | 'bad-cell-kind'
  | 'bad-cell-id'
  | 'duplicate-cell-id'
  | 'cell-too-large'
  | 'payload-too-large'
  | 'external-cell'
  | 'no-sql-cells'
  | 'no-sources';

export interface PublishValidation {
  valid: boolean;
  /** Blocking codes, structural issues first. */
  errors: PublishValidationCode[];
}

const MAX_CELLS = 200;
const MAX_CELL_CONTENT = 100_000;
const MAX_CELLS_JSON = 400_000;
const CELL_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CELL_KINDS = new Set(['markdown', 'sql', 'validation', 'output']);

export function validateNotebookForPublish(
  cells: readonly NotebookCell[],
  sources: readonly { id: string }[]
): PublishValidation {
  const codes = new Set<PublishValidationCode>();
  if (cells.length > MAX_CELLS) codes.add('too-many-cells');
  const ids = new Set<string>();
  for (const cell of cells) {
    const kind = cell.kind as string;
    if (!CELL_KINDS.has(kind)) codes.add('bad-cell-kind');
    if (typeof cell.id !== 'string' || !CELL_ID_RE.test(cell.id)) codes.add('bad-cell-id');
    else if (ids.has(cell.id)) codes.add('duplicate-cell-id');
    else ids.add(cell.id);
    if (typeof cell.content !== 'string' || cell.content.length > MAX_CELL_CONTENT) {
      codes.add('cell-too-large');
    }
  }
  try {
    if (JSON.stringify(cells).length > MAX_CELLS_JSON) codes.add('payload-too-large');
  } catch {
    codes.add('payload-too-large');
  }
  const hasSql = cells.some((cell) => cell.kind === 'sql' && cell.content.trim().length > 0);
  if (!hasSql) codes.add('no-sql-cells');
  // External-connection cells run live against their own data source and
  // cannot be materialized by the DuckDB pipeline path.
  const hasExternal = cells.some(
    (cell) =>
      (cell.kind === 'sql' || cell.kind === 'validation') &&
      cell.content.trim().length > 0 &&
      typeof cell.connectionId === 'string' &&
      cell.connectionId.length > 0
  );
  if (hasExternal) codes.add('external-cell');
  if (sources.length === 0) codes.add('no-sources');
  return { valid: codes.size === 0, errors: [...codes] };
}
