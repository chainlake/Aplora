import type { NotebookCell } from '../api/types';

/**
 * Notebook compilation + freshness keys. Ported from the data-prep wizard's
 * notebook model so the publish payload keeps the exact same shape the
 * Gateway already validates (`/api/datasets` + Idempotency-Key).
 */

/** djb2 — sync display hash for lineage chips, not security. */
export function hashText(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i += 1) {
    hash = ((hash << 5) + hash + value.charCodeAt(i)) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** Executable cells in document order: sql + validation. `markdown` and
 *  `output` cells never execute. */
export function executableCells(cells: readonly NotebookCell[]): NotebookCell[] {
  return cells.filter(
    (cell) => (cell.kind === 'sql' || cell.kind === 'validation') && cell.content.trim().length > 0
  );
}

export interface CompiledNotebook {
  /** Ordered non-empty SQL statements, top-down. Only `sql` cells compile —
   *  validation cells are quality checks (violations queries), not output. */
  statements: string[];
  /** djb2 of each statement, same order — recorded as lineage. */
  cellHashes: string[];
  /** Single publish payload: statements joined for the v1 synchronous path. */
  compiledSql: string;
}

export function compileNotebook(cells: readonly NotebookCell[]): CompiledNotebook {
  const statements = cells
    .filter((cell) => cell.kind === 'sql')
    .map((cell) => cell.content.trim())
    .filter((sql) => sql.length > 0);
  return {
    statements,
    cellHashes: statements.map(hashText),
    compiledSql: statements.join(';\n')
  };
}

/** Key proving a cell result is fresh for the current sources + SQL. */
export function cellResultKey(sourcesKey: string, sql: string): string {
  return `${sourcesKey}::${hashText(sql.trim())}`;
}

export function createCell(kind: NotebookCell['kind'], content = ''): NotebookCell {
  return { id: crypto.randomUUID(), kind, content };
}
