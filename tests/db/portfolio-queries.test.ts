import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  closeDb,
  getDb,
  getLatestHoldings,
  getPortfolioAnalysisForDate,
  migrate,
  repriceUnpricedHoldingsFromQuotes,
  resolveBookValueInr,
  sumHoldingsBookValueInr,
  upsertHoldings,
  upsertPortfolioAnalysis,
  upsertQuotes,
} from '../../src/db/index.js';

describe('portfolio-queries book value', () => {
  let dbPath: string;
  let db: ReturnType<typeof getDb>;

  beforeEach(() => {
    dbPath = join(tmpdir(), `mp-pq-${Date.now()}-${Math.random()}.db`);
    process.env.DATABASE_PATH = dbPath;
    db = getDb({ path: dbPath });
    migrate(db);
  });

  afterEach(() => {
    db.close();
    closeDb();
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        rmSync(`${dbPath}${suffix}`);
      } catch {
        // best effort
      }
    }
  });

  it('sums kite holdings mark-to-market (lastPrice preferred)', () => {
    upsertHoldings(
      [
        {
          symbol: 'RELIANCE',
          exchange: 'NSE',
          asOf: '2026-06-02',
          qty: 10,
          avgPrice: 2500,
          lastPrice: 2600,
          source: 'kite',
        },
        {
          symbol: 'TCS',
          exchange: 'NSE',
          asOf: '2026-06-02',
          qty: 5,
          avgPrice: 4000,
          lastPrice: null,
          source: 'kite',
        },
      ],
      db,
    );

    const book = resolveBookValueInr(db);
    expect(book.source).toBe('holdings');
    expect(book.holdingsAsOf).toBe('2026-06-02');
    expect(book.holdingCount).toBe(2);
    expect(book.bookValueInr).toBe(10 * 2600 + 5 * 4000);
    expect(sumHoldingsBookValueInr([])).toBe(0);
  });

  it('ignores zero-qty rows in the book sum', () => {
    upsertHoldings(
      [
        {
          symbol: 'INFY',
          exchange: 'NSE',
          asOf: '2026-06-03',
          qty: 0,
          avgPrice: 1500,
          lastPrice: 1600,
          source: 'kite',
        },
        {
          symbol: 'HDFCBANK',
          exchange: 'NSE',
          asOf: '2026-06-03',
          qty: 2,
          avgPrice: 1000,
          lastPrice: 1100,
          source: 'kite',
        },
      ],
      db,
    );

    expect(resolveBookValueInr(db).bookValueInr).toBe(2200);
  });

  it('reprices unpriced latest holdings from the latest quote close', () => {
    upsertHoldings(
      [
        {
          symbol: 'REDINGTON',
          exchange: 'NSE',
          asOf: '2026-12-31',
          qty: 10,
          avgPrice: 150,
          lastPrice: null,
          pnl: null,
          pnlPct: null,
          source: 'groww',
        },
        {
          symbol: 'KEPT',
          exchange: 'NSE',
          asOf: '2026-12-31',
          qty: 5,
          avgPrice: 100,
          lastPrice: 120,
          pnl: 100,
          pnlPct: 20,
          source: 'kite',
        },
      ],
      db,
    );
    upsertQuotes(
      [
        {
          symbol: 'REDINGTON',
          exchange: 'NSE',
          date: '2026-12-29',
          open: 190,
          high: 205,
          low: 185,
          close: 200,
          volume: 1000,
          source: 'test',
        },
      ],
      db,
    );

    expect(repriceUnpricedHoldingsFromQuotes('2026-12-31', db)).toBe(1);
    const rows = getLatestHoldings(db);
    const red = rows.find((r) => r.symbol === 'REDINGTON');
    expect(red?.lastPrice).toBe(200);
    expect(red?.pnl).toBe(500);
    expect(red?.pnlPct).toBeCloseTo(33.3333, 2);
    const kept = rows.find((r) => r.symbol === 'KEPT');
    expect(kept?.lastPrice).toBe(120);
    expect(kept?.pnl).toBe(100);
  });

  it('round-trips proposed and effective portfolio actions with the override reason', () => {
    upsertPortfolioAnalysis(
      [
        {
          symbol: 'SAIL',
          date: '2026-07-14',
          proposedAction: 'HOLD',
          action: 'TRIM',
          actionOverrideReason: 'Technical deterioration requires de-risking',
          conviction: 0.7,
          thesis: 'Underlying model analysis remains cautious.',
          bullPoints: ['Valuation support'],
          bearPoints: ['Weak momentum'],
          triggerReason: 'Technical deterioration requires de-risking',
          model: 'mock',
        },
      ],
      db,
    );

    expect(getPortfolioAnalysisForDate('2026-07-14', db)[0]).toMatchObject({
      symbol: 'SAIL',
      proposedAction: 'HOLD',
      action: 'TRIM',
      actionOverrideReason: 'Technical deterioration requires de-risking',
    });
  });
});
