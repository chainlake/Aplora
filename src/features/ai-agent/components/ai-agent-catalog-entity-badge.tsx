'use client';

import { useTranslation } from 'react-i18next';
import { useMetadataSidebarStore, type MetadataSubTab } from '@/lib/metadata-sidebar-store';

export type CatalogEntityBadgeProps =
  | {
      workspaceId: string;
      database: string;
      table: string;
      initialTab?: MetadataSubTab;
    }
  | {
      workspaceId: string;
      database: string;
      table?: never;
      initialTab?: MetadataSubTab;
    };

export function CatalogEntityBadge({
  workspaceId,
  database,
  table,
  initialTab = 'overview'
}: CatalogEntityBadgeProps) {
  const { t } = useTranslation();
  const label = table ? `${database}.${table}` : database;

  return (
    <button
      type='button'
      aria-label={t('agent.viewMetadata', { label })}
      className='bg-primary/10 text-primary-strong hover:bg-primary/15 hover:underline inline-flex min-w-0 shrink-0 cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 text-xs leading-4 transition-colors'
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        useMetadataSidebarStore
          .getState()
          .openEntity(table ? { database, table } : { database }, initialTab);
      }}
    >
      <span className='truncate'>{label}</span>
    </button>
  );
}
