import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb, migrate } from '../../src/db/index.js';
import { enrichDeliverySignals } from '../../src/enrichers/delivery-signals.js';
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

  it('emits delivery avg, spike and median turnover in crore', () => {
    const db = getDb({ path: dbPath });
    migrate(db);
    const ins = db.prepare(
      `INSERT INTO nse_delivery (symbol, date, ttl_trd_qnty, turnover_lacs, deliv_qty, deliv_per)
       VALUES (?, ?, 1000, ?, 100, ?)`,
    );
    ins.run('SPIKE', '2026-12-24', 300, 20);
    ins.run('SPIKE', '2026-12-28', 600, 60);

    const stats = enrichDeliverySignals('2026-12-28', ['SPIKE'], db);
    expect(stats.signalsWritten).toBe(3);

    const get = (name: string) =>
      db.prepare(`SELECT value FROM signals WHERE symbol = 'SPIKE' AND name = ?`).get(name) as {
        value: number;
      };
    expect(get('delivery_pct_20d_avg').value).toBeCloseTo(40, 10);
    expect(get('delivery_spike').value).toBe(1);
    expect(get('turnover_20d_cr').value).toBeCloseTo(4.5, 10);
    expect(medianTurnover20dCr('SPIKE', '2026-12-28', db)).toBeCloseTo(4.5, 10);
    expect(isIlliquidByTurnover('SPIKE', '2026-12-28', db)).toBe(true);
    expect(isIlliquidByTurnover('MISSING', '2026-12-28', db)).toBe(false);
    db.close();
  });
});
