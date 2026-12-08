/**
 * Workspace dataset (data-prep) shapes. The Gateway owns storage keys and
 * Connector orchestration; the browser only ever sends structured source
 * references (`upload` fileId/sheet or `dataset_version` ids) plus SQL text,
 * and only receives metadata plus bounded preview rows.
 */

export type DataPrepSourceRef =
  | { id: string; kind: 'upload'; fileId: string; sheet?: string }
  | { id: string; kind: 'dataset_version'; datasetId: string; versionId: string };

export type VersionSourceRef =
  | {
      kind: 'upload';
      id: string;
      fileId: string;
      name?: string;
      mime?: string;
      sheet?: string;
      available: boolean;
    }
  | {
      kind: 'dataset_version';
      id: string;
      datasetId: string;
      versionId: string;
      name?: string;
      versionNumber?: number;
      available: boolean;
    };

export interface DatasetVersionSummary {
  id: string;
  datasetId: string;
  versionNumber: number;
  schema: unknown[];
  schemaTruncated?: boolean;
  rowCount: number;
  sizeBytes?: number;
  sha256?: string;
  status: string;
  createdBy: string;
  createdAt: string;
  /** Server-persisted publish lineage (gateway 0070). Absent on versions
   *  published before lineage shipped — treat as "no lineage". */
  notebookId?: string | null;
  cellHashes?: string[];
  metricId?: string | null;
  /** Compiled SQL the version was materialized from (gateway 022A). */
  transformSql?: string | null;
  /** Sanitized display-only sources (gateway 022A). Names only — the
   *  browser never receives bucket/key/storage_key or credentials.
   *  Unresolvable refs degrade to {available:false} without a name. */
  sources?: VersionSourceRef[];
}

export interface DatasetSummary {
  id: string;
  orgId: string;
  name: string;
  description: string | null;
  currentVersionId: string | null;
  status: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  versions: DatasetVersionSummary[];
}

export type DatasetDetail = DatasetSummary;

export interface ProfileSourceResult {
  source_id: string;
  schema: Array<{ name?: string; type?: string }>;
  row_count: number | null;
  null_counts: Record<string, number>;
  preview_rows: Record<string, unknown>[];
  truncated: boolean;
  warnings: string[];
}

export interface ProfileResult {
  sources: ProfileSourceResult[];
}

export interface PreviewResult {
  schema: Array<{ name?: string; type?: string }>;
  rows: Record<string, unknown>[];
  row_count: number;
  row_count_estimate?: number;
  truncated: boolean;
  warnings: string[];
}

export interface PublishResult {
  runId: string;
  datasetId: string;
  versionId: string;
  versionNumber?: number;
  status: string;
  replayed: boolean;
}

export interface PurgeRequestResult {
  confirmationId: string;
  expiresAt: string;
}

export interface PublishInput {
  name: string;
  description?: string;
  sources: DataPrepSourceRef[];
  sql: string;
  datasetId?: string;
  /** Publishing notebook: recorded as server-side version lineage. */
  notebookId?: string;
  cellHashes?: string[];
  metricId?: string;
}
