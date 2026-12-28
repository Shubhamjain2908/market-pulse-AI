import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initLongTrailState, stepLongPositionOneBar } from '../../src/backtest/position.js';
import { closeDb, getDb, migrate } from '../../src/db/index.js';

describe('stepLongPositionOneBar', () => {
  let dbPath: string;

  beforeEach(() => {
    dbPath = join(tmpdir(), `mp-pos-${Date.now()}-${Math.random()}.db`);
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

  it('stops out long on gap through stop using bar.open (R3)', () => {
    const db = getDb({ path: dbPath });
    migrate(db);
    db.prepare(
      `
      INSERT INTO quotes (symbol, exchange, date, open, high, low, close, adj_close, volume, source)
      VALUES ('AAA', 'NSE', '2026-05-01', 100, 100, 100, 100, 100, 0, 'test'),
             ('AAA', 'NSE', '2026-05-02', 85, 90, 80, 88, 88, 0, 'test')
    `,
    ).run();

    const state = initLongTrailState({
      symbol: 'AAA',
      entryPrice: 100,
      sourceDate: '2026-05-01',
      initialMultiplier: 2,
      initialStopLoss: 92,
      target: 130,
      maxHoldDays: 90,
      atr14AtSourceDate: 2,
    });

    const bar = { date: '2026-05-02', open: 85, high: 90, low: 80, close: 88 };
    const out = stepLongPositionOneBar(state, bar, 2, 2, db, 0);
    expect(out.status).toBe('closed');
    if (out.status === 'closed') {
      expect(out.result.exitGrossPrice).toBe(85);
      // ATR at entry ⇒ initialSetupComplete already true ⇒ first bar uses trail path (skipTrailThisBar false).
      expect(out.result.exitReason).toBe('TRAILING_STOP');
    }
  });

  it('keeps position open when bar 1 low breaches only the new close-based stop', () => {
    const db = getDb({ path: dbPath });
    migrate(db);

    const state = initLongTrailState({
      symbol: 'DDD',
      entryPrice: 100,
      sourceDate: '2026-05-01',
      initialMultiplier: 2.5,
      initialStopLoss: 92,
      target: 130,
      maxHoldDays: 90,
      atr14AtSourceDate: 4,
    });

    const bar1 = { date: '2026-05-02', open: 100, high: 112, low: 94, close: 110 };
    const out1 = stepLongPositionOneBar(state, bar1, 4, 1, db, 0);
    expect(out1.status).toBe('open');
    if (out1.status !== 'open') return;
    expect(out1.state.stopLoss).toBe(100);
    expect(out1.state.highestClose).toBe(110);

    const bar2 = { date: '2026-05-03', open: 98, high: 99, low: 97, close: 99 };
    const out2 = stepLongPositionOneBar(out1.state, bar2, 4, 2, db, 0);
    expect(out2.status).toBe('closed');
    if (out2.status === 'closed') {
      expect(out2.result.exitGrossPrice).toBe(98);
      expect(out2.result.exitReason).toBe('TRAILING_STOP');
    }
  });

  it('stops out on a real same-bar breach of the start-of-bar stop', () => {
    const db = getDb({ path: dbPath });
    migrate(db);

    const state = initLongTrailState({
      symbol: 'EEE',
      entryPrice: 100,
      sourceDate: '2026-05-01',
      initialMultiplier: 2.5,
      initialStopLoss: 92,
      target: 130,
      maxHoldDays: 90,
      atr14AtSourceDate: 4,
    });

    const bar = { date: '2026-05-02', open: 100, high: 102, low: 91, close: 105 };
    const out = stepLongPositionOneBar(state, bar, 4, 1, db, 0);
    expect(out.status).toBe('closed');
    if (out.status === 'closed') {
      expect(out.result.exitGrossPrice).toBe(92);
      expect(out.result.exitReason).toBe('TRAILING_STOP');
    }
  });

  it('lets stop win when both stop and target are hit on the same bar', () => {
    const db = getDb({ path: dbPath });
    migrate(db);

    const state = initLongTrailState({
      symbol: 'FFF',
      entryPrice: 100,
      sourceDate: '2026-05-01',
      initialMultiplier: 2.5,
      initialStopLoss: 92,
      target: 105,
      maxHoldDays: 90,
      atr14AtSourceDate: 4,
    });

    const bar = { date: '2026-05-02', open: 100, high: 110, low: 91, close: 106 };
    const out = stepLongPositionOneBar(state, bar, 4, 1, db, 0);
    expect(out.status).toBe('closed');
    if (out.status === 'closed') {
      expect(out.result.exitGrossPrice).toBe(92);
      expect(out.result.exitReason).toBe('TRAILING_STOP');
    }
  });

  it('keeps the initial stop when ATR is missing on bar 1', () => {
    const db = getDb({ path: dbPath });
    migrate(db);

    const state = initLongTrailState({
      symbol: 'GGG',
      entryPrice: 100,
      sourceDate: '2026-05-01',
      initialMultiplier: 2.5,
      initialStopLoss: 92,
      target: 130,
      maxHoldDays: 90,
      atr14AtSourceDate: null,
    });

    const bar = { date: '2026-05-02', open: 100, high: 112, low: 94, close: 110 };
    // Pass a live ATR on bar 1 so only the day-1 skipTrailThisBar latch prevents ratcheting.
    const out = stepLongPositionOneBar(state, bar, 4, 1, db, 0);
    expect(out.status).toBe('open');
    if (out.status !== 'open') return;
    expect(out.state.stopLoss).toBe(92);
    expect(out.state.highestClose).toBe(110);
  });

  it('does not mark wasTailWinner on a stop exit that closed much higher', () => {
    const db = getDb({ path: dbPath });
    migrate(db);

    const state = initLongTrailState({
      symbol: 'HHH',
      entryPrice: 100,
      sourceDate: '2026-05-01',
      initialMultiplier: 2.5,
      initialStopLoss: 92,
      target: 130,
      maxHoldDays: 90,
      atr14AtSourceDate: 4,
    });

    const bar = { date: '2026-05-02', open: 100, high: 126, low: 91, close: 125 };
    const out = stepLongPositionOneBar(state, bar, 4, 1, db, 0);
    expect(out.status).toBe('closed');
    if (out.status === 'closed') {
      expect(out.result.exitGrossPrice).toBe(92);
      expect(out.result.wasTailWinner).toBe(false);
    }
  });

  it('labels first-bar stop-out INITIAL_STOP when day-1 latch runs (no ATR at source)', () => {
    const db = getDb({ path: dbPath });
    migrate(db);
    db.prepare(
      `
      INSERT INTO quotes (symbol, exchange, date, open, high, low, close, adj_close, volume, source)
      VALUES ('BBB', 'NSE', '2026-05-01', 100, 100, 100, 100, 100, 0, 'test'),
             ('BBB', 'NSE', '2026-05-02', 85, 90, 80, 88, 88, 0, 'test')
    `,
    ).run();

    const state = initLongTrailState({
      symbol: 'BBB',
      entryPrice: 100,
      sourceDate: '2026-05-01',
      initialMultiplier: 2,
      initialStopLoss: 92,
      target: 130,
      maxHoldDays: 90,
      atr14AtSourceDate: null,
    });

    const bar = { date: '2026-05-02', open: 85, high: 90, low: 80, close: 88 };
    const out = stepLongPositionOneBar(state, bar, 2, 2, db, 0);
    expect(out.status).toBe('closed');
    if (out.status === 'closed') {
      expect(out.result.exitReason).toBe('INITIAL_STOP');
    }
  });
});
