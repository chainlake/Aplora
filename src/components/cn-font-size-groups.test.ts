/**
 * tailwind-merge must keep project font-size tokens when a color class
 * merges in the same `cn()` call. Stock twMerge files unknown `text-*`
 * names under text-COLOR, so `text-blue-700` knocked out the Badge base
 * `text-dense` (badges rendered at inherited 16px). See `src/lib/utils.ts`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cn } from '../lib/utils.ts';

describe('cn keeps font-size tokens alongside color classes', () => {
  it('text-dense survives default-palette text colors', () => {
    const out = cn(
      'inline-flex items-center border px-2 py-0.5 text-dense font-medium',
      'shrink-0 font-medium border-blue-500/35 bg-blue-500/10 text-blue-700'
    );
    assert.match(out, /(^|\s)text-dense(\s|$)/, `text-dense dropped: ${out}`);
    assert.match(out, /(^|\s)text-blue-700(\s|$)/, `color dropped: ${out}`);
  });

  it('text-body survives muted + default-palette text colors', () => {
    const body = cn('text-muted-foreground text-body');
    assert.match(body, /(^|\s)text-body(\s|$)/, `text-body dropped: ${body}`);
    const mixed = cn('text-body font-medium', 'text-red-500');
    assert.match(mixed, /(^|\s)text-body(\s|$)/, `text-body dropped: ${mixed}`);
    assert.match(mixed, /(^|\s)text-red-500(\s|$)/, `color dropped: ${mixed}`);
  });
});
