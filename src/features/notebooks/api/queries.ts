'use client';

import { useMutation, useQuery, useQueryClient, type UseQueryOptions } from '@tanstack/react-query';

import type { CreateNotebookInput, Notebook, UpdateNotebookInput } from './types';
import {
  createNotebook,
  deleteNotebook,
  getNotebook,
  listNotebooks,
  updateNotebook
} from './service';

export const notebookKeys = {
  all: ['notebooks'] as const,
  list: (q?: string) => [...notebookKeys.all, 'list', q ?? ''] as const,
  detail: (id: string) => [...notebookKeys.all, 'detail', id] as const
};

export function notebooksQueryOptions(q?: string): UseQueryOptions<Notebook[]> {
  return {
    queryKey: notebookKeys.list(q),
    queryFn: () => listNotebooks(q)
  };
}

export function notebookQueryOptions(notebookId: string): UseQueryOptions<Notebook> {
  return {
    queryKey: notebookKeys.detail(notebookId),
    queryFn: () => getNotebook(notebookId)
  };
}

export function useCreateNotebook() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateNotebookInput) => createNotebook(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: notebookKeys.all });
    }
  });
}

export function useUpdateNotebook(notebookId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateNotebookInput) => updateNotebook(notebookId, input),
    onSuccess: (notebook) => {
      queryClient.setQueryData(notebookKeys.detail(notebookId), notebook);
      void queryClient.invalidateQueries({ queryKey: notebookKeys.list() });
    }
  });
}

export function useDeleteNotebook() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (notebookId: string) => deleteNotebook(notebookId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: notebookKeys.all });
    }
  });
}
