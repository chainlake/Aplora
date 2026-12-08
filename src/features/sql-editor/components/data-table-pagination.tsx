'use client';

import { useTranslation } from 'react-i18next';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';

const DEFAULT_PAGE_SIZE_OPTIONS = [10, 20, 30, 50, 100];

interface DataTablePaginationProps {
  page: number;
  pageSize: number;
  totalPages: number;
  pageSizeOptions?: number[];
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
  children?: React.ReactNode;
}

export function DataTablePagination({
  page,
  pageSize,
  totalPages,
  pageSizeOptions = DEFAULT_PAGE_SIZE_OPTIONS,
  onPageChange,
  onPageSizeChange,
  children
}: DataTablePaginationProps) {
  const { t } = useTranslation();
  return (
    <div className='flex items-center justify-between gap-2 border-t bg-card px-3 h-[45px]'>
      <div className='flex items-center gap-2'>
        <span className='text-muted-foreground text-xs'>{t('sqlEditor.rowsPerPage')}</span>
        <Select
          value={String(pageSize)}
          onValueChange={(value) => {
            onPageSizeChange(Number(value));
          }}
        >
          <SelectTrigger size='sm' className='w-18 text-xs'>
            <SelectValue />
          </SelectTrigger>
          <SelectContent side='top'>
            {pageSizeOptions.map((size) => (
              <SelectItem key={size} value={String(size)}>
                {size}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className='flex flex-1 items-center justify-center gap-4 text-xs tabular-nums'>
        {children}
      </div>
      <div className='flex items-center gap-2'>
        <span className='text-muted-foreground text-xs'>
          {t('sqlEditor.pageOf', { page, total: totalPages })}
        </span>
        <div className='flex gap-1'>
          <Button
            size='icon'
            variant='outline'
            className='hidden size-7 lg:inline-flex'
            onClick={() => onPageChange(1)}
            disabled={page === 1}
            aria-label={t('sqlEditor.firstPage')}
          >
            <Icons.chevronsLeft />
          </Button>
          <Button
            size='icon'
            variant='outline'
            className='size-7'
            onClick={() => onPageChange(page - 1)}
            disabled={page === 1}
            aria-label={t('sqlEditor.previousPage')}
          >
            <Icons.chevronLeft />
          </Button>
          <Button
            size='icon'
            variant='outline'
            className='size-7'
            onClick={() => onPageChange(page + 1)}
            disabled={page === totalPages}
            aria-label={t('sqlEditor.nextPage')}
          >
            <Icons.chevronRight />
          </Button>
          <Button
            size='icon'
            variant='outline'
            className='hidden size-7 lg:inline-flex'
            onClick={() => onPageChange(totalPages)}
            disabled={page === totalPages}
            aria-label={t('sqlEditor.lastPage')}
          >
            <Icons.chevronsRight />
          </Button>
        </div>
      </div>
    </div>
  );
}
