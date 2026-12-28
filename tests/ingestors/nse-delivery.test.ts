import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb, migrate } from '../../src/db/index.js';
import { ingestNseDelivery, parseNseBhavdataCsv } from '../../src/ingestors/nse-delivery.js';

const CSV = `SYMBOL, SERIES, DATE1, PREV_CLOSE, OPEN_PRICE, HIGH_PRICE, LOW_PRICE, LAST_PRICE, CLOSE_PRICE, AVG_PRICE, TTL_TRD_QNTY, TURNOVER_LACS, NO_OF_TRADES, DELIV_QTY, DELIV_PER
20MICRONS, EQ, 28-Dec-2026, 80.0, 81.0, 84.0, 80.0, 83.46, 83.46, 82.0, 32209, 25.67, 1500, 20000, 62.67
INFY, EQ, 28-Dec-2026, 1500, 1510, 1520, 1490, 1505, 1505, 1500, 500000, 7500.0, 20000, 150000, 30.0
BEPL, BE, 28-Dec-2026, 100, 101, 102, 99, 100, 100, 100, 1000, 10.0, 10, 500, 50.0
RELIANCE, EQ, 28-Dec-2026, 1200, 1205, 1210, 1190, 1200, 1200, 1200, 100000, 12000.5, 5000, -, -
`;

describe('ingestors/nse-delivery', () => {
  let dbPath: string;

  beforeEach(() => {
    dbPath = join(tmpdir(), `mp-deliv-${Date.now()}-${Math.random()}.db`);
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

  it('parses trimmed EQ rows and converts "-" delivery values to null', () => {
    const rows = parseNseBhavdataCsv(CSV);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.symbol)).toEqual(['20MICRONS', 'INFY', 'RELIANCE']);
    expect(rows[0]).toMatchObject({
      symbol: '20MICRONS',
      date: '2026-12-28',
      ttlTrdQnty: 32209,
      turnoverLacs: 25.67,
      delivQty: 20000,
      delivPer: 62.67,
    });
    expect(rows[2]).toMatchObject({
      symbol: 'RELIANCE',
      date: '2026-12-28',
      delivQty: null,
      delivPer: null,
      turnoverLacs: 12000.5,
    });
  });

  it('upserts only tracked EQ symbols', async () => {
    const db = getDb({ path: dbPath });
    migrate(db);

    let requestedUrl = '';
    const fetchImpl = (async (url: string | URL | Request) => {
      requestedUrl = String(url);
      return { ok: true, status: 200, text: async () => CSV } as Response;
    }) as typeof fetch;
    const r = await ingestNseDelivery({
      date: '2026-12-28',
      db,
      fetchImpl,
      trackedSymbols: ['20MICRONS', 'INFY'],
    });
    expect(requestedUrl).toContain('sec_bhavdata_full_28122026.csv');
    expect(r).toMatchObject({
      rowsFetched: 3,
      written: 2,
      skippedNotTracked: 1,
      failed: false,
    });

    const count = db.prepare('SELECT COUNT(*) AS c FROM nse_delivery').get() as { c: number };
    expect(count.c).toBe(2);
    const row = db
      .prepare(
        `SELECT ttl_trd_qnty AS ttl, turnover_lacs AS turnover, deliv_qty AS qty, deliv_per AS per
         FROM nse_delivery WHERE symbol = 'INFY' AND date = '2026-12-28'`,
      )
      .get() as { ttl: number; turnover: number; qty: number; per: number };
    expect(row).toEqual({ ttl: 500000, turnover: 7500, qty: 150000, per: 30 });
    db.close();
  });

  it('fails open when the daily file returns 404', async () => {
    const db = getDb({ path: dbPath });
    migrate(db);

    const fetchImpl = (async () =>
      ({ ok: false, status: 404, text: async () => '' }) as Response) as typeof fetch;
    const r = await ingestNseDelivery({ date: '2026-12-27', db, fetchImpl });
    expect(r.failed).toBe(true);
    expect(r.written).toBe(0);
    expect(r.error).toContain('404');
    db.close();
  });

  it('rejects CSV rows whose DATE1 does not match the requested session', async () => {
    const db = getDb({ path: dbPath });
    migrate(db);

    const staleCsv = CSV.replaceAll('28-Dec-2026', '01-Jan-2025');
    const fetchImpl = (async () =>
      ({ ok: true, status: 200, text: async () => staleCsv }) as Response) as typeof fetch;
    const r = await ingestNseDelivery({
      date: '2026-12-28',
      db,
      fetchImpl,
      trackedSymbols: ['INFY'],
    });
    expect(r.failed).toBe(true);
    expect(r.written).toBe(0);
    expect(r.skippedDateMismatch).toBeGreaterThan(0);
    expect(r.error).toContain('DATE1 mismatch');
    const count = db.prepare('SELECT COUNT(*) AS c FROM nse_delivery').get() as { c: number };
    expect(count.c).toBe(0);
    db.close();
  });
});
