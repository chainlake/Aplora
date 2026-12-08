'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/**
 * Fully-qualified catalog name line (`catalog.schema.object`, Databricks
 * style) with a copy button. Rendered under detail headers so every asset
 * shows the exact identifier the agent, notebooks, and SQL use.
 */
export function CatalogFqnLine({ fqn, className }: { fqn: string; className?: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = React.useState(false);

  async function copyFqn() {
    try {
      await navigator.clipboard.writeText(fqn);
    } catch {
      const area = document.createElement('textarea');
      area.value = fqn;
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      document.body.removeChild(area);
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  }

  return (
    <p className={cn('flex min-w-0 items-center gap-1.5 font-mono text-xs', className)}>
      <span className='text-muted-foreground min-w-0 flex-1 truncate' title={fqn}>
        {fqn}
      </span>
      <Button
        size='sm'
        variant='ghost'
        className='h-6 w-6 shrink-0 px-0'
        onClick={() => void copyFqn()}
        aria-label={t('catalog.copyName')}
      >
        {copied ? <Icons.check className='size-3' /> : <Icons.copy className='size-3' />}
      </Button>
    </p>
  );
}
