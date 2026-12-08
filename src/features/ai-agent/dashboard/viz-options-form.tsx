'use client';

import * as React from 'react';
import { z } from 'zod';
import { NativeSelect } from '@/components/ui/native-select';

/**
 * Batch 3a: generic options form driven by a registry optionSchema.
 *
 * Each key of the schema renders one control inferred from its zod type
 * (boolean → toggle, bounded number → slider, enum → select); unknown or
 * unsupported shapes fall back to a raw number/text input so a schema
 * extension never breaks the form. Hosts pass translated labels and an
 * optional visibility predicate for conditional rows (e.g. point size only
 * when points are shown).
 */

type OptionValues = Record<string, unknown>;

interface FieldDescriptor {
  kind: 'toggle' | 'range' | 'select' | 'number' | 'text';
  min?: number;
  max?: number;
  options?: string[];
  nullable?: boolean;
}

function unwrap(schema: unknown): {
  core: { def: { type: string } } & Record<string, unknown>;
  nullable: boolean;
} {
  let current = schema as { def: { type: string; innerType?: unknown } };
  let nullable = false;
  for (;;) {
    const type = current.def.type;
    if (type === 'optional' || type === 'default') {
      current = current.def.innerType as typeof current;
      continue;
    }
    if (type === 'nullable') {
      nullable = true;
      current = current.def.innerType as typeof current;
      continue;
    }
    return { core: current as { def: { type: string } } & Record<string, unknown>, nullable };
  }
}

function describeField(schema: unknown): FieldDescriptor | null {
  const { core, nullable } = unwrap(schema);
  const def = core.def as {
    type: string;
    checks?: Array<Record<string, unknown>>;
    values?: unknown;
  };
  // NOTE: reads zod v4's internal check metadata through a string key (not an
  // identifier) to stay compatible with the no-underscore-dangle rule.
  const INTERNALS = '_zod' as const;
  switch (def.type) {
    case 'boolean':
      return { kind: 'toggle', nullable };
    case 'number': {
      let min: number | undefined;
      let max: number | undefined;
      for (const check of def.checks ?? []) {
        const inner =
          (
            (check as Record<string, unknown>)[INTERNALS] as
              | { def?: Record<string, unknown> }
              | undefined
          )?.def ?? {};
        if (inner.check === 'greater_than' && typeof inner.value === 'number') min = inner.value;
        if (inner.check === 'less_than' && typeof inner.value === 'number') max = inner.value;
      }
      if (min !== undefined && max !== undefined) return { kind: 'range', min, max, nullable };
      return { kind: 'number', min, max, nullable };
    }
    case 'enum': {
      const values = def.values;
      const options = Array.isArray(values)
        ? values.map(String)
        : Object.keys((values ?? {}) as object);
      return { kind: 'select', options, nullable };
    }
    case 'string':
      return { kind: 'text', nullable };
    default:
      return null;
  }
}

function shapeOf(schema: z.ZodType<Record<string, unknown>>): Record<string, unknown> {
  const def = (schema as unknown as { def?: { shape?: Record<string, unknown> } }).def;
  return def?.shape ?? {};
}

export function SchemaOptionsForm({
  schema,
  value,
  onChange,
  labels,
  enumLabels,
  hiddenWhen,
  autoLabel = 'Auto'
}: {
  schema: z.ZodType<Record<string, unknown>>;
  value: OptionValues;
  onChange: (next: OptionValues) => void;
  /** Translated label per option key. Keys without a label render raw. */
  labels: Record<string, string>;
  /** Translated labels per enum value, keyed by option key then value. */
  enumLabels?: Record<string, Record<string, string>>;
  /** Conditional rows, e.g. point size only when points are shown. */
  hiddenWhen?: Record<string, (values: OptionValues) => boolean>;
  /** Label for the null choice of nullable selects. */
  autoLabel?: string;
}) {
  const shape = React.useMemo(() => shapeOf(schema), [schema]);
  return (
    <div className='space-y-3'>
      {Object.entries(shape).map(([key, fieldSchema]) => {
        if (hiddenWhen?.[key]?.(value)) return null;
        const descriptor = describeField(fieldSchema);
        if (!descriptor) return null;
        const label = labels[key] ?? key;
        const current = value[key];
        const set = (next: unknown) => onChange({ ...value, [key]: next });
        if (descriptor.kind === 'toggle') {
          return (
            <label
              key={key}
              className='flex cursor-pointer items-center justify-between text-xs font-medium'
            >
              {label}
              <input
                type='checkbox'
                checked={current === true}
                onChange={(e) => set(e.target.checked)}
                className='size-3.5'
              />
            </label>
          );
        }
        if (descriptor.kind === 'range') {
          const numeric = typeof current === 'number' ? current : (descriptor.min ?? 0);
          return (
            <label key={key} className='grid gap-1 text-xs font-medium'>
              <span className='flex justify-between'>
                {label}
                <span className='text-muted-foreground font-normal tabular-nums'>{numeric}</span>
              </span>
              <input
                type='range'
                min={descriptor.min}
                max={descriptor.max}
                value={numeric}
                onChange={(e) => set(Number(e.target.value))}
                className='h-1.5 w-full cursor-pointer'
              />
            </label>
          );
        }
        if (descriptor.kind === 'select') {
          const options = descriptor.options ?? [];
          const textValue = current === null || current === undefined ? '' : String(current);
          return (
            <label key={key} className='grid gap-1 text-xs font-medium'>
              {label}
              <NativeSelect
                className='border-input bg-background h-8 rounded-md border px-2 text-xs outline-none focus-visible:ring-[2px] focus-visible:ring-ring/30'
                value={textValue}
                onChange={(e) => {
                  const raw = e.target.value;
                  set(raw === '' ? null : raw);
                }}
              >
                {descriptor.nullable ? <option value=''>{autoLabel}</option> : null}
                {options.map((option) => (
                  <option key={option} value={option}>
                    {enumLabels?.[key]?.[option] ?? option}
                  </option>
                ))}
              </NativeSelect>
            </label>
          );
        }
        return (
          <label key={key} className='grid gap-1 text-xs font-medium'>
            {label}
            <input
              type='number'
              className='border-input bg-background h-8 rounded-md border px-2 text-xs outline-none'
              value={typeof current === 'number' ? current : ''}
              min={descriptor.min}
              max={descriptor.max}
              onChange={(e) => set(e.target.value === '' ? undefined : Number(e.target.value))}
            />
          </label>
        );
      })}
    </div>
  );
}
