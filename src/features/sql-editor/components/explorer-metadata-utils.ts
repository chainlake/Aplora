export function formatBytes(value: string | number | undefined): string {
  const bytes = typeof value === 'string' ? Number(value) : value;
  if (!bytes || !Number.isFinite(bytes)) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** unit).toFixed(unit === 0 ? 0 : 2)} ${units[unit]}`;
}

export function formatInteger(value: string | number | undefined): string {
  if (value === undefined || value === null || value === '') return '—';
  const numericValue = Number(value);
  return Number.isFinite(numericValue) ? numericValue.toLocaleString() : String(value);
}

export function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export function getTypeColorClass(type: string): string {
  const normalized = type.replace(/^(Nullable|LowCardinality)\(/, '').toLowerCase();
  if (/^(u?int|float|decimal)/.test(normalized)) return 'bg-emerald-500/15';
  if (/^(date|datetime|time)/.test(normalized)) return 'bg-sky-500/15';
  if (/^(string|fixedstring|uuid|ipv4|ipv6|enum)/.test(normalized)) return 'bg-amber-500/15';
  if (/^(array|map|tuple|json|object)/.test(normalized)) return 'bg-violet-500/15';
  if (normalized.startsWith('bool')) return 'bg-sky-500/15';
  return 'bg-muted-foreground/30';
}

export function getTypeTextClass(type: string): string {
  const lower = type.toLowerCase();
  if (lower.includes('string') || lower.includes('uuid') || lower.includes('ip')) {
    return 'text-amber-600 dark:text-amber-300';
  }
  if (
    lower.includes('int') ||
    lower.includes('float') ||
    lower.includes('decimal') ||
    lower.includes('numeric')
  ) {
    return 'text-emerald-600 dark:text-emerald-300';
  }
  if (lower.includes('bool')) return 'text-sky-600 dark:text-sky-400';
  if (lower.includes('date') || lower.includes('time')) return 'text-sky-500 dark:text-sky-300';
  if (
    lower.includes('array') ||
    lower.includes('map') ||
    lower.includes('tuple') ||
    lower.includes('json')
  ) {
    return 'text-violet-600 dark:text-violet-400';
  }
  return 'text-muted-foreground';
}
