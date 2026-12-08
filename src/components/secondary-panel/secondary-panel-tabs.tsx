'use client';

import { cn } from '@/lib/utils';

export interface SecondaryPanelTab {
  id: string;
  label: string;
}

/**
 * Underline text tabs for Tier2 panels (SQL Editor Data/Saved). No icons,
 * no separators — selected state is the primary-color underline.
 */
export function SecondaryPanelTabs<T extends string>({
  tabs,
  active,
  onChange,
  label
}: {
  tabs: Array<SecondaryPanelTab & { id: T }>;
  active: T;
  onChange: (id: T) => void;
  label: string;
}) {
  return (
    <div role='tablist' aria-label={label} className='flex shrink-0 gap-4 border-b px-3.5'>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type='button'
          role='tab'
          aria-selected={active === tab.id}
          onClick={() => onChange(tab.id)}
          className={cn(
            'cursor-pointer border-b-2 border-transparent py-2 text-sm',
            active === tab.id
              ? 'text-foreground border-primary-strong font-medium'
              : 'text-muted-foreground hover:text-foreground'
          )}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}
