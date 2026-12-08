'use client';

// Icon exception: assistant-ui fork, see DESIGN §2.4

import '@assistant-ui/react-markdown/styles/dot.css';

import {
  type CodeHeaderProps,
  MarkdownTextPrimitive,
  memoizeMarkdownComponents,
  useIsMarkdownCodeBlock
} from '@assistant-ui/react-markdown';
import remarkGfm from 'remark-gfm';
import { type FC, memo } from 'react';
import { CheckIcon, CopyIcon } from 'lucide-react';

import { TooltipIconButton } from '@/components/assistant-ui/elements/tooltip-icon-button';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';
import { cn } from '@/lib/utils';

const MarkdownTextImpl = () => {
  return (
    <MarkdownTextPrimitive
      remarkPlugins={[remarkGfm]}
      className='aui-md'
      components={defaultComponents}
      defer
    />
  );
};

export const MarkdownText = memo(MarkdownTextImpl);

const CodeHeader: FC<CodeHeaderProps> = ({ language, code }) => {
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  const onCopy = () => {
    if (!code || isCopied) return;
    copyToClipboard(code);
  };

  return (
    <div className='aui-code-header-root border-border/50 bg-muted/50 mt-3 flex items-center justify-between rounded-t-xl border border-b-0 px-3.5 py-1.5 text-xs'>
      <span className='aui-code-header-language text-muted-foreground font-medium lowercase'>
        {language}
      </span>
      <TooltipIconButton tooltip='Copy' onClick={onCopy}>
        {!isCopied && <CopyIcon className='animate-in zoom-in-75 fade-in duration-150' />}
        {isCopied && <CheckIcon className='animate-in zoom-in-50 fade-in duration-200 ease-out' />}
      </TooltipIconButton>
    </div>
  );
};

const defaultComponents = memoizeMarkdownComponents({
  h1: ({ className, ...props }) => (
    // oxlint-disable-next-line jsx-a11y/heading-has-content -- children passed via ...props spread
    <h1
      className={cn(
        // 17px (opencode h1): size lives in styles.css — a font-size
        // utility would beat the rule (utilities layer wins regardless
        // of specificity). Weight stays font-semibold: 600 matches.
        'aui-md-h1 mt-7 mb-3 scroll-m-20 font-semibold first:mt-0 last:mb-0',
        className
      )}
      {...props}
    />
  ),
  h2: ({ className, ...props }) => (
    // oxlint-disable-next-line jsx-a11y/heading-has-content -- children passed via ...props spread
    <h2
      className={cn(
        // 15px subtitle (opencode h2, not text-lg 18px): size lives in
        // styles.css (a font-size utility would beat the rule — utilities
        // layer wins over components regardless of specificity).
        // Weight stays font-semibold: 600 matches opencode h2.
        'aui-md-h2 mt-6 mb-2.5 scroll-m-20 font-semibold first:mt-0 last:mb-0',
        className
      )}
      {...props}
    />
  ),
  h3: ({ className, ...props }) => (
    // oxlint-disable-next-line jsx-a11y/heading-has-content -- children passed via ...props spread
    <h3
      className={cn(
        // 14px/670 (opencode h3): size + weight live in styles.css (no
        // font-size/weight utilities — utilities layer would beat them).
        'aui-md-h3 mt-5 mb-2 scroll-m-20 first:mt-0 last:mb-0',
        className
      )}
      {...props}
    />
  ),
  h4: ({ className, ...props }) => (
    // oxlint-disable-next-line jsx-a11y/heading-has-content -- children passed via ...props spread
    <h4
      className={cn(
        // Muted 14px/530 (opencode h4): size + weight in styles.css; the
        // muted ink keeps the text-muted-foreground utility (no conflict:
        // the CSS block sets no color).
        'aui-md-h4 mt-5 mb-2 scroll-m-20 text-muted-foreground first:mt-0 last:mb-0',
        className
      )}
      {...props}
    />
  ),
  h5: ({ className, ...props }) => (
    // oxlint-disable-next-line jsx-a11y/heading-has-content -- children passed via ...props spread
    <h5
      className={cn('aui-md-h5 mt-5 mb-2 text-muted-foreground first:mt-0 last:mb-0', className)}
      {...props}
    />
  ),
  h6: ({ className, ...props }) => (
    // oxlint-disable-next-line jsx-a11y/heading-has-content -- children passed via ...props spread
    <h6
      className={cn('aui-md-h6 mt-5 mb-2 text-muted-foreground first:mt-0 last:mb-0', className)}
      {...props}
    />
  ),
  p: ({ className, ...props }) => (
    <p className={cn('aui-md-p my-3 leading-relaxed first:mt-0 last:mb-0', className)} {...props} />
  ),
  a: ({ className, ...props }) => (
    // oxlint-disable-next-line jsx-a11y/anchor-has-content -- children passed via ...props spread
    <a
      className={cn(
        'aui-md-a text-primary-strong hover:text-primary-strong/80 underline underline-offset-2',
        className
      )}
      {...props}
    />
  ),
  blockquote: ({ className, ...props }) => (
    <blockquote
      className={cn(
        'aui-md-blockquote border-muted-foreground/30 text-muted-foreground my-3 border-s-2 ps-4',
        className
      )}
      {...props}
    />
  ),
  ul: ({ className, ...props }) => (
    <ul
      className={cn(
        'aui-md-ul marker:text-muted-foreground my-3 ms-5 list-disc [&>li]:mt-1',
        className
      )}
      {...props}
    />
  ),
  ol: ({ className, ...props }) => (
    <ol
      className={cn(
        'aui-md-ol marker:text-muted-foreground my-3 ms-5 list-decimal [&>li]:mt-1',
        className
      )}
      {...props}
    />
  ),
  hr: ({ className, ...props }) => (
    <hr className={cn('aui-md-hr border-muted-foreground/20 my-3', className)} {...props} />
  ),
  table: ({ className, ...props }) => (
    // Chat frame (opencode `markdown-table`): the muted rim holds a raised
    // white body. Light rim is the page tint (--background, exactly
    // opencode's bg-layer-01); dark keeps the overlay rim (unchanged).
    // 13px size + tracking come from `text-body`; compact 16px rows need
    // `leading-4` (a utilities-layer win over text-body's 20px, same as
    // every other line-height override in the codebase).
    <div className='aui-md-table-wrapper bg-background border-border/60 dark:bg-muted my-4 overflow-x-auto rounded-md border p-0.5'>
      <table
        className={cn('aui-md-table text-body leading-4 w-full border-separate border-spacing-0 tabular-nums', className)}
        {...props}
      />
    </div>
  ),
  tbody: ({ children, className, ...props }) => (
    // Raised white body (opencode `tbody`: 4px radius + raised shadow).
    // Radius shapes the shadow; the corner cells carry their own 4px.
    <tbody className={cn('aui-md-tbody bg-card rounded shadow-sm', className)} {...props}>
      {children}
    </tbody>
  ),
  th: ({ className, ...props }) => (
    // Sentence-case muted header on the frame (opencode: 8/12 padding,
    // 530 weight, top aligned, no fill, no bottom rule — the white body
    // starts below it). Weight lives in styles.css (no font-medium
    // utility: utilities layer would beat the 530 rule).
    <th
      className={cn(
        'aui-md-th text-muted-foreground px-3 py-2 text-start align-top first:rounded-ss last:rounded-se [[align=center]]:text-center [[align=right]]:text-right',
        className
      )}
      {...props}
    />
  ),
  td: ({ className, ...props }) => (
    // 10/12 padding + tabular numerals (opencode). Dividers come from the
    // styles.css row-only rule — never a grid, never outer edges.
    <td
      className={cn(
        'aui-md-td px-3 py-2.5 text-start align-top tabular-nums [[align=center]]:text-center [[align=right]]:text-right',
        className
      )}
      {...props}
    />
  ),
  tr: ({ className, ...props }) => (
    <tr
      className={cn(
        'aui-md-tr m-0 p-0 [&:first-child>td:first-child]:rounded-ss [&:first-child>td:last-child]:rounded-se [&:last-child>td:first-child]:rounded-es [&:last-child>td:last-child]:rounded-ee',
        className
      )}
      {...props}
    />
  ),
  li: ({ className, ...props }) => (
    <li className={cn('aui-md-li leading-relaxed', className)} {...props} />
  ),
  strong: ({ className, ...props }) => (
    // Weight lives in styles.css (670, opencode bold — no font-semibold
    // utility: utilities layer would beat the 670 rule).
    <strong className={cn('aui-md-strong', className)} {...props} />
  ),
  sup: ({ className, ...props }) => (
    <sup className={cn('aui-md-sup [&>a]:text-xs [&>a]:no-underline', className)} {...props} />
  ),
  pre: ({ className, ...props }) => (
    <pre
      className={cn(
        'aui-md-pre border-border/50 bg-muted/30 overflow-x-auto rounded-t-none rounded-b-xl border border-t-0 p-3.5 text-sm leading-relaxed',
        className
      )}
      {...props}
    />
  ),
  code: function Code({ className, ...props }) {
    const isCodeBlock = useIsMarkdownCodeBlock();
    return (
      <code
        className={cn(
          !isCodeBlock &&
            // Inline refs (table/file/column names) read at `text-xs`
            // (12px, user-confirmed 2026-11-04): the former `0.85em`
            // computed to 11.9px against 14px body and used no token.
            'aui-md-inline-code bg-muted rounded-md px-1.5 py-0.5 font-mono text-xs',
          className
        )}
        {...props}
      />
    );
  },
  CodeHeader
});
