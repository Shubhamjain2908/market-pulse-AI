import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb, migrate } from '../../src/db/index.js';
import { hasSplitInRange, insertPaperTradeIfAbsent } from '../../src/db/queries.js';
import { applyCorporateActionsFromYahooSplits } from '../../src/ingestors/corporate-actions.js';

describe('ingestors/corporate-actions', () => {
  let dbPath: string;

  beforeEach(() => {
    dbPath = join(tmpdir(), `mp-ca-${Date.now()}.db`);
    process.env.DATABASE_PATH = dbPath;
  });

  afterEach(() => {
    closeDb();
    try {
      rmSync(dbPath);
    } catch {
      /* best effort */
    }
  });

  it('inserts corporate_actions, scales OPEN notionals, appends SPLIT notes once', async () => {
    const db = getDb({ path: dbPath });
    migrate(db);

    insertPaperTradeIfAbsent(
      {
        symbol: 'SPLT',
        signalType: 'AI_PICK',
        sourceDate: '2026-05-01',
        entryPrice: 300,
        stopLoss: 270,
        target: 360,
        timeHorizon: 'medium',
        maxHoldDays: 90,
      },
      db,
    );
    const tradeId = (
      db.prepare('SELECT id FROM paper_trades WHERE symbol = ?').get('SPLT') as {
        id: number;
      }
    ).id;

    db.prepare(
      `
      INSERT INTO trailing_stop_log (
        trade_id, symbol, log_date, prev_stop, new_stop, stop_delta, candidate_stop,
        highest_close, atr14_today, multiplier_used, unrealised_pct, action
      ) VALUES (?, 'SPLT', '2026-05-02', 270, 270, 0, 270, 300, 3, 2, 0, 'HELD')
    `,
    ).run(tradeId);

    const refDate = '2026-05-10';
    const exMs = new Date('2026-05-08T12:00:00+05:30').getTime();

    const fetchSplitHistory = async () => [{ date: exMs, numerator: 3, denominator: 1 }];

    const r1 = await applyCorporateActionsFromYahooSplits(db, { refDate, fetchSplitHistory });
    expect(r1.splitsApplied).toBe(1);

    const pt = db
      .prepare('SELECT entry_price, stop_loss, target FROM paper_trades WHERE id = ?')
      .get(tradeId) as { entry_price: number; stop_loss: number; target: number };
    expect(pt.entry_price).toBe(100);
    expect(pt.stop_loss).toBe(90);
    expect(pt.target).toBe(120);

    const notes = (
      db.prepare('SELECT notes FROM trailing_stop_log WHERE trade_id = ?').get(tradeId) as {
        notes: string | null;
      }
    ).notes;
    expect(notes).toContain('SPLIT 3:1 effective');
    expect(notes).toContain('Pre-split nominal values retained for audit');

    const r2 = await applyCorporateActionsFromYahooSplits(db, { refDate, fetchSplitHistory });
    expect(r2.splitsApplied).toBe(0);

    const pt2 = db.prepare('SELECT entry_price FROM paper_trades WHERE id = ?').get(tradeId) as {
      entry_price: number;
    };
    expect(pt2.entry_price).toBe(100);

    db.close();
  });

  it('rescales only OPEN trades entered before the split ex_date', async () => {
    const db = getDb({ path: dbPath });
    migrate(db);

    insertPaperTradeIfAbsent(
      {
        symbol: 'SPLT2',
        signalType: 'AI_PICK',
        sourceDate: '2024-10-25',
        entryPrice: 100,
        stopLoss: 90,
        target: 120,
        timeHorizon: 'medium',
        maxHoldDays: 90,
      },
      db,
    );
    insertPaperTradeIfAbsent(
      {
        symbol: 'SPLT2',
        signalType: 'AI_PICK',
        sourceDate: '2024-10-29',
        entryPrice: 100,
        stopLoss: 90,
        target: 120,
        timeHorizon: 'medium',
        maxHoldDays: 90,
      },
      db,
    );

    const exMs = new Date('2024-10-28T12:00:00+05:30').getTime();
    const fetchSplitHistory = async () => [{ date: exMs, numerator: 2, denominator: 1 }];

    const r = await applyCorporateActionsFromYahooSplits(db, {
      refDate: '2024-11-01',
      fetchSplitHistory,
    });
    expect(r.splitsApplied).toBe(1);

    const preSplit = db
      .prepare(
        `SELECT entry_price FROM paper_trades WHERE symbol = 'SPLT2' AND source_date = '2024-10-25'`,
      )
      .get() as { entry_price: number };
    const postSplit = db
      .prepare(
        `SELECT entry_price FROM paper_trades WHERE symbol = 'SPLT2' AND source_date = '2024-10-29'`,
      )
      .get() as { entry_price: number };
    expect(preSplit.entry_price).toBe(50);
    expect(postSplit.entry_price).toBe(100);

    db.close();
  });

  it('leaves brackets and audit notes unchanged when source_date equals ex_date', async () => {
    const db = getDb({ path: dbPath });
    migrate(db);

    insertPaperTradeIfAbsent(
      {
        symbol: 'SPLT3',
        signalType: 'AI_PICK',
        sourceDate: '2024-10-28',
        entryPrice: 100,
        stopLoss: 90,
        target: 120,
        timeHorizon: 'medium',
        maxHoldDays: 90,
      },
      db,
    );
    const tradeId = (
      db.prepare('SELECT id FROM paper_trades WHERE symbol = ?').get('SPLT3') as { id: number }
    ).id;

    const exMs = new Date('2024-10-28T12:00:00+05:30').getTime();
    const fetchSplitHistory = async () => [{ date: exMs, numerator: 2, denominator: 1 }];

    const r = await applyCorporateActionsFromYahooSplits(db, {
      refDate: '2024-11-01',
      fetchSplitHistory,
    });
    expect(r.splitsApplied).toBe(1);

    const pt = db
      .prepare('SELECT entry_price, stop_loss, target FROM paper_trades WHERE id = ?')
      .get(tradeId) as { entry_price: number; stop_loss: number; target: number };
    expect(pt).toEqual({ entry_price: 100, stop_loss: 90, target: 120 });

    const notes = (
      db.prepare('SELECT notes FROM trailing_stop_log WHERE trade_id = ?').get(tradeId) as
        | { notes: string | null }
        | undefined
    )?.notes;
    expect(notes ?? null).toBeNull();

    db.close();
  });

  it('hasSplitInRange ignores dividend rows and matches split rows', () => {
    const db = getDb({ path: dbPath });
    migrate(db);

    db.prepare(
      `INSERT INTO corporate_actions (symbol, ex_date, type, factor, source)
       VALUES ('DIV', '2026-05-05', 'dividend', 1, 'yahoo')`,
    ).run();
    expect(hasSplitInRange('DIV', '2026-05-01', '2026-05-06', db)).toBe(false);

    db.prepare(
      `INSERT INTO corporate_actions (symbol, ex_date, type, factor, source)
       VALUES ('DIV', '2026-05-05', 'split', 2, 'yahoo')`,
    ).run();
    expect(hasSplitInRange('DIV', '2026-05-01', '2026-05-06', db)).toBe(true);

    db.close();
  });
});
