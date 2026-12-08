/**
 * Notebook workspace shapes (Plan 022). A notebook is the persisted,
 * editable development surface for a data preparation pipeline. Cells and
 * source references are stored server-side as JSON arrays; the Gateway
 * validates the document shape. Publishing still goes exclusively through
 * the existing data-prep endpoints (`/api/datasets/*`) — `datasetId` here
 * is only the link to the last published output.
 */

import type { DataPrepSourceRef } from '@/features/data-prep/api/types';

export type NotebookCellKind = 'markdown' | 'sql' | 'validation' | 'output';

export interface NotebookCell {
  id: string;
  kind: NotebookCellKind;
  content: string;
  /** Optional per-cell data-source override. Null/absent runs against the
   *  notebook's data-prep sources (DuckDB dry-run); a connection id routes
   *  the cell to that external data connection instead. */
  connectionId?: string | null;
}

export interface Notebook {
  id: string;
  title: string;
  description: string | null;
  cells: NotebookCell[];
  sources: DataPrepSourceRef[];
  datasetId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateNotebookInput {
  title?: string;
  description?: string;
  cells?: NotebookCell[];
  sources?: DataPrepSourceRef[];
}

export interface UpdateNotebookInput {
  title?: string;
  description?: string | null;
  cells?: NotebookCell[];
  sources?: DataPrepSourceRef[];
  datasetId?: string | null;
}
