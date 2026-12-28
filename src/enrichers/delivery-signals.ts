/**
 * Delivery-based signals from `nse_delivery`:
 *   delivery_pct_20d_avg — average DELIV_PER over the last 20 sessions
 *   delivery_spike       — 1 when latest DELIV_PER >= 1.5 × 20d average
 *   turnover_20d_cr      — median 20d turnover in crore (TURNOVER_LACS / 100)
 *
 * Uses the bounded/fresh/coverage-checked window shared with liquidity
 * hygiene; stale or under-covered symbols emit no signals (fail open).
 */

import type { Database as DatabaseType } from 'better-sqlite3';
import { getDb, upsertSignals } from '../db/index.js';
import { child } from '../logger.js';
import type { Signal } from '../types/domain.js';
import {
  DELIVERY_LOOKBACK_SESSIONS,
  loadDeliveryWindow,
  MIN_DELIVERY_COVERAGE,
  median,
} from '../utils/liquidity.js';

const log = child({ component: 'delivery-signals' });

export const DELIVERY_SIGNAL_SOURCE = 'delivery' as const;
export const DELIVERY_SPIKE_RATIO = 1.5;
export { DELIVERY_LOOKBACK_SESSIONS };

export interface DeliverySignalsStats {
  symbolsProcessed: number;
  signalsWritten: number;
}

export function enrichDeliverySignals(
  date: string,
  symbols: string[],
  db: DatabaseType = getDb(),
): DeliverySignalsStats {
  const stats: DeliverySignalsStats = { symbolsProcessed: 0, signalsWritten: 0 };
  const out: Signal[] = [];

  for (const rawSym of symbols) {
    const symbol = rawSym.toUpperCase();
    const { rows, fresh } = loadDeliveryWindow(symbol, date, db);
    if (rows.length === 0 || !fresh) continue;
    stats.symbolsProcessed++;

    const delivVals = rows
      .map((r) => r.delivPer)
      .filter((v): v is number => v != null && Number.isFinite(v));
    const turnoverVals = rows
      .map((r) => r.turnoverLacs)
      .filter((v): v is number => v != null && Number.isFinite(v));

    if (delivVals.length >= MIN_DELIVERY_COVERAGE) {
      const avg = delivVals.reduce((s, v) => s + v, 0) / delivVals.length;
      out.push({
        symbol,
        date,
        name: 'delivery_pct_20d_avg',
        value: avg,
        source: DELIVERY_SIGNAL_SOURCE,
      });
      const latest = rows.find((r) => r.delivPer != null && Number.isFinite(r.delivPer))?.delivPer;
      if (latest != null && avg > 0) {
        out.push({
          symbol,
          date,
          name: 'delivery_spike',
          value: latest >= avg * DELIVERY_SPIKE_RATIO ? 1 : 0,
          source: DELIVERY_SIGNAL_SOURCE,
        });
      }
    }
    if (turnoverVals.length >= MIN_DELIVERY_COVERAGE) {
      const med = median(turnoverVals);
      if (med != null) {
        out.push({
          symbol,
          date,
          name: 'turnover_20d_cr',
          value: med / 100,
          source: DELIVERY_SIGNAL_SOURCE,
        });
      }
    }
  }

  if (out.length > 0) {
    stats.signalsWritten = upsertSignals(out, db);
  }
  log.info({ date, ...stats }, 'delivery signals enriched');
  return stats;
}
