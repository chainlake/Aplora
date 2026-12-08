import type { Meta, StoryObj } from '@storybook/react-vite';
import { useTranslation } from 'react-i18next';
import {
  getCoreRowModel,
  useReactTable,
  type ColumnDef
} from '@tanstack/react-table';
import { DataTable } from '@/components/ui/table/data-table';
import { DataTableSkeleton } from '@/components/ui/table/data-table-skeleton';
import { ErrorState } from '@/components/ui/error-state';
import { Skeleton } from '@/components/ui/skeleton';

type Workspace = { name: string; role: string; updated: string };

const columns: ColumnDef<Workspace>[] = [
  { accessorKey: 'name', header: 'Workspace' },
  { accessorKey: 'role', header: 'Role' },
  { accessorKey: 'updated', header: 'Updated' }
];

const rows: Workspace[] = [
  { name: 'BSC', role: 'Admin', updated: 'Oct 15' },
  { name: 'Atlas', role: 'Member', updated: 'Oct 20' },
  { name: 'Ledger', role: 'Viewer', updated: 'Nov 2' }
];

function PopulatedTable() {
  const table = useReactTable({ data: rows, columns, getCoreRowModel: getCoreRowModel() });
  // Fixed-height flex host: DataTable's scroll region is absolute-inset-0
  // inside a flex column (same contract as PageContainer in the app).
  return (
    <div className='flex h-[420px] flex-col'>
      <DataTable table={table} />
    </div>
  );
}

function EmptyTable() {
  const table = useReactTable({
    data: [] as Workspace[],
    columns,
    getCoreRowModel: getCoreRowModel()
  });
  return (
    <div className='flex h-[420px] flex-col'>
      <DataTable table={table} />
    </div>
  );
}

const meta: Meta = {
  title: 'Data Display/Data Table'
};

export default meta;

export const Populated: StoryObj = { render: () => <PopulatedTable /> };
export const Empty: StoryObj = { render: () => <EmptyTable /> };
export const Loading: StoryObj = { render: () => <DataTableSkeleton columnCount={3} /> };
export const SkeletonBlock: StoryObj = {
  render: () => (
    <div className='flex flex-col gap-2'>
      <Skeleton className='h-6 w-40' />
      <Skeleton className='h-4 w-72' />
      <Skeleton className='h-24 w-full' />
    </div>
  )
};
export const ErrorStateFull: StoryObj = {
  render: function ErrorStory() {
    const { t } = useTranslation();
    return (
      <ErrorState
        error={new Error('request timed out')}
        title={t('common.errorTitle')}
        description={t('common.errorDescription')}
        onRetry={() => undefined}
      />
    );
  }
};
export const ErrorStateCompact: StoryObj = {
  render: function ErrorCompactStory() {
    const { t } = useTranslation();
    return (
      <ErrorState
        compact
        error={new Error('request timed out')}
        title={t('common.errorTitle')}
        description={t('common.errorDescription')}
        onRetry={() => undefined}
      />
    );
  }
};
