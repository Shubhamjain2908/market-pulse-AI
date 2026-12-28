/**
 * Liquidity hygiene from `nse_delivery`: bounded 20-session window with a
 * freshness and minimum-coverage requirement. Missing, stale, or under-covered
 * delivery data fails open (treated as not known-illiquid).
 */

import type { Database as DatabaseType } from 'better-sqlite3';
import { listTradingDaysBackward } from '../market/trading-days.js';

/** 5 Cr = 500 lacs. */
export const MIN_TURNOVER_20D_LACS = 500;
export const MIN_TURNOVER_20D_CR = 5;
export const DELIVERY_LOOKBACK_SESSIONS = 20;
/** Minimum valid observations inside the 20-session window. */
export const MIN_DELIVERY_COVERAGE = 10;
/** Latest row must fall within this many most-recent sessions of `asOf`. */
export const MAX_DELIVERY_STALENESS_SESSIONS = 5;

export interface DeliveryWindowRow {
  date: string;
  turnoverLacs: number | null;
  delivPer: number | null;
}

export interface DeliveryWindow {
  rows: DeliveryWindowRow[];
  fresh: boolean;
  windowDates: string[];
}

/** Median of finite values, or null when none are finite (shared by delivery stats). */
export function median(values: number[]): number | null {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const a = sorted[mid - 1] ?? 0;
  const b = sorted[mid] ?? 0;
  return (a + b) / 2;
}

/**
 * Rows inside the last `DELIVERY_LOOKBACK_SESSIONS` open sessions ending at
 * `asOf` (snapped to the last open session on/before `asOf`), plus whether the
 * latest row is fresh enough to trust.
 */
export function loadDeliveryWindow(symbol: string, asOf: string, db: DatabaseType): DeliveryWindow {
  const windowDates = listTradingDaysBackward(asOf, DELIVERY_LOOKBACK_SESSIONS);
  if (windowDates.length === 0) return { rows: [], fresh: false, windowDates };
  const newest = windowDates[0] ?? asOf;
  const oldest = windowDates[windowDates.length - 1] ?? newest;
  const rows = db
    .prepare(
      `SELECT date, turnover_lacs AS turnoverLacs, deliv_per AS delivPer
       FROM nse_delivery
       WHERE symbol = ? AND date >= ? AND date <= ?
       ORDER BY date DESC`,
    )
    .all(symbol.toUpperCase(), oldest, newest) as DeliveryWindowRow[];
  const freshDates = new Set(windowDates.slice(0, MAX_DELIVERY_STALENESS_SESSIONS));
  const latestDate = rows[0]?.date;
  const fresh = latestDate != null && freshDates.has(latestDate);
  return { rows, fresh, windowDates };
}

/** Median 20-session turnover in crore for `symbol` up to `asOf`, or null when stale/under-covered. */
export function medianTurnover20dCr(symbol: string, asOf: string, db: DatabaseType): number | null {
  const { rows, fresh } = loadDeliveryWindow(symbol, asOf, db);
  if (!fresh) return null;
  const vals = rows
    .map((r) => r.turnoverLacs)
    .filter((v): v is number => v != null && Number.isFinite(v));
  if (vals.length < MIN_DELIVERY_COVERAGE) return null;
  const med = median(vals);
  return med == null ? null : med / 100;
}

/** True only when fresh, sufficiently covered delivery data exists and 20d median turnover is below 5 Cr. */
export function isIlliquidByTurnover(symbol: string, asOf: string, db: DatabaseType): boolean {
  const medianCr = medianTurnover20dCr(symbol, asOf, db);
  return medianCr != null && medianCr < MIN_TURNOVER_20D_CR;
}
