/**
 * The version number one step older (-1) or newer (+1) than `current`, or
 * null at either end / when `current` is not in the list. Pure so the App
 * card's `< v3 >` navigation can be covered by the node suite.
 */
export function adjacentVersionNo(
  versionNos: readonly number[],
  current: number,
  step: -1 | 1
): number | null {
  const sorted = [...versionNos].sort((a, b) => a - b);
  const index = sorted.indexOf(current);
  if (index === -1) return null;
  return sorted[index + step] ?? null;
}
