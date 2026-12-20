/**
 * Safely parses a positive integer query parameter.
 * Rejects exponential/float/negative values (e.g. "1e999", "2.5") that would
 * otherwise reach MongoDB skip()/limit() as Infinity/NaN and crash the route.
 */
export function parsePositiveInt(value: unknown, fallback: number, max: number): number {
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}
