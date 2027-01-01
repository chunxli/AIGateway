// Self-contained (no imports) so the Node-side tests can load it directly.
export const quotaKeys = ['total', 'opus', 'image', 'reasoning', 'maxOutput'] as const;
type Limits = Record<(typeof quotaKeys)[number], number | null>;
/** Raising a limit or removing it (null) raises the possible spend, so it needs confirmation. */
export function limitsIncrease(current: Limits, next: Limits): boolean {
  return quotaKeys.some(key => current[key] !== null && (next[key] === null || next[key]! > current[key]!));
}
