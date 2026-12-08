/**
 * Unified catalog three-level namespace: `catalog.schema.object`.
 *
 * - Foreign catalogs: `<connection_name>.<db>[.<schema>].<table>` (read-only).
 * - System catalog `chainlake`: `chainlake.datasets.<dataset>`,
 *   `chainlake.metrics.<model|metric>` (model and metric names share the
 *   schema namespace and must not collide).
 * - System catalog `volume`: `volume.<parent_path>.<file>` where the schema
 *   segment may itself contain `/` (first segment = catalog, last = object,
 *   everything between = schema). Root-level files use a two-part form
 *   `volume.<file>`.
 *
 * Parsing is structural only (no DB access); resolution lives in
 * `src/api/catalog.ts`. The console never parses FQN strings itself — the
 * API always returns the structured parts alongside `fqn`.
 *
 * Known limitation: catalog names containing `.` (e.g. a connection named
 * `a.b`) do not round-trip. Connection display names with dots should be
 * avoided; enforcement is deferred to the registry phase (P1).
 */

export interface ParsedFqn {
  catalog: string;
  /** Null for two-part names (`volume.<file>`); may contain `/`. */
  schema: string | null;
  name: string;
}

export function formatFqn(catalog: string, schema: string | null, name: string): string {
  const trimmedCatalog = catalog.trim();
  const trimmedName = name.trim();
  // Volume FQNs address R2 paths: `volume.` + path, schema = parent dir.
  if (trimmedCatalog === 'volume') {
    const trimmedSchema = schema?.trim() ?? '';
    return trimmedSchema.length > 0 ? `volume.${trimmedSchema}/${trimmedName}` : `volume.${trimmedName}`;
  }
  const parts = [trimmedCatalog];
  if (schema !== null && schema.trim().length > 0) parts.push(schema.trim());
  parts.push(trimmedName);
  return parts.join('.');
}

export function parseFqn(value: string): ParsedFqn | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  // Volume first: `volume.<path>` splits on the first dot, then the path
  // splits on the last `/`, so dotted file names survive intact.
  if (trimmed === 'volume' || trimmed.startsWith('volume.')) {
    const rest = trimmed.slice('volume.'.length);
    if (!rest) return null;
    const slash = rest.lastIndexOf('/');
    if (slash < 0) return { catalog: 'volume', schema: null, name: rest };
    const schema = rest.slice(0, slash);
    const name = rest.slice(slash + 1);
    if (!schema || !name) return null;
    return { catalog: 'volume', schema, name };
  }
  const parts = trimmed.split('.').map((p) => p.trim()).filter((p) => p.length > 0);
  if (parts.length < 2 || parts.length > 4) return null;
  if (parts.length === 2) return { catalog: parts[0]!, schema: null, name: parts[1]! };
  if (parts.length === 3) return { catalog: parts[0]!, schema: parts[1]!, name: parts[2]! };
  // 4 parts: `<connection>.<db>.<schema>.<table>` (foreign with schema level).
  return { catalog: parts[0]!, schema: `${parts[1]}.${parts[2]}`, name: parts[3]! };
}
