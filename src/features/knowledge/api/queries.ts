import { queryOptions } from '@tanstack/react-query';

import {
  getKnowledgeFile,
  getKnowledgeFileContent,
  getKnowledgeFileUsages,
  listKnowledgeFiles,
  listWebSources,
  type KnowledgeList
} from './service';
import type { KnowledgeListParams } from './types';

export const knowledgeKeys = {
  all: ['knowledge'] as const,
  list: (params: KnowledgeListParams) => [...knowledgeKeys.all, 'list', params] as const,
  detail: (fileId: string) => [...knowledgeKeys.all, 'detail', fileId] as const,
  content: (fileId: string) => [...knowledgeKeys.all, 'content', fileId] as const,
  usages: (fileId: string) => [...knowledgeKeys.all, 'usages', fileId] as const,
  webSources: () => [...knowledgeKeys.all, 'web-sources'] as const
};

export const knowledgeListQueryOptions = (params: KnowledgeListParams) =>
  queryOptions({
    queryKey: knowledgeKeys.list(params),
    queryFn: (): Promise<KnowledgeList> => listKnowledgeFiles(params),
    staleTime: 10 * 1000
  });

export const knowledgeDetailQueryOptions = (fileId: string) =>
  queryOptions({
    queryKey: knowledgeKeys.detail(fileId),
    queryFn: () => getKnowledgeFile(fileId),
    staleTime: 10 * 1000
  });

export const knowledgeContentQueryOptions = (fileId: string) =>
  queryOptions({
    queryKey: knowledgeKeys.content(fileId),
    queryFn: () => getKnowledgeFileContent(fileId),
    staleTime: 30 * 1000
  });

export const knowledgeUsagesQueryOptions = (fileId: string) =>
  queryOptions({
    queryKey: knowledgeKeys.usages(fileId),
    queryFn: () => getKnowledgeFileUsages(fileId),
    staleTime: 60 * 1000
  });

export const knowledgeWebSourcesQueryOptions = () =>
  queryOptions({
    queryKey: knowledgeKeys.webSources(),
    // 404-tolerant: older Gateways predate /api/web/sources — the badge
    // and detail row simply stay hidden instead of erroring the page.
    queryFn: () => listWebSources().catch(() => ({ files: [], total: 0 })),
    staleTime: 60 * 1000
  });
