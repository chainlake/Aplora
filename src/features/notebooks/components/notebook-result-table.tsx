'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import type { PreviewResult } from '@/features/data-prep/api/types';

/**
 * Inline query result for a notebook cell — the same bounded result the
 * data-prep dry-run endpoint returns (schema + capped rows + warnings).
 * Execution results render directly below their cell, per the Databricks
 * notebook interaction model.
 */

function columnNames(schema: Array<{ name?: string }>): string[] {
  return schema.map((field, index) => field.name ?? `col_${index + 1}`);
}

export function NotebookResultTable({
  result,
  className
}: {
  result: PreviewResult;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  const columns = columnNames(result.schema);
  const rows = React.useMemo(() => result.rows.slice(0, 25), [result.rows]);

  return (
    <div className={cn('min-w-0', className)}>
      <div className='text-muted-foreground mb-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs'>
        <span>
          {result.row_count.toLocaleString(i18n.language)} {t('notebooks.result.rows')}
        </span>
        {result.truncated && <span>{t('notebooks.result.truncated')}</span>}
        {result.warnings.slice(0, 2).map((warning) => (
          <span key={warning} className='text-destructive'>
            {warning}
          </span>
        ))}
      </div>
      <div className='border-border/60 overflow-x-auto rounded-md border'>
        <table className='w-full text-xs'>
          <thead>
            <tr>
              {columns.map((column) => (
                <th
                  key={column}
                  scope='col'
                  className='border-b border-border/60 bg-muted/40 px-2 py-1 text-left font-medium whitespace-nowrap'
                >
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIndex) => (
              <tr key={rowIndex} className='even:bg-muted/20'>
                {columns.map((column) => (
                  <td key={column} className='font-mono max-w-48 truncate px-2 py-1'>
                    {row[column] === null || row[column] === undefined ? (
                      <span className='text-muted-foreground/70'>∅</span>
                    ) : (
                      String(row[column])
                    )}
                  </td>
                ))}
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td
                  colSpan={Math.max(columns.length, 1)}
                  className='text-muted-foreground px-2 py-3 text-center'
                >
                  {t('notebooks.result.empty')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
