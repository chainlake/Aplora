/** Core type for a single autocomplete / highlight suggestion. */
export interface DialectSuggestion {
  label: string;
  detail: string;
  insertText: string;
  kind: 'keyword' | 'type' | 'function' | 'table' | 'column' | 'schema' | 'snippet';
}

/** Information about a data type in this dialect. */
export interface DataTypeInfo {
  name: string;
  description: string;
}

/** A SQL template snippet. */
export interface SqlSnippet {
  label: string;
  detail: string;
  insertText: string;
}

/** Full dialect definition for syntax highlighting + autocomplete. */
export interface DialectDefinition {
  /** Display name shown in the UI. */
  name: string;
  /** All SQL keywords, uppercase. */
  keywords: string[];
  /** Database-specific data types with descriptions. */
  dataTypes: DataTypeInfo[];
  /** Common SQL snippets / templates. */
  snippets: SqlSnippet[];
  /** Token categories for syntax highlighting color mapping. */
  tokenCategories: {
    keywords: string[];
    types: string[];
    functions: string[];
  };
}
