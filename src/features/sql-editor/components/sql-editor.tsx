'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import type { ExplorerDatabaseNode, ExplorerIntellisense } from '../api/types';
import {
  getExplorerIntellisense,
  getExplorerTableDetails,
  getExplorerTables
} from '../api/service';
import { isViewType } from './explorer-type-icon';
import { resolveDialect } from '../dialects';
import type { DialectDefinition } from '../dialects/types';

interface Suggestion {
  label: string;
  detail: string;
  insertText: string;
}

interface CompletionPosition {
  left: number;
  top: number;
}

interface SelectionToolbarPosition {
  left: number;
  top: number;
  sql: string;
}

/**
 * A `<db>.<table>` reference extracted from a FROM / JOIN clause.
 * Used by the column-autocomplete path to discover which tables the user
 * is selecting from so the editor can offer their columns. The line /
 * column of the source keyword used to be carried here too so the gutter
 * warning chip could pin itself to a row, but the cross-db popover was
 * removed -- the run-time error banner already names the offending
 * database and lets the user switch data sources from the toolbar -- so
 * the source position is no longer useful.
 */
interface ReferencedTable {
  database: string;
  table: string;
}

interface SqlEditorProps {
  value: string;
  databases: ExplorerDatabaseNode[];
  workspaceId?: string;
  dbType?: string;
  disabled?: boolean;
  focusRequest: number;
  /** Bumped alongside focusRequest to land the caret at the end (starter queries). */
  caretToEndRequest?: number;
  /**
   * Owning data source id for the current tab. Threaded into the
   * column-autocomplete fetch so `getExplorerTableDetails` hits
   * the right data source. Optional -- `null` / `undefined`
   * preserves the legacy `getDefaultConnection` behavior used by
   * the AI Agent tools and other pre-multi-connection callers.
   */
  connectionId?: string | null;
  onChange: (value: string) => void;
  onRun: () => void;
  onSelectionChange?: (selectedText: string) => void;
  onFormat?: () => void;
  onAskAgent?: (sql: string, action: 'ask' | 'explain' | 'optimize' | 'fix') => void;
  error?: string | null;
}

const MAX_SUGGESTIONS = 8;
const SQL_EDITOR_FONT_FAMILY =
  '"JetBrains Mono", "Fira Code", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
const SQL_EDITOR_TEXT_STYLE = {
  fontFamily: SQL_EDITOR_FONT_FAMILY,
  fontSize: '13px',
  lineHeight: 1.65
} as const;

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function highlightSql(value: string, dialect: DialectDefinition): string {
  const escaped = escapeHtml(value);
  const keywordSet = new Set(dialect.tokenCategories.keywords.map((k) => k.toUpperCase()));
  const typeSet = new Set(dialect.tokenCategories.types.map((t) => t.toUpperCase()));
  const funcSet = new Set(dialect.tokenCategories.functions.map((f) => f.toUpperCase()));

  // Build keyword alternation from dialect token categories
  const keywordPattern = [...keywordSet]
    .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .toSorted((a, b) => b.length - a.length)
    .join('|');

  return escaped.replace(
    new RegExp(
      `(--[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)|('(?:''|[^'])*')|(\\b\\d+(?:\\.\\d+)?\\b)|(\\b([A-Za-z_][A-Za-z0-9_]*)\\.([A-Za-z_][A-Za-z0-9_]*)\\b)|\\b(${keywordPattern})\\b`,
      'gi'
    ),
    (
      match,
      comment: string,
      string: string,
      number: string,
      _qualifiedName: string,
      database: string,
      table: string,
      keyword: string
    ) => {
      if (comment) return `<span class="text-muted-foreground">${match}</span>`;
      if (string) return `<span class="text-amber-600 dark:text-amber-300">${match}</span>`;
      if (number) return `<span class="text-emerald-600 dark:text-emerald-300">${match}</span>`;
      if (database && table) {
        return `<span class="text-fuchsia-700 dark:text-fuchsia-300">${database}</span>.<span class="text-amber-700 dark:text-amber-300">${table}</span>`;
      }
      if (keyword) {
        const upper = keyword.toUpperCase();
        if (typeSet.has(upper))
          return `<span class="text-teal-600 dark:text-teal-300">${match}</span>`;
        if (funcSet.has(upper))
          return `<span class="text-yellow-600 dark:text-yellow-300">${match}</span>`;
        return `<span class="text-violet-700 dark:text-violet-300">${match}</span>`;
      }
      return match;
    }
  );
}

function findWordStart(value: string, cursor: number): number {
  let start = cursor;
  while (start > 0 && /[A-Za-z0-9_.]/.test(value[start - 1])) start -= 1;
  return start;
}

function referencedTables(query: string): ReferencedTable[] {
  // Strip line comments and string literals so identifiers inside them
  // (e.g. `SELECT 'FROM foo.bar'`) don't get mistaken for table refs.
  const sanitized = query.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
  const matches = sanitized.matchAll(/\b(?:FROM|JOIN)\s+([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)/gi);
  return [...matches].map((match) => ({ database: match[1], table: match[2] }));
}

function latestClause(query: string): string | null {
  const matches = [
    ...query.matchAll(/\b(SELECT|FROM|JOIN|WHERE|ON|HAVING|GROUP\s+BY|ORDER\s+BY|PREWHERE)\b/gi)
  ];
  return matches.at(-1)?.[1].toUpperCase() ?? null;
}

function uniqueSuggestions(suggestions: Suggestion[]): Suggestion[] {
  const seen = new Set<string>();
  return suggestions.filter((suggestion) => {
    if (seen.has(suggestion.insertText)) return false;
    seen.add(suggestion.insertText);
    return true;
  });
}

function getKeywordSuggestions(
  dialect: DialectDefinition,
  intellisense: ExplorerIntellisense | null
): Suggestion[] {
  return [...dialect.keywords, ...(intellisense?.keywords ?? [])].map((keyword) => ({
    label: keyword,
    detail: 'Keyword',
    insertText: keyword
  }));
}

function getTypeSuggestions(dialect: DialectDefinition): Suggestion[] {
  return dialect.dataTypes.map((dt) => ({
    label: dt.name,
    detail: dt.description || 'Data Type',
    insertText: dt.name
  }));
}

function getSnippetSuggestions(dialect: DialectDefinition): Suggestion[] {
  return dialect.snippets.map((s) => ({
    label: s.label,
    detail: s.detail,
    insertText: s.insertText
  }));
}

export function SqlEditor({
  value,
  databases,
  workspaceId,
  dbType,
  disabled,
  focusRequest,
  caretToEndRequest,
  connectionId,
  onChange,
  onRun,
  onSelectionChange,
  onFormat,
  onAskAgent,
  error
}: SqlEditorProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const highlightRef = useRef<HTMLPreElement>(null);
  const lineNumbersRef = useRef<HTMLPreElement>(null);
  const columnCacheRef = useRef(new Map<string, Suggestion[]>());
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [suggestionIndex, setSuggestionIndex] = useState(0);
  const [replaceStart, setReplaceStart] = useState(0);
  const [suggestionWidth, setSuggestionWidth] = useState(320);
  const [completionPosition, setCompletionPosition] = useState<CompletionPosition>({
    left: 12,
    top: 32
  });
  const [intellisense, setIntellisense] = useState<ExplorerIntellisense | null>(null);
  const [selectionToolbar, setSelectionToolbar] = useState<SelectionToolbarPosition | null>(null);
  const { t } = useTranslation();
  const suggestionRequestIdRef = useRef(0);
  const dialect = resolveDialect(dbType || 'clickhouse');
  const lineNumbers = Array.from(
    { length: Math.max(1, value.split('\n').length) },
    (_, index) => index + 1
  ).join('\n');

  useEffect(() => {
    if (!workspaceId) return;
    void getExplorerIntellisense()
      .then(setIntellisense)
      .catch(() => undefined);
  }, [workspaceId]);

  useEffect(() => {
    if (!focusRequest || disabled) return;

    const frame = requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      if (caretToEndRequest) {
        const end = textarea.value.length;
        textarea.setSelectionRange(end, end);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [disabled, focusRequest, caretToEndRequest]);

  // Sidebar table insertion (hover action, double-click) + drag-drop:
  // inserts at the cursor without touching the undo-safe onChange path
  // differently than typing (same onChange call, so history stays sane).
  useEffect(() => {
    const insertText = (text: string) => {
      const textarea = textareaRef.current;
      if (!textarea || disabled) return;
      const start = textarea.selectionStart ?? textarea.value.length;
      const end = textarea.selectionEnd ?? start;
      const next = `${textarea.value.slice(0, start)}${text}${textarea.value.slice(end)}`;
      onChange(next);
      requestAnimationFrame(() => {
        textarea.focus();
        const cursor = start + text.length;
        textarea.setSelectionRange(cursor, cursor);
      });
    };
    const onInsertEvent = (event: Event) => {
      const text = (event as CustomEvent<{ text?: unknown }>).detail?.text;
      if (typeof text === 'string' && text) insertText(text);
    };
    window.addEventListener('sqleditor:insert-table', onInsertEvent);
    return () => window.removeEventListener('sqleditor:insert-table', onInsertEvent);
  }, [disabled, onChange]);

  async function getColumns(
    database: string,
    table: string,
    qualified = false
  ): Promise<Suggestion[]> {
    const cacheKey = `${database}.${table}`;
    let columns = columnCacheRef.current.get(cacheKey);
    if (!columns) {
      try {
        const details = workspaceId
          ? await getExplorerTableDetails(database, table, undefined, connectionId)
          : null;
        columns = (details?.columns ?? []).map((column) => ({
          label: column.name,
          detail: column.type,
          insertText: column.name
        }));
        columnCacheRef.current.set(cacheKey, columns);
      } catch {
        columns = [];
      }
    }

    return qualified
      ? columns.map((column) => ({ ...column, insertText: `${database}.${table}.${column.label}` }))
      : columns;
  }

  async function updateSuggestions(nextValue: string, cursor: number): Promise<void> {
    const requestId = ++suggestionRequestIdRef.current;
    const start = findWordStart(nextValue, cursor);
    const token = nextValue.slice(start, cursor);
    const lowerToken = token.toLowerCase();
    const queryBeforeCursor = nextValue.slice(0, cursor);
    const columnMatch = token.match(/^([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\.([A-Za-z0-9_]*)$/);

    if (!token) {
      setSuggestions([]);
      return;
    }

    updateCompletionPosition(nextValue, cursor);

    if (columnMatch) {
      const [, database, table, columnPrefix] = columnMatch;
      const matchingColumns = (await getColumns(database, table, true)).filter((column) =>
        column.label.toLowerCase().startsWith(columnPrefix.toLowerCase())
      );
      if (suggestionRequestIdRef.current !== requestId) return;
      setReplaceStart(start);
      setSuggestions(matchingColumns.slice(0, MAX_SUGGESTIONS));
      setSuggestionIndex(0);
      return;
    }

    const clause = latestClause(queryBeforeCursor);
    const isSourceContext = clause === 'FROM' || clause === 'JOIN';
    const isColumnContext = [
      'SELECT',
      'WHERE',
      'ON',
      'HAVING',
      'GROUP BY',
      'ORDER BY',
      'PREWHERE'
    ].includes(clause ?? '');
    const keywordSuggestions = getKeywordSuggestions(dialect, intellisense);
    const typeSuggestions = getTypeSuggestions(dialect);
    const snippetSuggestions = getSnippetSuggestions(dialect);
    let contextSuggestions: Suggestion[] = [];

    if (isSourceContext) {
      const [databasePrefix] = token.split('.', 1);
      const database = token.includes('.')
        ? databases.find((item) => item.name.toLowerCase() === databasePrefix.toLowerCase())
        : null;
      if (database) {
        // Tables are loaded lazily from the connector for the selected database.
        const tables = workspaceId ? await getExplorerTables(database.name) : [];
        if (suggestionRequestIdRef.current !== requestId) return;
        contextSuggestions = tables.map((table) => ({
          label: `${database.name}.${table.name}`,
          detail: isViewType(table.type) ? 'View' : 'Table',
          insertText: `${database.name}.${table.name}`
        }));
      } else {
        contextSuggestions = databases.map((database) => ({
          label: database.name,
          detail: 'Database',
          insertText: database.name
        }));
      }
    } else if (isColumnContext) {
      const tables = referencedTables(nextValue);
      const columnGroups = await Promise.all(
        tables.map(({ database, table }) => getColumns(database, table))
      );
      contextSuggestions = [
        ...columnGroups.flat(),
        ...(token.length >= 2
          ? (intellisense?.functions ?? []).map((fn) => ({
              label: `${fn.name}()`,
              detail: fn.is_aggregate ? 'Aggregate function' : 'Function',
              insertText: `${fn.name}()`
            }))
          : [])
      ];
    }

    // A partial clause such as `FR` follows SELECT until the keyword is complete.
    // Include keyword candidates in every context so FROM, JOIN, WHERE, etc. remain available.
    // Once a source clause is complete, table and database matches remain the primary choices.
    const candidates = isSourceContext
      ? [...contextSuggestions, ...keywordSuggestions, ...typeSuggestions, ...snippetSuggestions]
      : [...keywordSuggestions, ...contextSuggestions, ...typeSuggestions, ...snippetSuggestions];
    const matchingSuggestions = uniqueSuggestions(candidates).filter((suggestion) =>
      suggestion.label.toLowerCase().startsWith(lowerToken)
    );
    if (suggestionRequestIdRef.current !== requestId) return;
    setReplaceStart(start);
    setSuggestions(matchingSuggestions.slice(0, MAX_SUGGESTIONS));
    setSuggestionIndex(0);
  }

  function hideSuggestions(): void {
    suggestionRequestIdRef.current += 1;
    setSuggestions([]);
  }

  function updateSelectionToolbar(): void {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const sql = textarea.value.slice(start, end).trim();
    onSelectionChange?.(sql);
    if (!onAskAgent) return;
    if (!sql) {
      setSelectionToolbar(null);
      return;
    }
    const line = textarea.value.slice(0, start).split('\n').length - 1;
    const lineHeight = Number.parseFloat(window.getComputedStyle(textarea).lineHeight) || 21;
    setSelectionToolbar({
      sql,
      left: Math.max(56, Math.min(textarea.clientWidth - 310, 72)),
      top: Math.max(
        8,
        Math.min(textarea.clientHeight - 42, 8 + line * lineHeight - textarea.scrollTop)
      )
    });
  }

  function updateCompletionPosition(nextValue: string, cursor: number): void {
    const textarea = textareaRef.current;
    if (!textarea) return;

    const styles = window.getComputedStyle(textarea);
    const textBeforeCursor = nextValue.slice(0, cursor);
    const line = textBeforeCursor.split('\n').length - 1;
    const currentLine = textBeforeCursor.slice(textBeforeCursor.lastIndexOf('\n') + 1);
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) return;

    context.font = `${styles.fontWeight} ${styles.fontSize} ${styles.fontFamily}`;
    const lineHeight = Number.parseFloat(styles.lineHeight);
    const paddingLeft = Number.parseFloat(styles.paddingLeft);
    const paddingTop = Number.parseFloat(styles.paddingTop);
    const left = paddingLeft + context.measureText(currentLine).width - textarea.scrollLeft;
    const top = paddingTop + (line + 1) * lineHeight - textarea.scrollTop;

    setCompletionPosition({
      left: Math.max(
        8,
        Math.min(left, textarea.clientWidth - Math.min(suggestionWidth, textarea.clientWidth - 16))
      ),
      top: Math.max(0, top)
    });
  }

  function resizeSuggestionPanel(event: React.PointerEvent<HTMLDivElement>): void {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = suggestionWidth;

    function onPointerMove(moveEvent: PointerEvent): void {
      setSuggestionWidth(Math.min(520, Math.max(240, startWidth + moveEvent.clientX - startX)));
    }

    function onPointerUp(): void {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    }

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp, { once: true });
  }

  function applySuggestion(suggestion: Suggestion): void {
    const textarea = textareaRef.current;
    if (!textarea) return;

    const cursor = textarea.selectionStart;
    const nextValue = `${value.slice(0, replaceStart)}${suggestion.insertText}${value.slice(cursor)}`;
    const nextCursor = replaceStart + suggestion.insertText.length;
    onChange(nextValue);
    hideSuggestions();
    requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(nextCursor, nextCursor);
    });
  }

  return (
    <div
      className='relative size-full min-h-0 bg-card text-foreground text-sm leading-[1.65]'
      style={SQL_EDITOR_TEXT_STYLE}
    >
      <pre
        ref={lineNumbersRef}
        aria-hidden='true'
        className='text-muted-foreground/70 pointer-events-none absolute inset-y-0 left-0 z-20 w-12 overflow-hidden bg-card py-3 pr-3 text-right text-sm leading-[1.65] tracking-normal whitespace-pre select-none [font-variant-ligatures:none] [tab-size:2]'
        style={SQL_EDITOR_TEXT_STYLE}
      >
        {lineNumbers}
      </pre>
      {/*
        The cross-database warning chip used to live here (right-2 top-2
        floating pill with a `N cross-database references` count + popover
        that deep-linked a one-click connection switch). It was retired
        because the run-time error banner in the results pane already
        names the offending database ("Connected to <db> (<dbType>) @ <host>")
        and the toolbar's connection switcher is one click away -- the
        gutter chip was just adding visual noise next to the line
        numbers. If you want to bring it back, lift the connections /
        activeConnectionId props back into SqlEditorProps and restore
        the crossDbReferences derivation from the prior commit.
      */}
      <pre
        ref={highlightRef}
        aria-hidden='true'
        className='pointer-events-none absolute inset-y-0 right-0 left-12 overflow-hidden p-3 text-sm leading-[1.65] tracking-normal whitespace-pre [font-variant-ligatures:none] [tab-size:2]'
        style={SQL_EDITOR_TEXT_STYLE}
        dangerouslySetInnerHTML={{ __html: `${highlightSql(value, dialect)}\n` }}
      />
      <textarea
        ref={textareaRef}
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
          void updateSuggestions(event.target.value, event.target.selectionStart);
        }}
        onDrop={(event) => {
          const text = event.dataTransfer.getData('text/plain');
          if (!text || disabled) return;
          event.preventDefault();
          const textarea = textareaRef.current;
          if (!textarea) return;
          const start = textarea.selectionStart ?? textarea.value.length;
          const end = textarea.selectionEnd ?? start;
          onChange(`${textarea.value.slice(0, start)}${text}${textarea.value.slice(end)}`);
        }}
        onDragOver={(event) => {
          if ([...event.dataTransfer.types].includes('text/plain')) event.preventDefault();
        }}
        onClick={hideSuggestions}
        onBlur={() => {
          hideSuggestions();
          window.setTimeout(() => {
            if (document.activeElement !== textareaRef.current) setSelectionToolbar(null);
          }, 0);
        }}
        onSelect={updateSelectionToolbar}
        onMouseUp={updateSelectionToolbar}
        onKeyUp={updateSelectionToolbar}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            onRun();
            return;
          }
          if (event.key === 'F' && (event.metaKey || event.ctrlKey) && event.shiftKey && onFormat) {
            event.preventDefault();
            onFormat();
            return;
          }
          if (!suggestions.length) return;
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setSuggestionIndex((current) => Math.min(current + 1, suggestions.length - 1));
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            setSuggestionIndex((current) => Math.max(current - 1, 0));
          } else if (event.key === 'Tab' || event.key === 'Enter') {
            event.preventDefault();
            applySuggestion(suggestions[suggestionIndex]);
          } else if (event.key === 'Escape') {
            hideSuggestions();
          }
        }}
        onScroll={(event) => {
          if (highlightRef.current) {
            highlightRef.current.scrollTop = event.currentTarget.scrollTop;
            highlightRef.current.scrollLeft = event.currentTarget.scrollLeft;
          }
          if (lineNumbersRef.current) {
            lineNumbersRef.current.scrollTop = event.currentTarget.scrollTop;
          }
          hideSuggestions();
        }}
        // Deliberately NOT setting HTML `disabled` here. The browser
        // swaps the textarea's text caret for the default arrow the
        // moment `disabled` is applied, which made the editor feel
        // unclickable mid-run even though the run button is the only
        // real toggle (runQuery() bails on isRunning anyway). Leaving
        // the textarea enabled keeps the blinking caret, allows caret
        // placement / selection, and lets the user keep editing the
        // SQL while a query is in flight. The `disabled` prop still
        // drives the selection toolbar / suggestion popovers below.
        spellCheck={false}
        wrap='off'
        aria-label={t('sqlEditor.sqlQueryEditor')}
        className='relative z-10 block size-full resize-none overflow-auto bg-transparent p-3 pl-[3.75rem] text-sm leading-[1.65] tracking-normal text-transparent caret-foreground outline-none selection:bg-primary/25 [font-variant-ligatures:none] [tab-size:2]'
        style={SQL_EDITOR_TEXT_STYLE}
      />
      {selectionToolbar && onAskAgent && !disabled ? (
        <div
          className='bg-popover absolute z-30 flex items-center gap-1 rounded-md border p-1 shadow-lg'
          style={{ left: selectionToolbar.left, top: selectionToolbar.top }}
          onMouseDown={(event) => event.preventDefault()}
          role='presentation'
        >
          {(
            [
              ['ask', 'Ask Agent'],
              ['explain', 'Explain'],
              ['optimize', 'Optimize'],
              ...(error ? [['fix', 'Fix error']] : [])
            ] as Array<[Parameters<NonNullable<SqlEditorProps['onAskAgent']>>[1], string]>
          ).map(([action, label]) => (
            <Button
              key={action}
              type='button'
              variant={action === 'ask' ? 'secondary' : 'ghost'}
              size='sm'
              className='h-7 gap-1 px-2 text-xs'
              onClick={() => {
                onAskAgent(selectionToolbar.sql, action);
                setSelectionToolbar(null);
              }}
            >
              {action === 'ask' ? <Icons.sparkles className='size-3' /> : null}
              {label}
            </Button>
          ))}
        </div>
      ) : null}
      {suggestions.length > 0 && !disabled && (
        <div
          className='bg-popover absolute z-30 max-h-44 min-w-60 max-w-[calc(100%-1rem)] overflow-y-auto rounded-md border p-1 shadow-lg'
          style={{
            width: suggestionWidth,
            left: completionPosition.left,
            top: completionPosition.top
          }}
        >
          {suggestions.map((suggestion, index) => (
            <button
              key={`${suggestion.detail}-${suggestion.label}`}
              type='button'
              className={`flex w-full items-center justify-between gap-3 rounded px-2 py-1.5 text-left text-xs ${
                index === suggestionIndex
                  ? 'bg-accent text-accent-foreground'
                  : 'hover:bg-accent/60'
              }`}
              onMouseDown={(event) => {
                event.preventDefault();
                applySuggestion(suggestion);
              }}
            >
              <span className=''>{suggestion.label}</span>
              <span className='text-muted-foreground shrink-0 text-xs'>{suggestion.detail}</span>
            </button>
          ))}
          <div
            className='absolute top-0 right-0 bottom-0 z-10 w-2 cursor-ew-resize border-l border-transparent hover:border-primary/50'
            onPointerDown={resizeSuggestionPanel}
            aria-label={t('sqlEditor.resizeCompletionPanel')}
          />
        </div>
      )}
    </div>
  );
}
