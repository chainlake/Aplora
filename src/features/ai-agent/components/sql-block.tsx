'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useRouter } from '@/spa/router';

import { Button } from '@/components/ui/button';
import { Icons } from '@/components/icons';
import { highlightSqlText } from '@/features/sql-editor/components/sql-highlight';
import { resolveDialect } from '@/features/sql-editor/dialects';
import { createNotebook } from '@/features/notebooks/api/service';
import { createCell } from '@/features/notebooks/lib/notebook-compile';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { GroundingSection } from './grounding-card';

/**
 * Frozen SQL viewer for run_select_query / run_query trace rows: formatted
 * code block with Copy + "Open in Notebook" actions. The legacy SQL Editor
 * is retired — the Notebook workspace is the SQL surface, so opening this
 * SQL creates a seeded notebook document and navigates to its stable URL.
 * `workspaceId` is optional — without it (e.g. the docked panel outside
 * InlineTraceContext) the notebook button hides and Copy remains.
 */
export function SqlBlock({
  sql,
  queryId,
  workspaceId
}: {
  sql: string;
  queryId?: string | null;
  workspaceId?: string | null;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const routes = useWorkspaceRoutes();
  const [copied, setCopied] = React.useState(false);
  const [creating, setCreating] = React.useState(false);

  async function openInNotebook() {
    if (!workspaceId || creating) return;
    setCreating(true);
    try {
      const notebook = await createNotebook({
        title: t('agent.notebookFromSqlTitle'),
        cells: [createCell('sql', sql)]
      });
      router.push(routes?.notebook(notebook.id) ?? '');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('notebooks.createFailed'));
    } finally {
      setCreating(false);
    }
  }

  // Same tokenizer the explorer configures per dialect; without connection
  // info we fall back to ANSI (keyword sets overlap heavily across engines).
  const highlighted = React.useMemo(() => highlightSqlText(sql, resolveDialect('ansi')), [sql]);

  async function copySql() {
    try {
      await navigator.clipboard.writeText(sql);
    } catch {
      const area = document.createElement('textarea');
      area.value = sql;
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      document.body.removeChild(area);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className='mt-2 min-w-0'>
      <div className='rounded-lg bg-muted/40'>
        <pre className='max-h-40 overflow-auto p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap'>
          {/* Highlight spans come pre-escaped from highlightSqlText. */}
          <code dangerouslySetInnerHTML={{ __html: highlighted }} className='aui-sql-code' />
        </pre>
      </div>
      <div className='mt-1 flex items-center gap-1'>
        <Button
          type='button'
          size='sm'
          variant='ghost'
          className='h-7 gap-1.5 px-2 text-xs'
          onClick={() => void copySql()}
        >
          {copied ? (
            <Icons.check data-icon='inline-start' />
          ) : (
            <Icons.copy data-icon='inline-start' />
          )}
          {/* The check lives in the icon; the label stays plain text so it
              never renders twice (the old copiedWithCheck string carries its
              own ✓). */}
          {copied ? t('agent.copied') : t('agent.copySql')}
        </Button>
        {workspaceId ? (
          <Button
            type='button'
            size='sm'
            variant='ghost'
            className='h-7 gap-1.5 px-2 text-xs'
            onClick={() => void openInNotebook()}
            aria-busy={creating}
          >
            <Icons.table data-icon='inline-start' />
            {t('agent.openInNotebook')}
          </Button>
        ) : null}
      </div>
      {workspaceId ? <GroundingSection sql={sql} workspaceId={workspaceId} /> : null}
    </div>
  );
}
