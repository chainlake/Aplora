import type { DialectDefinition } from '../dialects/types';

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function highlightSqlText(value: string, dialect: DialectDefinition): string {
  const escaped = escapeHtml(value);
  const keywordSet = new Set(dialect.tokenCategories.keywords.map((k) => k.toUpperCase()));
  const typeSet = new Set(dialect.tokenCategories.types.map((t) => t.toUpperCase()));
  const funcSet = new Set(dialect.tokenCategories.functions.map((f) => f.toUpperCase()));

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
      str: string,
      num: string,
      _qualifiedName: string,
      database: string,
      table: string,
      keyword: string
    ) => {
      if (comment) return `<span class="text-muted-foreground">${match}</span>`;
      if (str) return `<span class="text-amber-600 dark:text-amber-300">${match}</span>`;
      if (num) return `<span class="text-emerald-600 dark:text-emerald-300">${match}</span>`;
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
