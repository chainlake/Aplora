export type KnowledgeKind = 'document' | 'table' | 'image' | 'audio' | 'other';
export type KnowledgeStatus = 'processing' | 'ready' | 'failed' | 'ephemeral';
export type UsageMode = 'search' | 'query';
export type KnowledgeSource = 'knowledge_page' | 'agent_conversation' | 'api' | 'web_ingest';

/** One web-ingested source row (`GET /api/web/sources`). */
export interface WebSourceFile {
  fileId: string;
  name: string;
  kind: string;
  mime?: string;
  sizeBytes?: number;
  originUrl: string | null;
  fetchedAt: string | null;
  sha256?: string | null;
  status?: string;
  chunkCount?: number;
  datasetVersions?: number;
}

export interface WebSourceList {
  files: WebSourceFile[];
  total: number;
}

export interface KnowledgeFile {
  fileId: string;
  name: string;
  mime: string;
  kind: KnowledgeKind;
  sizeBytes: number;
  usageMode: UsageMode;
  status: KnowledgeStatus;
  /** documents sub-state (parsing/chunking/embedding/…) while processing. */
  stage: string | null;
  chunkCount: number;
  rowCount: number;
  pages: number | null;
  error: string | null;
  isEphemeral: boolean;
  source: KnowledgeSource;
  updatedAt: string | null;
  tags: string[];
  visibility: string;
  sha256: string | null;
  /** Volume organization (NULL = Volume root). Logical grouping only. */
  folderId: string | null;
  /** Free-text asset description (Volume Overview, PATCH-editable). */
  description: string | null;
  /** True while the file is knowledge-enabled (independent binding). */
  knowledgeBound: boolean;
  bindingUpdatedAt: string | null;
  /** Table sheets (name + Explorer table) for kind=table; Files tree grouping. */
  sheets: Array<{ name: string; table: string | null }>;
}

/** Knowledge binding record + live processing status. */
export interface KnowledgeBindingInfo {
  fileId: string;
  bound: boolean;
  binding: {
    id: string;
    status: string;
    created_by: string;
    created_at: string;
    updated_at: string;
  } | null;
  /** False for kinds the text index never covers (tables stay Data Prep assets). */
  indexable: boolean;
  processing: {
    status: string;
    chunkCount: number;
    error: string | null;
    attempts: number;
    parserVersion: string | null;
    startedAt: string;
    updatedAt: string;
  } | null;
}

export interface KnowledgeListSummary {
  total: number;
  processing: number;
  failed: number;
  storageBytes: number;
}

export interface KnowledgeListParams {
  kind?: 'document' | 'table' | 'image';
  status?: KnowledgeStatus;
  q?: string;
  sort?: 'name' | 'size' | 'updated';
  order?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
  /** Volume folder scope: folder id, 'root' (Volume root), or 'all'. */
  folderId?: string;
  /** Knowledge binding scope. */
  bound?: boolean;
}

export interface KnowledgeSheet {
  name: string;
  columns: string[];
  rowCount: number;
  previewRows: unknown[][];
  derivedKey: string | null;
  /** Explorer-facing DuckDB table name (`<slug>` / `<slug>__<sheet>`). */
  table: string | null;
  descriptions?: Record<string, string>;
}

export interface KnowledgeDetail extends KnowledgeFile {
  documentId: string | null;
  parserVersion: string | null;
  /** Built-in file properties (author/modifier), separate from the uploader. */
  docMeta: Record<string, string> | null;
  sheets: KnowledgeSheet[];
  sheetsTruncated: boolean;
}

export interface KnowledgeChunk {
  seq: number;
  page: number | null;
  tokens: number;
  text: string;
}

export interface KnowledgeContent {
  kind: KnowledgeKind;
  state?: string;
  chunks?: KnowledgeChunk[];
  sheets?: Array<{
    name: string;
    columns: string[];
    rowCount: number;
    previewRows: unknown[][];
  }>;
}

export interface KnowledgeUsage {
  threadId: string;
  threadTitle: string;
  toolName: string;
  usedAt: string;
  calls: number;
}

export interface KnowledgeUploadResult {
  ok: boolean;
  fileId?: string;
  id?: string;
  name: string;
  kind?: string;
  error?: string;
}

export interface BatchResultItem {
  id: string;
  ok: boolean;
  error?: string;
  data?: unknown;
}

export type DedupMatch = 'identical' | 'same-name' | 'none';

export interface DedupCheck {
  match: DedupMatch;
  file?: { fileId: string; name: string };
}

export interface PatchKnowledgeInput {
  name?: string;
  tags?: string[];
  visibility?: string;
  columns?: { sheet: string; descriptions: Record<string, string> };
  description?: string | null;
}
