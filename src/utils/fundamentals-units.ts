/**
 * Normalizes `fundamentals.profit_growth_yoy` to percentage points.
 *
 * Source units differ:
 * - `yahoo_annual` stores fractions (`0.15` = 15%) → multiply by 100.
 * - `screener` and `yahoo_snapshot` store percentage points (`15` = 15%) → unchanged.
 *
 * Units are never guessed from magnitude, and historical DB rows are not mutated.
 */
export function normalizeProfitGrowthPct(
  value: number | null,
  source: string | null,
): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  if (source === 'yahoo_annual') return value * 100;
  return value;
}
