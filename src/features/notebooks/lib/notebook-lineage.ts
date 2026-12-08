'use client';

const PREFIX = 'chainlake.dataPrep.lineage.';

export interface NotebookLineage {
  datasetId: string;
  versionNumber: number | null;
  cellCount: number;
  cellHashes: string[];
  metricId: string | null;
  metricName: string | null;
  modelId: string | null;
  savedAt: string;
}

/**
 * Plan 018: browser-local publish provenance (display fallback).
 *
 * The Gateway now persists `notebook_id` / `cellHashes` / `metric_id` on
 * dataset versions (migration 0070), and the Catalog prefers those server
 * fields. This module stays as the fallback for versions published before
 * lineage shipped (or while offline): the publish dialog still records
 * what it compiled at publish time in localStorage, keyed by dataset.
 * Never throws (storage may be unavailable).
 */
export function lineageKey(datasetId: string): string {
  return `${PREFIX}${datasetId}`;
}

export function saveLineage(lineage: NotebookLineage): void {
  try {
    window.localStorage.setItem(lineageKey(lineage.datasetId), JSON.stringify(lineage));
  } catch {
    /* storage unavailable — lineage display degrades to absent */
  }
}

export function loadLineage(datasetId: string): NotebookLineage | null {
  try {
    const raw = window.localStorage.getItem(lineageKey(datasetId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Partial<NotebookLineage>;
    if (typeof record.datasetId !== 'string' || !Array.isArray(record.cellHashes)) return null;
    return {
      datasetId: record.datasetId,
      versionNumber: typeof record.versionNumber === 'number' ? record.versionNumber : null,
      cellCount: typeof record.cellCount === 'number' ? record.cellCount : record.cellHashes.length,
      cellHashes: record.cellHashes.filter((hash): hash is string => typeof hash === 'string'),
      metricId: typeof record.metricId === 'string' ? record.metricId : null,
      metricName: typeof record.metricName === 'string' ? record.metricName : null,
      modelId: typeof record.modelId === 'string' ? record.modelId : null,
      savedAt: typeof record.savedAt === 'string' ? record.savedAt : ''
    };
  } catch {
    return null;
  }
}
