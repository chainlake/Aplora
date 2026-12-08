'use client';

import * as React from 'react';

import { previewTransform } from '@/features/data-prep/api/service';
import type { DataPrepSourceRef, PreviewResult } from '@/features/data-prep/api/types';
import { executeExplorerQuery } from '@/features/sql-editor/api/service';
import { formatExplorerQueryError } from '@/features/sql-editor/api/types';

import type { NotebookCell } from '../api/types';
import { cellResultKey, executableCells } from './notebook-compile';

/**
 * Notebook execution engine. Cells run one at a time:
 *
 * - Cells WITHOUT a `connectionId` run against the existing DuckDB
 *   data-prep dry-run endpoint (`POST /api/datasets/preview`) — the same
 *   governed, bounded execution the publish path uses; nothing here
 *   persists or materializes.
 * - Cells WITH a `connectionId` run against that external data connection
 *   through the existing explorer streaming endpoint
 *   (`POST /api/query/execute-stream`) and are adapted into the same
 *   `PreviewResult` shape so results render identically.
 *
 * Validation cells add pass/fail semantics on top: their SQL returns
 * violations, so an empty result means the check passed.
 */

export type CellRunStatus = 'idle' | 'running' | 'success' | 'error';

export interface CellRunState {
  status: CellRunStatus;
  result: PreviewResult | null;
  error: string | null;
  /** Freshness key at run time; compared against current sources + SQL. */
  resultKey: string | null;
  elapsedMs: number | null;
  /** Validation cells only: true when the violations query returned 0 rows. */
  passed?: boolean;
}

const IDLE: CellRunState = {
  status: 'idle',
  result: null,
  error: null,
  resultKey: null,
  elapsedMs: null
};

/** Row cap for external-connection cell runs (same order as the preview). */
const EXTERNAL_RUN_LIMIT = 500;

/** Freshness-key input: external cells key on their connection, pipeline
 *  cells on the notebook's shared sources snapshot. */
function sourcesKeyFor(cell: NotebookCell, sourcesKey: string): string {
  return typeof cell.connectionId === 'string' && cell.connectionId
    ? `conn:${cell.connectionId}`
    : sourcesKey;
}

/** Runs one SQL statement against an external data connection and adapts
 *  the explorer NDJSON stream into the shared `PreviewResult` shape. */
async function runExternalCell(
  cell: NotebookCell,
  connectionId: string,
  signal: AbortSignal
): Promise<PreviewResult> {
  const schema: Array<{ name?: string; type?: string }> = [];
  const rows: Record<string, unknown>[] = [];
  let totalRows = 0;
  let failure: string | null = null;
  await executeExplorerQuery(
    cell.content.trim(),
    cell.id,
    EXTERNAL_RUN_LIMIT,
    signal,
    {
      onMeta: (columns) => {
        schema.push(...columns.map((column) => ({ name: column.name, type: column.type })));
      },
      onRows: (batch) => {
        rows.push(...batch);
      },
      onEnd: (_statistics, total) => {
        totalRows = total;
      },
      onError: (message) => {
        failure = message;
      }
    },
    connectionId
  );
  if (failure) throw new Error(failure);
  const effectiveTotal = totalRows || rows.length;
  return {
    schema,
    rows,
    row_count: effectiveTotal,
    truncated: effectiveTotal > rows.length,
    warnings: []
  };
}

function describeRunError(error: unknown): string {
  if (error && typeof error === 'object' && 'header' in error) {
    try {
      return formatExplorerQueryError(error as Parameters<typeof formatExplorerQueryError>[0]);
    } catch {
      /* fall through to the generic rendering */
    }
  }
  return error instanceof Error ? error.message : String(error);
}

export function useNotebookRun(sources: DataPrepSourceRef[], sourcesKey: string) {
  const [runs, setRuns] = React.useState<Record<string, CellRunState>>({});
  const [runningCellId, setRunningCellId] = React.useState<string | null>(null);
  const abortRef = React.useRef(false);
  const abortControllerRef = React.useRef<AbortController | null>(null);

  const runCell = React.useCallback(
    async (cell: NotebookCell): Promise<boolean> => {
      const sql = cell.content.trim();
      if (!sql) return false;
      const connectionId =
        typeof cell.connectionId === 'string' && cell.connectionId ? cell.connectionId : null;
      const freshnessKey = cellResultKey(sourcesKeyFor(cell, sourcesKey), sql);
      setRunningCellId(cell.id);
      setRuns((prev) => ({
        ...prev,
        [cell.id]: {
          ...IDLE,
          status: 'running' as const,
          ...(cell.kind === 'validation' ? { passed: undefined } : {})
        }
      }));
      const started = Date.now();
      try {
        let result: PreviewResult;
        if (connectionId) {
          const controller = new AbortController();
          abortControllerRef.current = controller;
          try {
            result = await runExternalCell(cell, connectionId, controller.signal);
          } finally {
            if (abortControllerRef.current === controller) abortControllerRef.current = null;
          }
        } else {
          result = await previewTransform(sources, sql);
        }
        setRuns((prev) => ({
          ...prev,
          [cell.id]: {
            status: 'success',
            result,
            error: null,
            resultKey: freshnessKey,
            elapsedMs: Date.now() - started,
            ...(cell.kind === 'validation' ? { passed: result.row_count === 0 } : {})
          }
        }));
        return true;
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return false;
        setRuns((prev) => ({
          ...prev,
          [cell.id]: {
            status: 'error',
            result: null,
            error: describeRunError(error),
            resultKey: null,
            elapsedMs: Date.now() - started
          }
        }));
        return false;
      } finally {
        setRunningCellId((current) => (current === cell.id ? null : current));
      }
    },
    [sources, sourcesKey]
  );

  const runAll = React.useCallback(
    async (cells: NotebookCell[]): Promise<boolean> => {
      abortRef.current = false;
      for (const cell of executableCells(cells)) {
        if (abortRef.current) return false;
        const ok = await runCell(cell);
        if (!ok) return false;
      }
      return true;
    },
    [runCell]
  );

  const stop = React.useCallback(() => {
    abortRef.current = true;
    abortControllerRef.current?.abort();
  }, []);

  const resetCell = React.useCallback((cellId: string) => {
    setRuns((prev) => {
      if (!prev[cellId]) return prev;
      const next = { ...prev };
      delete next[cellId];
      return next;
    });
  }, []);

  const resetAll = React.useCallback(() => {
    setRuns({});
  }, []);

  const isFresh = React.useCallback(
    (cell: NotebookCell): boolean => {
      const run = runs[cell.id];
      return (
        !!run &&
        run.status === 'success' &&
        run.resultKey === cellResultKey(sourcesKeyFor(cell, sourcesKey), cell.content.trim())
      );
    },
    [runs, sourcesKey]
  );

  const allFresh = React.useCallback(
    (cells: NotebookCell[]): boolean => {
      const executable = executableCells(cells);
      return executable.length > 0 && executable.every(isFresh);
    },
    [isFresh]
  );

  return {
    runs,
    runningCellId,
    isRunning: runningCellId !== null,
    runCell,
    runAll,
    stop,
    resetCell,
    resetAll,
    isFresh,
    allFresh
  };
}

export function runStateFor(runs: Record<string, CellRunState>, cellId: string): CellRunState {
  return runs[cellId] ?? IDLE;
}
