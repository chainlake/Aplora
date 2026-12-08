import { queryOptions } from '@tanstack/react-query';

import {
  getModel,
  getModelDependents,
  inspectSlayerModel,
  listMetrics,
  listModels,
  listRelationships
} from './service';

export const modelKeys = {
  all: ['models'] as const,
  list: () => [...modelKeys.all, 'list'] as const,
  detail: (id: string) => [...modelKeys.all, 'detail', id] as const,
  dependents: (id: string) => [...modelKeys.all, 'dependents', id] as const
};

export const metricKeys = {
  all: ['metrics'] as const,
  /** Org-wide metric list (used by the Models listing to count by model). */
  list: () => [...metricKeys.all, 'list'] as const,
  /** Metrics filtered to a single model (the Metrics tab). */
  byModel: (modelId: string) => [...metricKeys.all, 'byModel', modelId] as const,
  detail: (id: string) => [...metricKeys.all, 'detail', id] as const
};

/** All visible models in the current org. */
export const modelsQueryOptions = () =>
  queryOptions({
    queryKey: modelKeys.list(),
    queryFn: () => listModels(),
    staleTime: 30_000
  });

export const modelQueryOptions = (id: string) =>
  queryOptions({
    queryKey: modelKeys.detail(id),
    queryFn: () => getModel(id),
    enabled: Boolean(id),
    staleTime: 30_000
  });

export const modelDependentsQueryOptions = (id: string) =>
  queryOptions({
    queryKey: modelKeys.dependents(id),
    queryFn: () => getModelDependents(id),
    enabled: Boolean(id),
    staleTime: 30_000
  });

/**
 * Org-wide metric list. Used by the Models listing page to derive per-model
 * counts with a single request (rather than one filtered call per model row).
 */
export const metricsQueryOptions = () =>
  queryOptions({
    queryKey: metricKeys.list(),
    queryFn: () => listMetrics(),
    staleTime: 30_000
  });

/** Metrics for a single model — server-filtered via `GET /api/metrics?modelId=`. */
export const modelMetricsQueryOptions = (modelId: string) =>
  queryOptions({
    queryKey: metricKeys.byModel(modelId),
    queryFn: () => listMetrics(modelId),
    enabled: Boolean(modelId),
    staleTime: 30_000
  });

export const relationshipKeys = {
  all: ['relationships'] as const,
  /** Org-wide relationship list (canvas). */
  list: () => [...relationshipKeys.all, 'list'] as const,
  /** Relationships incident to one model (model-detail tab). */
  byModel: (modelId: string) => [...relationshipKeys.all, 'byModel', modelId] as const,
  detail: (id: string) => [...relationshipKeys.all, 'detail', id] as const
};

/** Every visible relationship (both endpoints visible). */
export const relationshipsQueryOptions = () =>
  queryOptions({
    queryKey: relationshipKeys.list(),
    queryFn: () => listRelationships(),
    staleTime: 30_000
  });

/** Relationships incident to one model. */
export const modelRelationshipsQueryOptions = (modelId: string) =>
  queryOptions({
    queryKey: relationshipKeys.byModel(modelId),
    queryFn: () => listRelationships(modelId),
    enabled: Boolean(modelId),
    staleTime: 30_000
  });

export const slayerKeys = {
  all: ['slayer'] as const,
  inspect: (modelId: string) => [...slayerKeys.all, 'inspect', modelId] as const
};

/** Converted SlayerModel document for a model (DB-served, no sidecar round trip). */
export const slayerInspectQueryOptions = (modelId: string) =>
  queryOptions({
    queryKey: slayerKeys.inspect(modelId),
    queryFn: () => inspectSlayerModel(modelId),
    enabled: Boolean(modelId),
    staleTime: 30_000
  });
