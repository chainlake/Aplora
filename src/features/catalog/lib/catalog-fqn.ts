'use client';

/**
 * Client-side FQN builders mirroring the gateway three-level namespace
 * (`catalog.schema.object`). The console never parses FQN strings — every
 * builder takes structured parts, and every API response carries both the
 * FQN and its parts. Kept in sync with
 * `chainlake-gateway/src/lib/catalog-fqn.ts` by convention; the
 * `catalog-fqn.test.ts` suites on both sides lock the shared cases.
 */

export function tableFqn(
  connectionName: string,
  database: string,
  schema: string | undefined,
  table: string
): string {
  return schema
    ? `${connectionName}.${database}.${schema}.${table}`
    : `${connectionName}.${database}.${table}`;
}

export function datasetFqn(name: string): string {
  return `chainlake.datasets.${name}`;
}

export function modelFqn(name: string): string {
  return `chainlake.metrics.${name}`;
}

export function metricFqn(name: string): string {
  return `chainlake.metrics.${name}`;
}

export function volumeFqn(folderPath: string | null, fileName: string): string {
  return folderPath ? `volume.${folderPath}/${fileName}` : `volume.${fileName}`;
}
