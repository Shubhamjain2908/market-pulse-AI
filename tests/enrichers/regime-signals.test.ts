import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  computeBreadthPctAboveSma200,
  pickVixCloseOnOrBefore,
} from '../../src/enrichers/regime-signals.js';

describe('pickVixCloseOnOrBefore', () => {
  const rows = [
    { date: '2026-06-10', close: 15.63 },
    { date: '2026-06-11', close: 15.61 },
    { date: '2026-06-12', close: 14.72 },
  ];

  it('returns exact session row when present', () => {
    const pick = pickVixCloseOnOrBefore(rows, '2026-06-11');
    expect(pick).toEqual({ row: { date: '2026-06-11', close: 15.61 }, stale: false });
  });

  it('carries forward latest close when session row is missing', () => {
    const pick = pickVixCloseOnOrBefore(rows, '2026-06-15');
    expect(pick).toEqual({ row: { date: '2026-06-12', close: 14.72 }, stale: true });
  });

  it('returns null when no history exists on or before date', () => {
    expect(pickVixCloseOnOrBefore(rows, '2026-06-01')).toBeNull();
  });
});

function makeSignalsDb(rows: Array<[string, string, string, number]>) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE signals (symbol TEXT, date TEXT, name TEXT, value REAL)');
  const insert = db.prepare('INSERT INTO signals (symbol, date, name, value) VALUES (?, ?, ?, ?)');
  for (const row of rows) insert.run(...row);
  return db;
}

describe('computeBreadthPctAboveSma200', () => {
  it('falls back to the latest signal date on or before the requested date', () => {
    const db = makeSignalsDb([
      ['AAA', '2026-12-30', 'close', 200],
      ['AAA', '2026-12-30', 'sma_200', 100],
      ['BBB', '2026-12-30', 'close', 50],
      ['BBB', '2026-12-30', 'sma_200', 100],
      ['AAA', '2026-12-31', 'close', 210],
      ['AAA', '2026-12-31', 'sma_200', 100],
      ['BBB', '2026-12-31', 'close', 50],
      ['BBB', '2026-12-31', 'sma_200', 100],
    ]);
    const r = computeBreadthPctAboveSma200(db, '2027-01-01');
    expect(r.signalDate).toBe('2026-12-31');
    expect(r.pct).toBeCloseTo(50, 5);
  });

  it('ignores macro and benchmark symbols', () => {
    const db = makeSignalsDb([
      ['AAA', '2026-12-31', 'close', 200],
      ['AAA', '2026-12-31', 'sma_200', 100],
      ['CRUDE_WTI', '2027-01-01', 'close', 50],
      ['CRUDE_WTI', '2027-01-01', 'sma_200', 100],
      ['NIFTY_50', '2027-01-01', 'close', 50],
      ['NIFTY_50', '2027-01-01', 'sma_200', 100],
    ]);
    const r = computeBreadthPctAboveSma200(db, '2027-01-01');
    expect(r.signalDate).toBe('2026-12-31');
    expect(r.pct).toBeCloseTo(100, 5);
  });

  it('returns null when only macro symbols have pairs', () => {
    const db = makeSignalsDb([
      ['CRUDE_WTI', '2027-01-01', 'close', 50],
      ['CRUDE_WTI', '2027-01-01', 'sma_200', 100],
    ]);
    expect(computeBreadthPctAboveSma200(db, '2027-01-01')).toEqual({
      pct: null,
      signalDate: null,
    });
  });
});
