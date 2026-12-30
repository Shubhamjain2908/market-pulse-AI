import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mergeHoldingsBySymbol, resolveKiteAccessToken } from '../../src/agents/portfolio-sync.js';
import { resolvePortfolioSources } from '../../src/config/env.js';
import {
  closeDb,
  getDb,
  migrate,
  type PortfolioHoldingRow,
  upsertQuotes,
} from '../../src/db/index.js';

describe('portfolio-sync token source precedence', () => {
  let dbPath: string;
  let db: ReturnType<typeof getDb>;

  beforeEach(() => {
    dbPath = join(tmpdir(), `mp-ps-${Date.now()}-${Math.random()}.db`);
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

  it('prefers config.kite_access_token over env token', () => {
    db.prepare(
      `
      INSERT INTO config (key, value, updated_at)
      VALUES ('kite_access_token', 'db-token-1234', CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = CURRENT_TIMESTAMP
    `,
    ).run();

    const token = resolveKiteAccessToken(db, 'env-token-9999');
    expect(token).toBe('db-token-1234');
  });

  it('falls back to env token when DB token missing or blank', () => {
    const tokenWhenMissing = resolveKiteAccessToken(db, 'env-token-1111');
    expect(tokenWhenMissing).toBe('env-token-1111');

    db.prepare(
      `
      INSERT INTO config (key, value, updated_at)
      VALUES ('kite_access_token', '   ', CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = CURRENT_TIMESTAMP
    `,
    ).run();

    const tokenWhenBlank = resolveKiteAccessToken(db, 'env-token-2222');
    expect(tokenWhenBlank).toBe('env-token-2222');
  });

  it('returns empty string when neither DB nor env has token', () => {
    const token = resolveKiteAccessToken(db, undefined);
    expect(token).toBe('');
  });

  describe('resolvePortfolioSources', () => {
    it('parses a comma list and dedupes', () => {
      expect(
        resolvePortfolioSources({
          PORTFOLIO_SOURCE: 'manual',
          PORTFOLIO_SOURCES: ' kite, groww ,kite,indmoney ',
        }),
      ).toEqual(['kite', 'groww', 'indmoney']);
    });

    it('falls back to PORTFOLIO_SOURCE when PORTFOLIO_SOURCES is empty or blank', () => {
      expect(resolvePortfolioSources({ PORTFOLIO_SOURCE: 'kite' })).toEqual(['kite']);
      expect(
        resolvePortfolioSources({ PORTFOLIO_SOURCE: 'manual', PORTFOLIO_SOURCES: '  ' }),
      ).toEqual(['manual']);
    });

    it('throws on an unknown broker', () => {
      expect(() =>
        resolvePortfolioSources({ PORTFOLIO_SOURCE: 'kite', PORTFOLIO_SOURCES: 'kite,zerodha' }),
      ).toThrow(/Invalid PORTFOLIO_SOURCES/);
    });
  });

  describe('mergeHoldingsBySymbol', () => {
    const row = (over: Partial<PortfolioHoldingRow>): PortfolioHoldingRow => ({
      symbol: 'INFY',
      exchange: 'NSE',
      asOf: '2026-04-30',
      qty: 10,
      avgPrice: 100,
      lastPrice: 120,
      pnl: 200,
      pnlPct: 20,
      dayChange: null,
      dayChangePct: null,
      product: 'CNC',
      source: 'kite',
      raw: null,
      ...over,
    });

    it('sums qty and weights avgPrice for the same symbol across brokers', () => {
      const merged = mergeHoldingsBySymbol(
        [
          row({ source: 'kite', qty: 10, avgPrice: 100, lastPrice: 120, pnl: 200, pnlPct: 20 }),
          row({
            source: 'indmoney',
            qty: 30,
            avgPrice: 200,
            lastPrice: null,
            pnl: null,
            pnlPct: null,
          }),
        ],
        '2026-04-30',
        db,
      );
      expect(merged).toHaveLength(1);
      const m = merged[0];
      expect(m?.qty).toBe(40);
      expect(m?.avgPrice).toBeCloseTo(175);
      expect(m?.source).toBe('indmoney+kite');
      expect(m?.lastPrice).toBe(120);
      expect(m?.pnl).toBeCloseTo((120 - 175) * 40);
      expect(m?.pnlPct).toBeCloseTo((120 / 175 - 1) * 100);
    });

    it('prices groww/indmoney-only holdings from quotes.close', () => {
      upsertQuotes(
        [
          {
            symbol: 'CUPID',
            exchange: 'NSE',
            date: '2026-04-29',
            open: 200,
            high: 220,
            low: 195,
            close: 210,
            volume: 1000,
            source: 'test',
          },
        ],
        db,
      );
      const merged = mergeHoldingsBySymbol(
        [
          row({
            symbol: 'cupid',
            source: 'indmoney',
            qty: 1,
            avgPrice: 200,
            lastPrice: null,
            pnl: null,
            pnlPct: null,
          }),
        ],
        '2026-04-30',
        db,
      );
      expect(merged[0]?.symbol).toBe('CUPID');
      expect(merged[0]?.source).toBe('indmoney');
    });

    it('keeps separate symbols unmerged', () => {
      const merged = mergeHoldingsBySymbol(
        [
          row({ symbol: 'INFY', source: 'kite' }),
          row({ symbol: 'TCS', source: 'groww', lastPrice: null, pnl: null, pnlPct: null }),
        ],
        '2026-04-30',
        db,
      );
      expect(merged.map((m) => m.symbol).sort()).toEqual(['INFY', 'TCS']);
    });
  });
});
