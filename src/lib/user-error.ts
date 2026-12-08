import { i18n } from '@/lib/i18n';

/**
 * Developer/transport-flavoured messages that must never be shown as the
 * primary user-facing explanation. They stay available as folded
 * "technical details" (see `ErrorState`), but the surface always leads with
 * a localized sentence the user can act on — DESIGN §5 / §8.
 */
const TECHNICAL = new RegExp(
  [
    '(?:^|\\s)HTTP\\s*\\d{3}',
    '(?:^|\\s)status\\s*\\d{3}',
    '\\b(?:TypeError|ReferenceError|SyntaxError|RangeError)\\b',
    '\\bCannot read\\b',
    '\\bis not a function\\b',
    '\\b(?:fetch failed|NetworkError|Failed to fetch)\\b',
    '\\bUnexpected token\\b',
    '\\bJSON at position\\b',
    '\\b(?:stack trace|undefined is not)\\b'
  ].join('|'),
  'i'
);

/** Messages that are already generic fallbacks; prefer the localized one. */
const GENERIC_PREFIX =
  /^(?:Failed to|Unable to|API error|Request failed|Unknown error|Could not|Error:)\b/i;

/** Anything long, code-shaped, or containing markup is not user copy. */
function looksLikePayload(message: string): boolean {
  if (message.length > 240) return true;
  if (/[{}<>]/.test(message)) return true;
  if (/\bat\s+\S+\s*\(/.test(message)) return true;
  return false;
}

export function isTechnicalMessage(message: string): boolean {
  const text = message.trim();
  if (!text) return true;
  return TECHNICAL.test(text) || GENERIC_PREFIX.test(text) || looksLikePayload(text);
}

/** Raw message kept only for the folded technical-details block. */
export function technicalDetail(error: unknown): string | null {
  if (error instanceof Error) {
    const message = error.message?.trim();
    return message ? message : null;
  }
  if (typeof error === 'string' && error.trim()) return error.trim();
  return null;
}

/**
 * Safe, localized sentence for a toast or an inline error surface.
 *
 * Keeps genuinely user-meaningful messages (validation, permission copy
 * written for humans) and replaces transport/developer messages with the
 * caller-provided localized fallback. The original message never disappears:
 * `ErrorState` renders it inside a collapsed details block.
 */
export function userFacingError(error: unknown, fallback?: string): string {
  const detail = technicalDetail(error);
  if (detail && !isTechnicalMessage(detail)) return detail;
  return fallback ?? i18n.t('common.errorDescription');
}
