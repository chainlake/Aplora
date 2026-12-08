import { cn } from '@/lib/utils';

/**
 * Small, deterministic per-org color swatch + initial, keyed off the
 * org's ID (never its display name). Added after Mike found that two
 * different organizations owned by two different people can now show up
 * with the EXACT SAME display name in the org switcher (Batch 0 of the
 * org name/URL migration deliberately removed the old constraint that
 * forced org names to be unique across every customer on the instance --
 * see migrations-pg/0001_init.sql's `organizations` table comment). Text
 * alone can't disambiguate two rows that read identically; a color/glyph
 * derived from the org's actual unique ID can, the same way Slack's own
 * workspace switcher uses a small colored icon per workspace rather than
 * relying on the workspace name alone.
 *
 * Deliberately hashes the ID, not the name -- two orgs sharing a name
 * will (with high probability, not guaranteed, but good enough as an
 * additional visual cue rather than a formal proof) get different
 * colors, since their IDs are what's actually guaranteed unique.
 */
function hashOrgId(orgId: string): number {
  let hash = 0;
  for (let i = 0; i < orgId.length; i++) {
    hash = (hash * 31 + orgId.charCodeAt(i)) >>> 0;
  }
  return hash;
}

export function orgAvatarColor(orgId: string): string {
  // Continuous 0-360 hue range, not a small fixed palette -- found via
  // real testing that two specific orgs landed in the same bucket out of
  // only 8 (a coincidental collision, not a logic bug, but an 8-bucket
  // palette makes that kind of coincidence quite likely even with a
  // handful of orgs -- birthday-paradox territory). 360 distinct values
  // makes an accidental same-hue collision between two arbitrary org ids
  // far less likely, though never strictly impossible with a hash -- this
  // remains a probabilistic visual aid, not a guaranteed-unique mapping.
  const hue = hashOrgId(orgId) % 360;
  return `oklch(0.6 0.14 ${hue})`;
}

export function OrgAvatar({
  orgId,
  name,
  className
}: {
  orgId: string;
  name: string;
  className?: string;
}) {
  const initial = name.trim().charAt(0).toUpperCase() || '?';
  return (
    <span
      aria-hidden='true'
      className={cn(
        'flex size-5 shrink-0 items-center justify-center rounded-sm text-xs font-semibold text-white',
        className
      )}
      style={{ backgroundColor: orgAvatarColor(orgId) }}
    >
      {initial}
    </span>
  );
}
