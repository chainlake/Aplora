'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { ErrorState } from '@/components/ui/error-state';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import { cn } from '@/lib/utils';

import { SqlEditor } from '@/features/sql-editor/components/sql-editor';
import type { ExplorerConnection, ExplorerDatabaseNode } from '@/features/sql-editor/api/types';
import type { CellRunState } from '../lib/use-notebook-run';
import type { NotebookCell, NotebookCellKind } from '../api/types';
import { NotebookResultTable } from './notebook-result-table';

/**
 * Notebook cells (Databricks-style vertical stack, MotherDuck-style clean
 * SQL editing). Each cell owns its execution area; results render directly
 * below the code. Reuses the SQL editor component retired from the legacy
 * SQL Editor page (syntax highlighting + completion), so no second editor
 * implementation is introduced.
 */

const MARKDOWN_PROSE_CLASS =
  'max-w-none text-sm leading-relaxed [&_h1]:text-base [&_h1]:font-semibold [&_h2]:text-sm [&_h2]:font-semibold [&_h3]:text-sm [&_h3]:font-medium [&_p]:my-1 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:font-mono [&_code]:text-xs [&_pre]:bg-muted [&_pre]:rounded-md [&_pre]:p-2 [&_pre]:overflow-x-auto';

function CellStatusChip({ run, kind }: { run: CellRunState; kind: NotebookCellKind }) {
  const { t } = useTranslation();
  if (run.status === 'running') {
    return (
      <Badge variant='secondary' className='gap-1'>
        {t('notebooks.cell.running')}
      </Badge>
    );
  }
  if (kind === 'validation' && run.status === 'success') {
    return run.passed ? (
      <Badge className='gap-1'>
        <Icons.circleCheck className='size-3' />
        {t('notebooks.cell.validationPassed')}
      </Badge>
    ) : (
      <Badge variant='destructive' className='gap-1'>
        <Icons.warning className='size-3' />
        {t('notebooks.cell.validationFailed')}
      </Badge>
    );
  }
  if (run.status === 'success') {
    return (
      <Badge variant='secondary' className='gap-1'>
        <Icons.circleCheck className='size-3' />
        {t('notebooks.cell.done')}
      </Badge>
    );
  }
  if (run.status === 'error') {
    return (
      <Badge variant='destructive' className='gap-1'>
        {t('notebooks.cell.failed')}
      </Badge>
    );
  }
  return null;
}

/**
 * Per-cell execution target (Databricks-style). `null` runs against the
 * notebook's pipeline sources (DuckDB dry-run); a connection id routes the
 * cell to that external data connection. Persisted on the cell document.
 */
export function CellConnectionSelect({
  connections,
  value,
  disabled,
  onChange
}: {
  connections: ExplorerConnection[];
  value: string | null;
  disabled: boolean;
  onChange: (connectionId: string | null) => void;
}) {
  const { t } = useTranslation();
  // The label is rendered explicitly instead of <SelectValue />: the item
  // list mounts in a portal only while open, so the value component would
  // fall back to the raw id ("dc-1") on first paint.
  const displayLabel =
    value === null
      ? t('notebooks.cell.connectionSources')
      : (connections.find((connection) => connection.id === value)?.name ?? value);
  return (
    <Select
      value={value ?? 'sources'}
      onValueChange={(next) => onChange(next === 'sources' ? null : next)}
      disabled={disabled}
    >
      <SelectTrigger
        className='h-7 max-w-44 gap-1.5 text-xs'
        aria-label={t('notebooks.cell.connectionLabel')}
      >
        <Icons.database className='size-3.5 shrink-0' />
        <span className='truncate'>{displayLabel}</span>
      </SelectTrigger>
      <SelectContent align='end'>
        <SelectItem value='sources'>{t('notebooks.cell.connectionSources')}</SelectItem>
        {connections.map((connection) => (
          <SelectItem key={connection.id} value={connection.id}>
            {connection.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function SqlCellView({
  cell,
  index,
  run,
  isRunning,
  databases,
  databasesLoading,
  workspaceId,
  connections,
  connectionId,
  onConnectionChange,
  onChange,
  onRun,
  onAskAgent,
  onDelete,
  onDuplicate,
  onMove,
  canDelete
}: {
  cell: NotebookCell;
  index: number;
  run: CellRunState;
  isRunning: boolean;
  databases: ExplorerDatabaseNode[];
  databasesLoading: boolean;
  workspaceId: string;
  connections: ExplorerConnection[];
  connectionId: string | null;
  onConnectionChange: (connectionId: string | null) => void;
  onChange: (content: string) => void;
  onRun: () => void;
  onAskAgent?: (sql: string, action: 'ask' | 'explain' | 'optimize' | 'fix') => void;
  onDelete: () => void;
  onDuplicate?: () => void;
  onMove?: (direction: -1 | 1) => void;
  canDelete: boolean;
}) {
  const { t } = useTranslation();
  const [collapsed, setCollapsed] = React.useState(false);
  const [focusRequest, setFocusRequest] = React.useState(0);

  return (
    <div className='group border-border/50 focus-within:border-border rounded-lg border transition-colors'>
      <div className='flex items-center gap-2 px-3 pt-2 pb-1'>
        <Button
          size='sm'
          variant='ghost'
          className='h-7 gap-1.5 px-2 text-xs'
          disabled={isRunning || !cell.content.trim()}
          onClick={onRun}
          aria-busy={run.status === 'running'}
        >
          <Icons.play className='size-3' />
          {run.status === 'running' ? t('notebooks.cell.running') : t('notebooks.cell.runCell')}
        </Button>
        <CellStatusChip run={run} kind={cell.kind} />
        {run.status === 'success' && run.elapsedMs !== null && (
          <span className='text-muted-foreground text-xs tabular-nums'>
            {(run.elapsedMs / 1000).toFixed(1)}s
          </span>
        )}
        <span className='flex-1' />
        <CellConnectionSelect
          connections={connections}
          value={connectionId}
          disabled={isRunning}
          onChange={onConnectionChange}
        />
        {onMove && (
          <>
            <Button
              size='sm'
              variant='ghost'
              className='h-7 px-2'
              disabled={isRunning}
              onClick={() => onMove(-1)}
              aria-label={t('notebooks.cell.moveUp')}
            >
              <Icons.chevronUp className='size-3.5' />
            </Button>
            <Button
              size='sm'
              variant='ghost'
              className='h-7 px-2'
              disabled={isRunning}
              onClick={() => onMove(1)}
              aria-label={t('notebooks.cell.moveDown')}
            >
              <Icons.chevronDown className='size-3.5' />
            </Button>
          </>
        )}
        {onDuplicate && (
          <Button
            size='sm'
            variant='ghost'
            className='h-7 px-2'
            disabled={isRunning}
            onClick={onDuplicate}
            aria-label={t('notebooks.cell.duplicate')}
          >
            <Icons.copy className='size-3.5' />
          </Button>
        )}
        <Button
          size='sm'
          variant='ghost'
          className='h-7 px-2'
          onClick={() => setCollapsed((v) => !v)}
          aria-label={collapsed ? t('notebooks.cell.expand') : t('notebooks.cell.collapse')}
        >
          {collapsed ? (
            <Icons.chevronDown className='size-3.5' />
          ) : (
            <Icons.chevronUp className='size-3.5' />
          )}
        </Button>
        <Button
          size='sm'
          variant='ghost'
          className='h-7 px-2'
          disabled={!canDelete || isRunning}
          onClick={onDelete}
          aria-label={t('notebooks.cell.deleteCell')}
        >
          <Icons.trash className='size-3.5' />
        </Button>
      </div>
      {!collapsed && (
        <div className='px-3 pb-2'>
          <SqlEditor
            value={cell.content}
            databases={databases}
            workspaceId={workspaceId}
            connectionId={connectionId}
            disabled={isRunning}
            focusRequest={focusRequest}
            onChange={onChange}
            onRun={onRun}
            onAskAgent={onAskAgent}
          />
        </div>
      )}
      {!collapsed && run.status === 'error' && run.error && (
        <div className='mx-3 mb-3'>
          <ErrorState
            compact
            error={run.error}
            title={t('notebooks.cell.executionFailed')}
            onRetry={onRun}
            retryLabel={t('notebooks.cell.retry')}
          />
        </div>
      )}
      {!collapsed && run.status === 'success' && run.result && (
        <div className='mx-3 mb-3'>
          <NotebookResultTable result={run.result} />
        </div>
      )}
      {collapsed && (
        <div className='sr-only'>{t('notebooks.cell.collapsedHint', { index: index + 1 })}</div>
      )}
    </div>
  );
}

export function ValidationCellView({
  cell,
  index,
  run,
  isRunning,
  databases,
  workspaceId,
  connections,
  connectionId,
  onConnectionChange,
  onChange,
  onRun,
  onDelete,
  canDelete
}: {
  cell: NotebookCell;
  index: number;
  run: CellRunState;
  isRunning: boolean;
  databases: ExplorerDatabaseNode[];
  workspaceId: string;
  connections: ExplorerConnection[];
  connectionId: string | null;
  onConnectionChange: (connectionId: string | null) => void;
  onChange: (content: string) => void;
  onRun: () => void;
  onDelete: () => void;
  canDelete: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className='border-border/50 focus-within:border-border rounded-lg border transition-colors'>
      <div className='flex items-center gap-2 px-3 pt-2 pb-1'>
        <Button
          size='sm'
          variant='ghost'
          className='h-7 gap-1.5 px-2 text-xs'
          disabled={isRunning || !cell.content.trim()}
          onClick={onRun}
          aria-busy={run.status === 'running'}
        >
          <Icons.play className='size-3' />
          {run.status === 'running' ? t('notebooks.cell.running') : t('notebooks.cell.runCell')}
        </Button>
        <Badge variant='outline' className='gap-1'>
          <Icons.shieldCheck className='size-3' />
          {t('notebooks.cell.validation')}
        </Badge>
        <CellStatusChip run={run} kind={cell.kind} />
        {run.status === 'success' && run.elapsedMs !== null && (
          <span className='text-muted-foreground text-xs tabular-nums'>
            {(run.elapsedMs / 1000).toFixed(1)}s
          </span>
        )}
        <span className='flex-1' />
        <CellConnectionSelect
          connections={connections}
          value={connectionId}
          disabled={isRunning}
          onChange={onConnectionChange}
        />
        <Button
          size='sm'
          variant='ghost'
          className='h-7 px-2'
          disabled={!canDelete || isRunning}
          onClick={onDelete}
          aria-label={t('notebooks.cell.deleteCell')}
        >
          <Icons.trash className='size-3.5' />
        </Button>
      </div>
      <div className='text-muted-foreground px-3 pb-2 text-xs'>
        {t('notebooks.cell.validationHint')}
      </div>
      <div className='px-3 pb-2'>
        <SqlEditor
          value={cell.content}
          databases={databases}
          workspaceId={workspaceId}
          connectionId={connectionId}
          disabled={isRunning}
          focusRequest={index}
          onChange={onChange}
          onRun={onRun}
        />
      </div>
      {run.status === 'error' && run.error && (
        <div className='mx-3 mb-3'>
          <ErrorState
            compact
            error={run.error}
            title={t('notebooks.cell.executionFailed')}
            onRetry={onRun}
            retryLabel={t('notebooks.cell.retry')}
          />
        </div>
      )}
      {run.status === 'success' && run.result && run.result.rows.length > 0 && (
        <div className='mx-3 mb-3'>
          <NotebookResultTable result={run.result} />
        </div>
      )}
    </div>
  );
}

export function MarkdownCellView({
  cell,
  index,
  onChange,
  onDelete,
  canDelete
}: {
  cell: NotebookCell;
  index: number;
  onChange: (content: string) => void;
  onDelete: () => void;
  canDelete: boolean;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = React.useState(cell.content.trim().length === 0);
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);

  React.useEffect(() => {
    if (editing) textareaRef.current?.focus();
  }, [editing]);

  return (
    <div className='group border-transparent hover:border-border/50 focus-within:border-border rounded-lg border transition-colors'>
      <div className='flex items-center gap-2 px-3 py-1'>
        <span className='text-muted-foreground font-mono text-xs'>[{index + 1}]</span>
        <Badge variant='outline' className='gap-1'>
          <Icons.post className='size-3' />
          {t('notebooks.cell.markdown')}
        </Badge>
        <span className='flex-1' />
        <Button
          size='sm'
          variant='ghost'
          className='h-7 px-2 text-xs'
          onClick={() => setEditing((v) => !v)}
        >
          {editing ? t('notebooks.cell.done') : t('notebooks.cell.edit')}
        </Button>
        <Button
          size='sm'
          variant='ghost'
          className='h-7 px-2 opacity-0 group-hover:opacity-100'
          disabled={!canDelete}
          onClick={onDelete}
          aria-label={t('notebooks.cell.deleteCell')}
        >
          <Icons.trash className='size-3.5' />
        </Button>
      </div>
      <div className='px-3 pb-2'>
        {editing ? (
          <textarea
            ref={textareaRef}
            value={cell.content}
            onChange={(event) => onChange(event.target.value)}
            onBlur={() => setEditing(false)}
            spellCheck={false}
            rows={Math.min(12, Math.max(3, cell.content.split('\n').length + 1))}
            className='border-input bg-card font-mono min-h-16 w-full rounded-md border p-3 text-xs'
            aria-label={t('notebooks.cell.markdownLabel', { index: index + 1 })}
          />
        ) : (
          <button
            type='button'
            className={cn(
              'w-full cursor-text rounded-md px-1 py-1 text-left',
              cell.content.trim() && 'hover:bg-muted/30'
            )}
            onClick={() => setEditing(true)}
            aria-label={t('notebooks.cell.edit')}
          >
            <div className={MARKDOWN_PROSE_CLASS}>
              {cell.content.trim() ? (
                <ReactMarkdown>{cell.content}</ReactMarkdown>
              ) : (
                <span className='text-muted-foreground text-xs'>
                  {t('notebooks.cell.emptyMarkdown')}
                </span>
              )}
            </div>
          </button>
        )}
      </div>
    </div>
  );
}

export function OutputCellView({
  cell,
  index,
  onChange,
  onDelete,
  canDelete
}: {
  cell: NotebookCell;
  index: number;
  onChange: (content: string) => void;
  onDelete: () => void;
  canDelete: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className='border-primary/30 bg-primary/5 rounded-lg border'>
      <div className='flex items-center gap-2 px-3 py-1'>
        <span className='text-muted-foreground font-mono text-xs'>[{index + 1}]</span>
        <Badge variant='outline' className='gap-1'>
          <Icons.database className='size-3' />
          {t('notebooks.cell.output')}
        </Badge>
        <span className='flex-1' />
        <Button
          size='sm'
          variant='ghost'
          className='h-7 px-2'
          disabled={!canDelete}
          onClick={onDelete}
          aria-label={t('notebooks.cell.deleteCell')}
        >
          <Icons.trash className='size-3.5' />
        </Button>
      </div>
      <div className='px-3 pb-3'>
        <textarea
          value={cell.content}
          onChange={(event) => onChange(event.target.value)}
          spellCheck={false}
          rows={Math.min(8, Math.max(2, cell.content.split('\n').length + 1))}
          placeholder={t('notebooks.cell.outputPlaceholder')}
          className='border-input bg-card min-h-14 w-full rounded-md border p-3 text-xs'
          aria-label={t('notebooks.cell.outputLabel', { index: index + 1 })}
        />
      </div>
    </div>
  );
}
