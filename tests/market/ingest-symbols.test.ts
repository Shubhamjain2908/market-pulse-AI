import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb, migrate } from '../../src/db/index.js';
import { insertPaperTradeIfAbsent } from '../../src/db/queries.js';
import {
  defaultIngestSymbolUniverse,
  getIngestAllEquitySymbolsUnion,
} from '../../src/market/ingest-symbols.js';

describe('ingest symbol universe', () => {
  let dbPath: string;

  beforeEach(() => {
    dbPath = join(tmpdir(), `mp-ingest-sym-${Date.now()}-${Math.random()}.db`);
    process.env.DATABASE_PATH = dbPath;
    const db = getDb({ path: dbPath });
    migrate(db);
  });

  afterEach(() => {
    closeDb();
    try {
      rmSync(dbPath);
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
    } catch {
      // ignore
    }
  });

  it('returns deduped sorted symbols from watchlist, momentum universe, and portfolio config', () => {
    const db = getDb({ path: dbPath });
    const syms = getIngestAllEquitySymbolsUnion(db);
    expect(syms.length).toBeGreaterThan(0);
    expect(syms).toEqual([...syms].sort((a, b) => a.localeCompare(b)));
    expect(new Set(syms).size).toBe(syms.length);
    expect(syms).toContain('KOTAKBANK');
  });

  it('keeps OPEN paper symbols in ingest universe after leaving holdings', () => {
    const db = getDb({ path: dbPath });
    insertPaperTradeIfAbsent(
      {
        symbol: 'ZZOPENONLY',
        signalType: 'PORTFOLIO_ADD',
        sourceDate: '2026-05-25',
        entryPrice: 100,
        stopLoss: 90,
        target: 120,
        timeHorizon: 'medium',
        maxHoldDays: 90,
      },
      db,
    );

    const daily = defaultIngestSymbolUniverse(db);
    expect(daily).toContain('ZZOPENONLY');

    const allEquity = getIngestAllEquitySymbolsUnion(db);
    expect(allEquity).toContain('ZZOPENONLY');
  });
});
