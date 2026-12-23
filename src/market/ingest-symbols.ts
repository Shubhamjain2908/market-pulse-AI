/**
 * Default symbol universe for daily quote ingest and technical enrichment:
 * watchlist + latest portfolio holdings + open paper trades + benchmark indices.
 */

import type { Database as DatabaseType } from 'better-sqlite3';
import { getMomentumUniverseSymbols, loadPortfolio, loadWatchlist } from '../config/loaders.js';
import { getDistinctOpenPaperTradeSymbols, getLatestHoldings } from '../db/index.js';
import { BENCHMARK_QUOTE_SYMBOLS, GLOBAL_MACRO_QUOTE_SYMBOLS } from './benchmarks.js';

/**
 * Union of symbols from `config/watchlist.json`, all buckets in
 * `config/momentum-universe.json`, `config/portfolio.json` holdings, the
 * latest `portfolio_holdings` DB snapshot, and OPEN `paper_trades` —
 * deduped, uppercased, sorted.
 * Used by `mp ingest -s all` so fundamentals (and the rest of stage-1 ingest)
 * cover the same equity set without index/macro tickers.
 */
export function getIngestAllEquitySymbolsUnion(db: DatabaseType): string[] {
  const set = new Set<string>();
  for (const s of loadWatchlist().symbols) {
    set.add(s.toUpperCase());
  }
  try {
    for (const s of getMomentumUniverseSymbols()) {
      set.add(s);
    }
  } catch {
    // Optional until config/momentum-universe.json exists in a clone.
  }
  for (const h of loadPortfolio().holdings) {
    set.add(h.symbol.toUpperCase());
  }
  for (const h of getLatestHoldings(db)) {
    set.add(h.symbol.toUpperCase());
  }
  for (const s of getDistinctOpenPaperTradeSymbols(db)) {
    set.add(s);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

/**
 * When `explicit` is omitted, merges watchlist symbols with holdings, OPEN
 * paper-trade symbols, momentum universe, and benchmark tickers. OPEN paper
 * symbols stay priced after leaving holdings so evaluate never freezes UNPRICED.
 */
export function defaultIngestSymbolUniverse(db: DatabaseType, explicit?: string[]): string[] {
  const base = (explicit ?? loadWatchlist().symbols).map((s) => s.toUpperCase());
  const holdingSyms = getLatestHoldings(db).map((h) => h.symbol.toUpperCase());
  const openPaperSyms = getDistinctOpenPaperTradeSymbols(db);
  let momentumSyms: string[] = [];
  try {
    momentumSyms = getMomentumUniverseSymbols();
  } catch {
    // Optional until config/momentum-universe.json is committed in new clones.
  }
  return [
    ...new Set([
      ...base,
      ...holdingSyms,
      ...openPaperSyms,
      ...momentumSyms,
      ...BENCHMARK_QUOTE_SYMBOLS,
      ...GLOBAL_MACRO_QUOTE_SYMBOLS,
    ]),
  ];
}
