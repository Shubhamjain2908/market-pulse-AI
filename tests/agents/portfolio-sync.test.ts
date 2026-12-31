import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mergeHoldingsBySymbol,
  resolveKiteAccessToken,
  runPortfolioSync,
} from '../../src/agents/portfolio-sync.js';
import { config, resolvePortfolioSources } from '../../src/config/env.js';
import {
  closeDb,
  getDb,
  getLatestHoldings,
  migrate,
  type PortfolioHoldingRow,
  upsertHoldings,
  upsertQuotes,
} from '../../src/db/index.js';

const brokerMocks = vi.hoisted(() => ({
  growwGetHoldings: vi.fn(),
  indmoneyGetHoldings: vi.fn(),
}));

vi.mock('../../src/ingestors/groww/client.js', () => ({
  GrowwClient: class {
    getHoldings = brokerMocks.growwGetHoldings;
  },
}));

vi.mock('../../src/ingestors/indmoney/client.js', () => ({
  IndMoneyClient: class {
    getHoldings = brokerMocks.indmoneyGetHoldings;
  },
}));

describe('portfolio-sync token source precedence', () => {
  let dbPath: string;
  let db: ReturnType<typeof getDb>;
  let prevDbPath: string;

  beforeEach(() => {
    dbPath = join(tmpdir(), `mp-ps-${Date.now()}-${Math.random()}.db`);
    prevDbPath = config.DATABASE_PATH;
    config.DATABASE_PATH = dbPath;
    closeDb();
    db = getDb();
    migrate(db);
  });

  afterEach(() => {
    closeDb();
    config.DATABASE_PATH = prevDbPath;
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
    it('parses a single broker', () => {
      expect(resolvePortfolioSources({ PORTFOLIO_SOURCES: 'kite' })).toEqual(['kite']);
    });

    it('parses a comma list and dedupes', () => {
      expect(
        resolvePortfolioSources({ PORTFOLIO_SOURCES: ' kite, groww ,kite,indmoney ' }),
      ).toEqual(['kite', 'groww', 'indmoney']);
    });

    it('falls back to manual when empty or blank', () => {
      expect(resolvePortfolioSources({})).toEqual(['manual']);
      expect(resolvePortfolioSources({ PORTFOLIO_SOURCES: '  ' })).toEqual(['manual']);
    });

    it('throws on an unknown broker', () => {
      expect(() => resolvePortfolioSources({ PORTFOLIO_SOURCES: 'kite,zerodha' })).toThrow(
        /Invalid PORTFOLIO_SOURCES/,
      );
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
      expect(merged[0]?.lastPrice).toBe(210);
      expect(merged[0]?.pnl).toBe(10);
      expect(merged[0]?.pnlPct).toBeCloseTo(5);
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

  describe('runPortfolioSync fail-safe', () => {
    const priorRow = (over: Partial<PortfolioHoldingRow>): PortfolioHoldingRow => ({
      symbol: 'OLD',
      exchange: 'NSE',
      asOf: '2026-04-29',
      qty: 7,
      avgPrice: 50,
      lastPrice: 60,
      pnl: 70,
      pnlPct: 20,
      dayChange: null,
      dayChangePct: null,
      product: 'CNC',
      source: 'indmoney',
      raw: null,
      ...over,
    });

    it('writes successful brokers and carries forward prior rows of a failed broker', async () => {
      const date = '2026-04-30';
      upsertHoldings([priorRow({})], db);

      const prevSources = config.PORTFOLIO_SOURCES;
      config.PORTFOLIO_SOURCES = 'groww,indmoney';
      brokerMocks.growwGetHoldings.mockResolvedValue([
        { trading_symbol: 'NEW', quantity: 5, average_price: 100 },
      ]);
      brokerMocks.indmoneyGetHoldings.mockRejectedValue(new Error('indmoney down'));

      let result: Awaited<ReturnType<typeof runPortfolioSync>>;
      try {
        result = await runPortfolioSync({ date });
      } finally {
        config.PORTFOLIO_SOURCES = prevSources;
      }

      expect(result.failedSources).toEqual(['indmoney']);
      const rows = getLatestHoldings(db);
      expect(rows.map((r) => r.symbol).sort()).toEqual(['NEW', 'OLD']);
      const old = rows.find((r) => r.symbol === 'OLD');
      expect(old?.qty).toBe(7);
      expect(old?.avgPrice).toBe(50);
      expect(old?.source).toBe('indmoney');
    });

    it('recovers only the failed broker share from a prior merged row', async () => {
      const date = '2026-04-30';
      upsertHoldings(
        [
          priorRow({
            symbol: 'RELIANCE',
            qty: 15,
            avgPrice: (10 * 100 + 5 * 200) / 15,
            source: 'groww+indmoney',
            raw: JSON.stringify([
              { source: 'groww', qty: 10, avgPrice: 100, raw: null },
              { source: 'indmoney', qty: 5, avgPrice: 200, raw: null },
            ]),
          }),
        ],
        db,
      );

      const prevSources = config.PORTFOLIO_SOURCES;
      config.PORTFOLIO_SOURCES = 'groww,indmoney';
      brokerMocks.growwGetHoldings.mockResolvedValue([
        { trading_symbol: 'RELIANCE', quantity: 10, average_price: 100 },
      ]);
      brokerMocks.indmoneyGetHoldings.mockRejectedValue(new Error('indmoney down'));

      try {
        await runPortfolioSync({ date });
      } finally {
        config.PORTFOLIO_SOURCES = prevSources;
      }

      const rows = getLatestHoldings(db);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.qty).toBe(15);
      expect(rows[0]?.avgPrice).toBeCloseTo((10 * 100 + 5 * 200) / 15);
      expect(rows[0]?.source).toBe('groww+indmoney');
    });

    it('drops blank and whitespace broker symbols before persisting', async () => {
      const date = '2026-04-30';
      const prevSources = config.PORTFOLIO_SOURCES;
      config.PORTFOLIO_SOURCES = 'indmoney';
      brokerMocks.indmoneyGetHoldings.mockResolvedValue([
        { security_id: '', symbol: '', isin: 'INF204K01562', total_qty: 58, avg_price: 0 },
        { security_id: 'X', symbol: '   ', total_qty: 2, avg_price: 10 },
        { security_id: 'Y', symbol: 'tcs', total_qty: 3, avg_price: 100 },
      ]);

      try {
        await runPortfolioSync({ date });
      } finally {
        config.PORTFOLIO_SOURCES = prevSources;
      }

      const rows = getLatestHoldings(db);
      expect(rows.map((r) => r.symbol)).toEqual(['TCS']);
    });

    it('throws and keeps the prior snapshot when all sources fail', async () => {
      const date = '2026-04-30';
      upsertHoldings([priorRow({ symbol: 'OLD', source: 'kite' })], db);

      const prevSources = config.PORTFOLIO_SOURCES;
      config.PORTFOLIO_SOURCES = 'groww,indmoney';
      brokerMocks.growwGetHoldings.mockRejectedValue(new Error('groww down'));
      brokerMocks.indmoneyGetHoldings.mockRejectedValue(new Error('indmoney down'));

      try {
        await expect(runPortfolioSync({ date })).rejects.toThrow(/all configured sources failed/);
      } finally {
        config.PORTFOLIO_SOURCES = prevSources;
      }

      const rows = getLatestHoldings(db);
      expect(rows.map((r) => r.symbol)).toEqual(['OLD']);
      expect(rows[0]?.qty).toBe(7);
    });
  });
});
