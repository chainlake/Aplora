'use client';

import type { ComponentPropsWithoutRef, ReactNode } from 'react';

import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

import Image from '@/spa/image';

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import { cn } from '@/lib/utils';

/** Only attachment content-endpoint URLs may render as images —
 * `/api/ai-chat/files/:id/content` (relative or absolute). Remote
 * `http(s)` images stay dropped, as before. */
function isAttachmentContentUrl(source: string): boolean {
  if (!source) return false;
  try {
    const url = new URL(source, 'http://local');
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const parts = url.pathname.split('/');
    return (
      parts.length === 6 &&
      parts[1] === 'api' &&
      parts[2] === 'ai-chat' &&
      parts[3] === 'files' &&
      parts[4].length > 0 &&
      parts[5] === 'content'
    );
  } catch {
    return false;
  }
}

function preprocessMarkdown(text: string): string {
  if (!text) return text;

  const normalizedText = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let lines = normalizedText.split('\n');

  let firstNonEmpty = 0;
  while (firstNonEmpty < lines.length && lines[firstNonEmpty].trim() === '') firstNonEmpty++;
  if (firstNonEmpty < lines.length) {
    lines[firstNonEmpty] = lines[firstNonEmpty].trimStart();
  }
  if (firstNonEmpty > 0) {
    lines = lines.slice(firstNonEmpty);
  }

  let inCodeFence = false;
  let inTable = false;
  let tableHeaderCellCount = 0;
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];

    const isClosingFence = inCodeFence;
    if (/^\s*```/.test(line)) {
      inCodeFence = !inCodeFence;
      const trimmed = line.trimStart();
      const backtick = '\u0060';
      let fenceEnd = 0;
      while (fenceEnd < trimmed.length && trimmed[fenceEnd] === backtick) fenceEnd++;
      if (fenceEnd >= 3) {
        if (isClosingFence) {
          const rest = trimmed.slice(fenceEnd).trimStart();
          if (rest) {
            out.push(trimmed.slice(0, fenceEnd));
            out.push(rest);
          } else {
            out.push(trimmed.trimEnd());
          }
        } else {
          while (fenceEnd < trimmed.length && trimmed[fenceEnd] === ' ') fenceEnd++;
          while (fenceEnd < trimmed.length && /\w/.test(trimmed[fenceEnd])) fenceEnd++;
          while (fenceEnd < trimmed.length && trimmed[fenceEnd] === ' ') fenceEnd++;
          const rest = trimmed.slice(fenceEnd);
          if (rest.trim()) {
            const fences = trimmed.slice(0, 3);
            const lang = trimmed.slice(3, fenceEnd).trim();
            out.push(fences + (lang ? lang : ''));
            out.push(rest.trim());
          } else {
            out.push(trimmed.trimEnd());
          }
        }
      } else {
        out.push(line);
      }
      continue;
    }

    if (inCodeFence) {
      out.push(line);
      continue;
    }

    if (line.trimStart().startsWith('|')) {
      const cellCount = line.split('|').length - 2;
      if (!inTable) {
        inTable = true;
        tableHeaderCellCount = Math.max(1, cellCount);
      }

      let normalizedRow = line
        .replace(
          /```\w*\\n([\s\S]*?)(?:\\n)?```/g,
          (_match, code) => '`' + code.replace(/\\n/g, ' ').trim() + '`'
        )
        .replace(/\\n/g, ' ')
        .replace(/<br\s*\/?>/gi, ' ');

      const cells = normalizedRow.split('|').map((cell) => cell.trim());
      const body = cells.slice(1, -1);
      if (body.length !== tableHeaderCellCount) {
        if (body.length > tableHeaderCellCount) {
          normalizedRow = `| ${body.slice(0, tableHeaderCellCount).join(' | ')} |`;
        } else {
          const isSeparator = body.every((cell) => /^[\s\-:]+$/.test(cell));
          const pad = isSeparator ? '---' : '';
          const padded = [...body, ...Array(tableHeaderCellCount - body.length).fill(pad)];
          normalizedRow = `| ${padded.join(' | ')} |`;
        }
      }

      out.push(normalizedRow);
      continue;
    }

    inTable = false;

    if (/^#{1,6}[^\s#]/.test(line)) {
      line = line.replace(/^(#{1,6})([^\s#])/m, '$1 $2');
    }

    line = line.replace(/\\n/g, '\n').replace(/<br\s*\/?>/gi, '  \n');

    out.push(line);
  }

  return out.join('\n');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isLikelySql(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  return /^(?:with|select|show|describe|explain|insert|update|delete|create|alter|drop|truncate|merge|use|set)\b/i.test(
    trimmed
  );
}

function isLikelyJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  if (!/^[{[]/.test(trimmed)) return false;

  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

function prettyPrintJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function highlightSqlToHtml(code: string): string {
  const patterns =
    /(--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:[^"]|"")*"|\b(?:SELECT|FROM|WHERE|GROUP BY|ORDER BY|HAVING|LIMIT|JOIN|LEFT JOIN|RIGHT JOIN|INNER JOIN|OUTER JOIN|FULL JOIN|ON|AND|OR|AS|WITH|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|ALTER|DROP|TRUNCATE|UNION|ALL|DISTINCT|CASE|WHEN|THEN|ELSE|END|OVER|PARTITION BY|DESC|ASC|NULL|NOT|IN|EXISTS|BETWEEN|LIKE|ILIKE|ANY|ARRAY|TOP)\b|\b\d+(?:\.\d+)?\b)/gim;
  let lastIndex = 0;
  let html = '';
  let match: RegExpExecArray | null;

  while ((match = patterns.exec(code)) !== null) {
    html += escapeHtml(code.slice(lastIndex, match.index));
    const token = match[0];
    const tokenUpper = token.toUpperCase();
    let className = 'text-foreground';

    if (token.startsWith('--') || token.startsWith('/*')) {
      className = 'text-muted-foreground italic';
    } else if (token.startsWith("'") || token.startsWith('"')) {
      className = 'text-emerald-600 dark:text-emerald-400';
    } else if (/^\d/.test(token)) {
      className = 'text-sky-600 dark:text-sky-400';
    } else if (
      /^(SELECT|FROM|WHERE|GROUP BY|ORDER BY|HAVING|LIMIT|JOIN|LEFT JOIN|RIGHT JOIN|INNER JOIN|OUTER JOIN|FULL JOIN|ON|AND|OR|AS|WITH|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|ALTER|DROP|TRUNCATE|UNION|ALL|DISTINCT|CASE|WHEN|THEN|ELSE|END|OVER|PARTITION BY|DESC|ASC|NULL|NOT|IN|EXISTS|BETWEEN|LIKE|ILIKE|ANY|ARRAY|TOP)$/.test(
        tokenUpper
      )
    ) {
      className = 'text-violet-700 dark:text-violet-300 font-medium';
    }

    html += `<span class="${className}">${escapeHtml(token)}</span>`;
    lastIndex = patterns.lastIndex;
  }

  html += escapeHtml(code.slice(lastIndex));
  return html;
}

function highlightJsonToHtml(code: string): string {
  const formatted = prettyPrintJson(code);
  const patterns =
    /("(?:\\.|[^"\\])*"|\b(?:true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|[{}[\]:,])/g;
  let lastIndex = 0;
  let html = '';
  let match: RegExpExecArray | null;

  while ((match = patterns.exec(formatted)) !== null) {
    html += escapeHtml(formatted.slice(lastIndex, match.index));
    const token = match[0];
    let className = 'text-foreground';

    if (token.startsWith('"')) {
      className = 'text-emerald-700 dark:text-emerald-300';
    } else if (/^(true|false|null)$/.test(token)) {
      className = 'text-emerald-600 dark:text-emerald-400';
    } else if (/^-?\d/.test(token)) {
      className = 'text-sky-600 dark:text-sky-400';
    } else {
      className = 'text-muted-foreground';
    }

    html += `<span class="${className}">${escapeHtml(token)}</span>`;
    lastIndex = patterns.lastIndex;
  }

  html += escapeHtml(formatted.slice(lastIndex));
  return html;
}

function resolveCodeLanguage(className?: string, codeText?: string): string | null {
  const languageMatch = className?.match(/language-([a-z0-9_-]+)/i);
  const explicitLanguage = languageMatch?.[1]?.toLowerCase() ?? null;
  if (explicitLanguage) return explicitLanguage;

  const sample = codeText?.trim() ?? '';
  if (isLikelySql(sample)) return 'sql';
  if (isLikelyJson(sample)) return 'json';
  return null;
}

export function CodeBlock({
  code,
  language,
  className,
  bodyClassName,
  codeClassName
}: {
  code: string;
  language?: string | null;
  className?: string;
  bodyClassName?: string;
  codeClassName?: string;
}) {
  const resolvedLanguage = language ?? resolveCodeLanguage(undefined, code);
  let innerHtml = escapeHtml(code);

  if (resolvedLanguage === 'sql') {
    innerHtml = highlightSqlToHtml(code);
  } else if (resolvedLanguage === 'json') {
    innerHtml = highlightJsonToHtml(code);
  }

  return (
    <div className={cn('my-2 overflow-hidden rounded-xl border border-border/40', className)}>
      {resolvedLanguage ? (
        <div className='text-muted-foreground bg-muted/20 border-b border-border/40 px-4 py-2 text-xs uppercase tracking-[0.24em]'>
          {resolvedLanguage}
        </div>
      ) : null}
      <pre
        className={cn(
          'bg-muted/25 text-foreground overflow-x-auto p-4 text-sm leading-[1.65]',
          bodyClassName
        )}
        style={{
          fontFamily:
            '"JetBrains Mono", "Fira Code", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
        }}
      >
        <code
          className={cn('block whitespace-pre', codeClassName)}
          dangerouslySetInnerHTML={{ __html: innerHtml }}
        />
      </pre>
    </div>
  );
}

type MarkdownCodeProps = ComponentPropsWithoutRef<'code'> & {
  inline?: boolean;
  children?: ReactNode;
};

const markdownComponents: Components = {
  table: ({ children, ...props }: ComponentPropsWithoutRef<'table'>) => (
    // Chat table dialect (opencode parity): muted frame holding a raised
    // white body, 13px tabular numerals, muted sentence-case header —
    // deliberately NOT the shared data-table look (14px + uppercase mono
    // header is the management-table contract, too heavy for chat).
    // Frame radius 6px / body corner radius 4px mirror opencode's
    // markdown-table; elevation comes from shadow-sm on the raised body.
    <div className='bg-muted border-border/60 my-4 overflow-x-auto rounded-md border p-0.5'>
      <Table className='text-body tabular-nums' {...props}>
        {children}
      </Table>
    </div>
  ),
  thead: ({ children, ...props }: ComponentPropsWithoutRef<'thead'>) => (
    <TableHeader {...props}>{children}</TableHeader>
  ),
  tbody: ({ children, ...props }: ComponentPropsWithoutRef<'tbody'>) => (
    <TableBody
      className='bg-card shadow-sm [&_tr:first-child>*:first-child]:rounded-tl [&_tr:first-child>*:last-child]:rounded-tr [&_tr:last-child>*:first-child]:rounded-bl [&_tr:last-child>*:last-child]:rounded-br'
      {...props}
    >
      {children}
    </TableBody>
  ),
  tr: ({ children, ...props }: ComponentPropsWithoutRef<'tr'>) => (
    <TableRow {...props}>{children}</TableRow>
  ),
  th: ({ children, ...props }: ComponentPropsWithoutRef<'th'>) => (
    <TableHead
      className='text-muted-foreground px-3 font-sans text-body font-medium normal-case tracking-normal'
      {...props}
    >
      {children}
    </TableHead>
  ),
  td: ({ children, ...props }: ComponentPropsWithoutRef<'td'>) => (
    <TableCell
      className='text-body px-3 py-2.5 align-top whitespace-normal tabular-nums'
      {...props}
    >
      {children}
    </TableCell>
  ),
  code: ({ inline, className, children, ...props }: MarkdownCodeProps) => {
    const codeText = String(children).replace(/\n$/, '');
    const language = resolveCodeLanguage(className, codeText);
    const isBlockCode =
      !inline && (Boolean(className?.includes('language-')) || codeText.includes('\n'));

    if (!isBlockCode) {
      // Same rule as the thread inline code (`markdown-text.tsx`): table /
      // file refs read at `text-xs` (12px), never the old `0.85em` (11.9px,
      // no token). Block code keeps its own size below.
      return (
        <code className='bg-muted text-foreground rounded px-1.5 py-0.5 text-xs' {...props}>
          {children}
        </code>
      );
    }

    return <CodeBlock code={codeText} language={language} />;
  },
  pre: ({ children }) => <>{children}</>,
  p: ({ children, ...props }: ComponentPropsWithoutRef<'p'>) => (
    <p className='my-1.5 leading-relaxed text-foreground/90' {...props}>
      {children}
    </p>
  ),
  ul: ({ children, ...props }: ComponentPropsWithoutRef<'ul'>) => (
    <ul
      className='text-foreground/90 my-1.5 ml-5 list-disc list-outside space-y-0.5 marker:text-muted-foreground'
      {...props}
    >
      {children}
    </ul>
  ),
  ol: ({ children, ...props }: ComponentPropsWithoutRef<'ol'>) => (
    <ol
      className='text-foreground/90 my-1.5 ml-5 list-decimal list-outside space-y-0.5 marker:text-muted-foreground'
      {...props}
    >
      {children}
    </ol>
  ),
  li: ({ children, ...props }: ComponentPropsWithoutRef<'li'>) => (
    <li className='leading-relaxed' {...props}>
      {children}
    </li>
  ),
  h1: ({ children, ...props }: ComponentPropsWithoutRef<'h1'>) => (
    <h1 className='mt-3 mb-1 text-2xl font-semibold tracking-tight text-foreground' {...props}>
      {children}
    </h1>
  ),
  h2: ({ children, ...props }: ComponentPropsWithoutRef<'h2'>) => (
    <h2 className='mt-3 mb-1 text-xl font-semibold tracking-tight text-foreground' {...props}>
      {children}
    </h2>
  ),
  h3: ({ children, ...props }: ComponentPropsWithoutRef<'h3'>) => (
    <h3 className='mt-2 mb-1 text-lg font-semibold tracking-tight text-foreground' {...props}>
      {children}
    </h3>
  ),
  h4: ({ children, ...props }: ComponentPropsWithoutRef<'h4'>) => (
    <h4 className='mt-2 mb-1 text-base font-semibold tracking-tight text-foreground' {...props}>
      {children}
    </h4>
  ),
  h5: ({ children, ...props }: ComponentPropsWithoutRef<'h5'>) => (
    <h5 className='mt-2 mb-1 text-sm font-semibold tracking-tight text-foreground' {...props}>
      {children}
    </h5>
  ),
  h6: ({ children, ...props }: ComponentPropsWithoutRef<'h6'>) => (
    <h6 className='mt-2 mb-1 text-xs font-semibold tracking-tight text-foreground' {...props}>
      {children}
    </h6>
  ),
  a: ({ children, ...props }: ComponentPropsWithoutRef<'a'>) => (
    <a
      className='text-primary-strong underline underline-offset-4'
      target='_blank'
      rel='noreferrer'
      {...props}
    >
      {children}
    </a>
  ),
  blockquote: ({ children, ...props }: ComponentPropsWithoutRef<'blockquote'>) => (
    <blockquote
      className='border-border bg-muted/35 text-muted-foreground rounded-lg border-l-2 px-4 py-3'
      {...props}
    >
      {children}
    </blockquote>
  ),
  hr: ({ ...props }: ComponentPropsWithoutRef<'hr'>) => (
    <hr className='border-border/60 my-2 border-t' {...props} />
  ),
  img: ({ src, alt, ...props }: ComponentPropsWithoutRef<'img'>) => {
    const source = typeof src === 'string' ? src : '';
    if (!isAttachmentContentUrl(source)) return null;
    return (
      <Image
        src={source}
        alt={alt ?? ''}
        loading='lazy'
        className='h-auto max-h-64 w-auto max-w-full rounded-xl border border-border/60 object-cover'
        {...props}
      />
    );
  },
  br: () => <br />
};

export function AiMarkdown({ content, className }: { content: string; className?: string }) {
  return (
    <div className={cn('space-y-3', className)}>
      <ReactMarkdown
        remarkPlugins={[[remarkGfm, { singleTilde: false }]]}
        components={markdownComponents}
      >
        {preprocessMarkdown(content)}
      </ReactMarkdown>
    </div>
  );
}
