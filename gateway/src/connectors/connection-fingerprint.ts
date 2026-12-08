/**
 * Normalizes a connection's (db_type, config) into a comparable fingerprint
 * used to detect duplicate connections within the same org. "Duplicate"
 * means the same connection string + account: same host/port/database (or
 * same path/uri for file/URI-based connectors) with the same username.
 */
export function computeConnectionFingerprint(dbType: string, config: Record<string, unknown>): string {
  const type = dbType.trim().toLowerCase();
  const str = (v: unknown) =>
    typeof v === 'string' ? v.trim().toLowerCase() : v == null ? '' : String(v);
  if (config.host != null) {
    return [
      type,
      `host=${str(config.host)}`,
      `port=${str(config.port)}`,
      `database=${str(config.database)}`,
      `user=${str(config.user)}`
    ].join('|');
  }
  if (config.path != null) return [type, `path=${str(config.path)}`].join('|');
  if (config.uri != null) return [type, `uri=${str(config.uri)}`].join('|');
  // Fallback for any parameter shape not covered above: fingerprint on the
  // full sorted config so at least byte-identical configs are still caught.
  const normalized = Object.keys(config)
    .sort()
    .map((k) => `${k}=${str(config[k])}`)
    .join('&');
  return [type, normalized].join('|');
}
