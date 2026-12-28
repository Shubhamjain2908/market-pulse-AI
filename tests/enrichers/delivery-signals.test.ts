import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb, migrate } from '../../src/db/index.js';
import { enrichDeliverySignals } from '../../src/enrichers/delivery-signals.js';
import { listTradingDaysBackward } from '../../src/market/trading-days.js';
import { isIlliquidByTurnover, medianTurnover20dCr } from '../../src/utils/liquidity.js';

describe('enrichers/delivery-signals + liquidity hygiene', () => {
  let dbPath: string;

  beforeEach(() => {
    dbPath = join(tmpdir(), `mp-dsig-${Date.now()}-${Math.random()}.db`);
    process.env.DATABASE_PATH = dbPath;
  });

  afterEach(() => {
    closeDb();
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        rmSync(`${dbPath}${suffix}`);
      } catch {
        // best effort
      }
    }
  });

  it('emits delivery avg, spike and median turnover in crore for a full fresh window', () => {
    const db = getDb({ path: dbPath });
    migrate(db);
    const ins = db.prepare(
      `INSERT INTO nse_delivery (symbol, date, ttl_trd_qnty, turnover_lacs, deliv_qty, deliv_per)
       VALUES (?, ?, 1000, ?, 100, ?)`,
    );
    const sessions = listTradingDaysBackward('2026-12-28', 20);
    for (const date of sessions) {
      const isLatest = date === '2026-12-28';
      ins.run('SPIKE', date, isLatest ? 600 : 300, isLatest ? 60 : 20);
    }

    const stats = enrichDeliverySignals('2026-12-28', ['SPIKE'], db);
    expect(stats.signalsWritten).toBe(3);

    const get = (name: string) =>
      db.prepare(`SELECT value FROM signals WHERE symbol = 'SPIKE' AND name = ?`).get(name) as {
        value: number;
      };
    // 19 sessions at 20% + latest at 60% → 22% average; 60 >= 1.5 × 22.
    expect(get('delivery_pct_20d_avg').value).toBeCloseTo(22, 10);
    expect(get('delivery_spike').value).toBe(1);
    // 19 rows at 300 lacs + 1 at 600 → median 300 lacs = 3 Cr.
    expect(get('turnover_20d_cr').value).toBeCloseTo(3, 10);
    expect(medianTurnover20dCr('SPIKE', '2026-12-28', db)).toBeCloseTo(3, 10);
    expect(isIlliquidByTurnover('SPIKE', '2026-12-28', db)).toBe(true);
    expect(isIlliquidByTurnover('MISSING', '2026-12-28', db)).toBe(false);
    db.close();
  });

  it('ignores a single stale row from any age and emits no signals', () => {
    const db = getDb({ path: dbPath });
    migrate(db);
    db.prepare(
      `INSERT INTO nse_delivery (symbol, date, ttl_trd_qnty, turnover_lacs, deliv_qty, deliv_per)
       VALUES ('OLD', '2025-01-01', 1000, 100, 100, 10)`,
    ).run();

    const stats = enrichDeliverySignals('2026-12-28', ['OLD'], db);
    expect(stats.signalsWritten).toBe(0);
    expect(medianTurnover20dCr('OLD', '2026-12-28', db)).toBeNull();
    expect(isIlliquidByTurnover('OLD', '2026-12-28', db)).toBe(false);
    db.close();
  });

  it('fails open when fresh rows do not meet minimum coverage', () => {
    const db = getDb({ path: dbPath });
    migrate(db);
    const ins = db.prepare(
      `INSERT INTO nse_delivery (symbol, date, ttl_trd_qnty, turnover_lacs, deliv_qty, deliv_per)
       VALUES (?, ?, 1000, 100, 100, 10)`,
    );
    ins.run('THIN', '2026-12-24');
    ins.run('THIN', '2026-12-28');

    const stats = enrichDeliverySignals('2026-12-28', ['THIN'], db);
    expect(stats.signalsWritten).toBe(0);
    expect(medianTurnover20dCr('THIN', '2026-12-28', db)).toBeNull();
    expect(isIlliquidByTurnover('THIN', '2026-12-28', db)).toBe(false);
    db.close();
  });
});
