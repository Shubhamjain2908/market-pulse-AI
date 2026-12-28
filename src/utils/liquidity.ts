/**
 * Liquidity hygiene from `nse_delivery`: 20-session median turnover in crore.
 * Missing delivery data fails open (treated as not known-illiquid).
 */

import type { Database as DatabaseType } from 'better-sqlite3';

/** 5 Cr = 500 lacs. */
export const MIN_TURNOVER_20D_LACS = 500;
export const MIN_TURNOVER_20D_CR = 5;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  const a = sorted[mid - 1] ?? 0;
  const b = sorted[mid] ?? 0;
  return (a + b) / 2;
}

/** Median 20d turnover in crore for `symbol` up to `asOf`, or null when no data. */
export function medianTurnover20dCr(symbol: string, asOf: string, db: DatabaseType): number | null {
  const rows = db
    .prepare(
      `SELECT turnover_lacs AS turnoverLacs FROM nse_delivery
       WHERE symbol = ? AND date <= ? AND turnover_lacs IS NOT NULL
       ORDER BY date DESC LIMIT 20`,
    )
    .all(symbol.toUpperCase(), asOf) as Array<{ turnoverLacs: number }>;
  const vals = rows
    .map((r) => r.turnoverLacs)
    .filter((v): v is number => v != null && Number.isFinite(v));
  if (vals.length === 0) return null;
  return median(vals) / 100;
}

/** True only when delivery data exists and 20d median turnover is below 5 Cr. */
export function isIlliquidByTurnover(symbol: string, asOf: string, db: DatabaseType): boolean {
  const medianCr = medianTurnover20dCr(symbol, asOf, db);
  return medianCr != null && medianCr < MIN_TURNOVER_20D_CR;
}
