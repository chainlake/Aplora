/**
 * Shared activity-event description for the account audit log.
 *
 * Two producers feed one console timeline: Zitadel's `users/me/changes`
 * (dotted lowercase keys, e.g. `user.human.password.changed`) and Logto's
 * Management API audit logs (CamelCase keys, e.g. `UpdateApplicationMfa`).
 * Both are reduced here to { action, actionLabel, resourceName,
 * resourceType } so the console renders one list + detail drawer.
 */

export type ActivityAction = 'created' | 'updated' | 'deleted' | 'other';

export interface ActivityChange {
  /** Human-readable field path, e.g. "Models › claude-fable-5 › Enabled". */
  path: string;
  before?: string;
  after?: string;
}

export interface DescribedActivity {
  action: ActivityAction;
  /** "Created" | "Updated" | "Deleted" | verb for unknown keys. */
  actionLabel: string;
  /** e.g. "Application MFA", "Password", "API key". */
  resourceName: string;
  /** Primary grouping noun, e.g. "Application". Omitted when it repeats the name. */
  resourceType?: string;
}

const CREATED_VERBS = new Set(['create', 'created', 'add', 'added', 'register', 'registered', 'enable', 'enabled']);
const DELETED_VERBS = new Set([
  'delete',
  'deleted',
  'remove',
  'removed',
  'revoke',
  'revoked',
  'disable',
  'disabled',
  'destroy',
  'destroyed'
]);
const UPDATED_VERBS = new Set(['update', 'updated', 'change', 'changed', 'set', 'sync', 'edit', 'edited']);

const ACRONYMS = new Set(['MFA', 'API', 'OIDC', 'TOTP', 'SSO', 'ID', 'URL', 'UI', 'SMS', 'OTP', 'IP', 'MFA']);

function splitWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s._-]+/)
    .filter((word) => word.length > 0);
}

function titleWord(word: string): string {
  const upper = word.toUpperCase();
  if (ACRONYMS.has(upper)) return upper;
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

const GENERIC_SEGMENTS = new Set(['user', 'human', 'machine', 'my']);

export function describeActivityKey(key: string | undefined): DescribedActivity {
  if (!key) {
    return { action: 'other', actionLabel: 'Event', resourceName: 'Event' };
  }
  const words = splitWords(key);
  // Zitadel keys are dotted with the verb last ("...password.changed");
  // Logto keys are CamelCase with the verb first ("UpdateApplicationMfa").
  const dotted = key.includes('.');
  const verbRaw = (dotted ? words[words.length - 1] : words[0]) ?? '';
  const verb = verbRaw.toLowerCase();
  const nounWords = dotted
    ? words.slice(0, -1).filter((word) => !GENERIC_SEGMENTS.has(word.toLowerCase()))
    : words.slice(1);

  let action: ActivityAction = 'updated';
  let actionLabel = 'Updated';
  if (CREATED_VERBS.has(verb)) {
    action = 'created';
    actionLabel = 'Created';
  } else if (DELETED_VERBS.has(verb)) {
    action = 'deleted';
    actionLabel = 'Deleted';
  } else if (!UPDATED_VERBS.has(verb)) {
    action = 'other';
    actionLabel = titleWord(verbRaw || 'Event');
  }

  const resourceName = nounWords.map(titleWord).join(' ') || 'Account';
  const resourceType =
    nounWords.length > 1 ? titleWord(nounWords[0] as string) : undefined;
  return { action, actionLabel, resourceName, resourceType };
}

function formatChangeValue(value: unknown): string {
  if (typeof value === 'string') return value.length > 120 ? `${value.slice(0, 117)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return '—';
  try {
    const text = JSON.stringify(value);
    return text.length > 120 ? `${text.slice(0, 117)}…` : text;
  } catch {
    return '—';
  }
}

function humanizePath(key: string): string {
  return splitWords(key).map(titleWord).join(' › ');
}

const SKIPPED_CHANGE_KEYS = new Set(['id', 'createdAt', 'updatedAt', 'key', 'logKey']);

/**
 * Best-effort extraction of before/after change rows from a Logto audit
 * payload of unknown shape. Prefers explicit before/after objects; falls
 * back to top-level scalar fields (id-ish and timestamp keys skipped),
 * capped so a bloated payload can't blow up the response.
 */
export function extractPayloadChanges(payload: unknown, max = 8): ActivityChange[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const record = payload as Record<string, unknown>;
  const changes: ActivityChange[] = [];

  const before = record.before;
  const after = record.after;
  if (
    before &&
    typeof before === 'object' &&
    !Array.isArray(before) &&
    after &&
    typeof after === 'object' &&
    !Array.isArray(after)
  ) {
    const beforeRecord = before as Record<string, unknown>;
    const afterRecord = after as Record<string, unknown>;
    const keys = new Set([...Object.keys(beforeRecord), ...Object.keys(afterRecord)]);
    for (const key of keys) {
      if (SKIPPED_CHANGE_KEYS.has(key)) continue;
      const beforeText = formatChangeValue(beforeRecord[key]);
      const afterText = formatChangeValue(afterRecord[key]);
      if (beforeText === afterText) continue;
      changes.push({ path: humanizePath(key), before: beforeText, after: afterText });
      if (changes.length >= max) break;
    }
    return changes;
  }

  for (const [key, value] of Object.entries(record)) {
    if (SKIPPED_CHANGE_KEYS.has(key)) continue;
    // IDs are shown in the Details section, not as change rows.
    if (key === 'id' || /Id$/.test(key)) continue;
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue;
    const text = formatChangeValue(value);
    if (!text || text === '—') continue;
    changes.push({ path: humanizePath(key), after: text });
    if (changes.length >= max) break;
  }
  return changes;
}
