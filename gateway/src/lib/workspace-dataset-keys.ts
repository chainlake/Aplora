/** Storage-only organization segment used by published dataset versions. */
export function workspaceStorageSegment(orgId: string): string {
  const bytes = new TextEncoder().encode(orgId);
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return `w_${hex}`;
}

/** The sole valid object key for a Gateway-published dataset version. */
export function datasetVersionStorageKey(orgId: string, datasetId: string, versionId: string): string {
  return `derived/${workspaceStorageSegment(orgId)}/datasets/${datasetId}/versions/${versionId}/data.parquet`;
}
