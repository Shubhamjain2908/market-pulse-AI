/**
 * Portfolio Sync agent. Pulls today's holdings into `portfolio_holdings` from
 * one or more brokers (PORTFOLIO_SOURCES, comma list):
 *
 *   kite     → Zerodha Kite Connect (live holdings + LTP)
 *   groww    → Groww Trade API holdings
 *   indmoney → INDmoney / INDstocks holdings
 *   manual   → config/portfolio.json (static, edit by hand)
 *
 * Rows from all sources are merged by symbol (summed qty, weighted average
 * price) and written as one snapshot. Fail-safe: if some brokers fail, the
 * successful brokers update normally and the failed brokers keep their prior
 * snapshot rows (so holdings never look sold). All-fail keeps the old snapshot.
 */

import type { Database as DatabaseType } from 'better-sqlite3';
import { config, type PortfolioSource, resolvePortfolioSources } from '../config/env.js';
import { loadPortfolio } from '../config/loaders.js';
import {
  getDb,
  getLatestHoldings,
  type PortfolioHoldingRow,
  sumHoldingsBookValueInr,
  upsertHoldings,
} from '../db/index.js';
import { isoDateIst } from '../ingestors/base/dates.js';
import { GrowwClient } from '../ingestors/groww/client.js';
import { IndMoneyClient } from '../ingestors/indmoney/client.js';
import { KiteApiError, KiteClient } from '../ingestors/kite/client.js';
import { child } from '../logger.js';

const log = child({ component: 'portfolio-sync' });

export interface PortfolioSyncResult {
  date: string;
  /** `sources.join('+')` — kept for backwards compatibility. */
  source: string;
  sources: PortfolioSource[];
  /** Sources that failed this run; their prior rows were carried forward. */
  failedSources: PortfolioSource[];
  holdingsCount: number;
  totalValue: number;
  totalPnl: number;
  totalPnlPct: number;
}

export async function runPortfolioSync(
  opts: { date?: string; dryRun?: boolean } = {},
): Promise<PortfolioSyncResult> {
  const date = opts.date ?? isoDateIst();
  const sources = resolvePortfolioSources(config);
  const db = getDb();

  const perSource: PortfolioHoldingRow[] = [];
  const failures: Array<{ source: PortfolioSource; error: string }> = [];
  for (const source of sources) {
    try {
      const rows = await fetchSourceHoldings(source, date, db);
      log.info({ date, source, holdings: rows.length }, 'broker holdings fetched');
      perSource.push(...rows);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failures.push({ source, error: message });
      log.warn({ date, source, err: message }, 'broker holdings fetch failed');
    }
  }
  if (failures.length === sources.length) {
    throw new Error(
      `portfolio-sync failed: all configured sources failed (${failures
        .map((f) => `${f.source}: ${f.error}`)
        .join('; ')})`,
    );
  }
  const failedSources = failures.map((f) => f.source);
  let carriedForward: PortfolioHoldingRow[] = [];
  if (failedSources.length > 0) {
    const priorRows = getLatestHoldings(db);
    carriedForward = recoverPriorRowsForFailedSources(priorRows, new Set(failedSources), date);
    log.warn(
      {
        date,
        failedSources,
        carriedForwardRows: carriedForward.length,
      },
      'some brokers failed; continuing with available sources and prior rows for failed brokers',
    );
  }
  const rows = mergeHoldingsBySymbol([...perSource, ...carriedForward], date, db).filter(
    (r) => r.qty > 0,
  );

  if (opts.dryRun) {
    log.info({ date, sources, rows }, 'portfolio sync dry-run — DB not updated');
  } else {
    upsertHoldings(rows, db);
  }

  const totalValue = sumHoldingsBookValueInr(rows);
  const totalPnl = rows.reduce((s, r) => s + (r.pnl ?? 0), 0);
  const totalCost = rows.reduce((s, r) => s + r.qty * r.avgPrice, 0);
  const totalPnlPct = totalCost > 0 ? (totalPnl / totalCost) * 100 : 0;
  const sourceLabel = sources.join('+');

  log.info(
    {
      date,
      sources,
      failedSources,
      holdings: rows.length,
      totalValue,
      totalPnl,
      totalPnlPct,
      dryRun: opts.dryRun ?? false,
    },
    'portfolio sync complete',
  );

  return {
    date,
    source: sourceLabel,
    sources,
    failedSources,
    holdingsCount: rows.length,
    totalValue,
    totalPnl,
    totalPnlPct,
  };
}

async function fetchSourceHoldings(
  source: PortfolioSource,
  date: string,
  db: DatabaseType,
): Promise<PortfolioHoldingRow[]> {
  switch (source) {
    case 'kite':
      return fetchKiteHoldings(date, db);
    case 'groww':
      return fetchGrowwHoldings(date);
    case 'indmoney':
      return fetchIndMoneyHoldings(date);
    default:
      return readManualHoldings(date, db);
  }
}

async function fetchKiteHoldings(date: string, db: DatabaseType): Promise<PortfolioHoldingRow[]> {
  const token = resolveKiteAccessToken(db, config.KITE_ACCESS_TOKEN);
  if (!token) {
    throw new Error(
      'PORTFOLIO_SOURCES includes kite but no access token found. Save config.kite_access_token via auth server or set KITE_ACCESS_TOKEN.',
    );
  }
  const client = new KiteClient({ accessToken: token });
  let holdings: Awaited<ReturnType<KiteClient['getHoldings']>>;
  try {
    holdings = await client.getHoldings();
  } catch (err) {
    if (err instanceof KiteApiError && err.isTokenExpired()) {
      throw new Error(
        'Kite access_token has expired. Refresh via /auth/kite or `pnpm cli kite-login` (tokens expire ~6 AM IST daily).',
      );
    }
    throw err;
  }

  return holdings
    .filter((h) => h.quantity > 0 && h.tradingsymbol.trim() !== '')
    .map<PortfolioHoldingRow>((h) => {
      const pnl = h.pnl;
      const pnlPct = h.average_price > 0 ? (h.last_price / h.average_price - 1) * 100 : 0;
      return {
        symbol: h.tradingsymbol.toUpperCase(),
        exchange: h.exchange,
        asOf: date,
        qty: h.quantity,
        avgPrice: h.average_price,
        lastPrice: h.last_price,
        pnl,
        pnlPct,
        dayChange: h.day_change ?? null,
        dayChangePct: h.day_change_percentage ?? null,
        product: h.product ?? null,
        source: 'kite',
        raw: JSON.stringify(h),
      };
    });
}

async function fetchGrowwHoldings(date: string): Promise<PortfolioHoldingRow[]> {
  const client = new GrowwClient();
  const holdings = await client.getHoldings();
  return holdings
    .filter((h) => h.quantity > 0 && h.trading_symbol.trim() !== '')
    .map<PortfolioHoldingRow>((h) => ({
      symbol: h.trading_symbol.toUpperCase(),
      exchange: 'NSE',
      asOf: date,
      qty: h.quantity,
      avgPrice: h.average_price,
      lastPrice: null,
      pnl: null,
      pnlPct: null,
      dayChange: null,
      dayChangePct: null,
      product: 'CNC',
      source: 'groww',
      raw: JSON.stringify(h),
    }));
}

async function fetchIndMoneyHoldings(date: string): Promise<PortfolioHoldingRow[]> {
  const client = new IndMoneyClient();
  const holdings = await client.getHoldings();
  return holdings
    .filter((h) => h.total_qty > 0 && h.symbol.trim() !== '')
    .map<PortfolioHoldingRow>((h) => ({
      symbol: h.symbol.toUpperCase(),
      exchange: 'NSE',
      asOf: date,
      qty: h.total_qty,
      avgPrice: h.avg_price,
      lastPrice: null,
      pnl: null,
      pnlPct: null,
      dayChange: null,
      dayChangePct: null,
      product: 'CNC',
      source: 'indmoney',
      raw: JSON.stringify(h),
    }));
}

export function resolveKiteAccessToken(db: DatabaseType, envToken?: string): string {
  const row = db
    .prepare("SELECT value FROM config WHERE key = 'kite_access_token' LIMIT 1")
    .get() as { value: string | null } | undefined;
  const fromDb = row?.value?.trim() ?? '';
  if (fromDb) return fromDb;
  return envToken?.trim() ?? '';
}

function readManualHoldings(date: string, _db: DatabaseType): PortfolioHoldingRow[] {
  const portfolio = loadPortfolio();
  return portfolio.holdings.map<PortfolioHoldingRow>((h) => ({
    symbol: h.symbol.toUpperCase(),
    exchange: 'NSE',
    asOf: date,
    qty: h.qty,
    avgPrice: h.avgPrice,
    lastPrice: null,
    pnl: null,
    pnlPct: null,
    dayChange: null,
    dayChangePct: null,
    product: null,
    source: 'manual',
    raw: null,
  }));
}

function resolveManualPnl(
  symbol: string,
  avgPrice: number,
  qty: number,
  date: string,
  db: DatabaseType,
): Pick<PortfolioHoldingRow, 'lastPrice' | 'pnl' | 'pnlPct'> {
  const row = db
    .prepare(
      `
      SELECT close
      FROM quotes
      WHERE symbol = ? AND date <= ?
      ORDER BY date DESC
      LIMIT 1
    `,
    )
    .get(symbol, date) as { close?: number } | undefined;
  const lastPrice = row?.close ?? null;
  if (lastPrice == null || avgPrice <= 0) {
    return { lastPrice: null, pnl: null, pnlPct: null };
  }
  const pnl = (lastPrice - avgPrice) * qty;
  const pnlPct = (lastPrice / avgPrice - 1) * 100;
  return { lastPrice, pnl, pnlPct };
}

export function mergeHoldingsBySymbol(
  rows: PortfolioHoldingRow[],
  date: string,
  db: DatabaseType,
): PortfolioHoldingRow[] {
  const groups = new Map<string, PortfolioHoldingRow[]>();
  for (const r of rows) {
    const symbol = r.symbol.trim().toUpperCase();
    if (!symbol) continue;
    const list = groups.get(symbol);
    if (list) list.push({ ...r, symbol });
    else groups.set(symbol, [{ ...r, symbol }]);
  }

  const merged: PortfolioHoldingRow[] = [];
  for (const [symbol, group] of groups) {
    const first = group[0] as PortfolioHoldingRow;
    if (group.length === 1) {
      const r = first;
      if (r.lastPrice != null) {
        merged.push(r);
      } else {
        merged.push({ ...r, ...resolveManualPnl(symbol, r.avgPrice, r.qty, date, db) });
      }
      continue;
    }
    const qty = group.reduce((s, r) => s + r.qty, 0);
    const avgPrice =
      qty > 0 ? group.reduce((s, r) => s + r.qty * r.avgPrice, 0) / qty : first.avgPrice;
    const priced = resolveManualPnl(symbol, avgPrice, qty, date, db);
    const lastPrice = group.find((r) => r.lastPrice != null)?.lastPrice ?? priced.lastPrice;
    const pnl = lastPrice != null && avgPrice > 0 ? (lastPrice - avgPrice) * qty : null;
    const pnlPct = lastPrice != null && avgPrice > 0 ? (lastPrice / avgPrice - 1) * 100 : null;
    const allDayChange = group.every((r) => r.dayChange != null);
    const dayChange = allDayChange ? group.reduce((s, r) => s + (r.dayChange ?? 0), 0) : null;
    const allDayChangePct = group.every((r) => r.dayChangePct != null);
    const dayChangePct =
      allDayChangePct && qty > 0
        ? group.reduce((s, r) => s + (r.dayChangePct ?? 0) * r.qty, 0) / qty
        : null;
    const source = [...new Set(group.map((r) => r.source))].sort().join('+');
    const raw = JSON.stringify(
      group.map((g) => ({
        source: g.source,
        qty: g.qty,
        avgPrice: g.avgPrice,
        raw: g.raw ? parseJsonOrNull(g.raw) : null,
      })),
    );
    merged.push({
      symbol,
      exchange: first.exchange,
      asOf: date,
      qty,
      avgPrice,
      lastPrice,
      pnl,
      pnlPct,
      dayChange,
      dayChangePct,
      product: first.product ?? null,
      source,
      raw,
    });
  }
  return merged;
}

function parseJsonOrNull(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    // ponytail: raw is only kept for forensics; unrecognised text stays as-is
    return raw;
  }
}

interface RawMergeEntry {
  source?: unknown;
  qty?: unknown;
  avgPrice?: unknown;
  raw?: unknown;
}

/**
 * Rebuild last-known rows for brokers that failed this run. Single-source
 * rows are copied as-is; merged rows are split using the per-source entries
 * stored in `raw` by `mergeHoldingsBySymbol`. Prices are cleared so the
 * rows get re-priced from today's quotes during the merge.
 */
function recoverPriorRowsForFailedSources(
  priorRows: PortfolioHoldingRow[],
  failedSources: Set<PortfolioSource>,
  date: string,
): PortfolioHoldingRow[] {
  const recovered: PortfolioHoldingRow[] = [];
  for (const row of priorRows) {
    const rowSources = row.source.split('+').map((s) => s.trim()) as PortfolioSource[];
    const failedInRow = rowSources.filter((s) => failedSources.has(s));
    if (failedInRow.length === 0) continue;

    if (rowSources.length === 1) {
      const source = rowSources[0] as PortfolioSource;
      recovered.push({
        symbol: row.symbol.toUpperCase(),
        exchange: row.exchange,
        asOf: date,
        qty: row.qty,
        avgPrice: row.avgPrice,
        lastPrice: null,
        pnl: null,
        pnlPct: null,
        dayChange: null,
        dayChangePct: null,
        product: row.product ?? null,
        source,
        raw: row.raw ?? null,
      });
      continue;
    }

    const entries = parseRawEntries(row.raw);
    if (!entries) {
      log.warn(
        { symbol: row.symbol, source: row.source },
        'cannot split prior merged holding for failed broker recovery; skipped',
      );
      continue;
    }
    for (const entry of entries) {
      if (typeof entry.source !== 'string') continue;
      const source = entry.source as PortfolioSource;
      if (!failedSources.has(source)) continue;
      const fallback = extractBrokerQtyAvg(source, entry.raw);
      const qty = numberOrNull(entry.qty) ?? fallback.qty;
      const avgPrice = numberOrNull(entry.avgPrice) ?? fallback.avgPrice;
      if (qty == null || avgPrice == null) continue;
      recovered.push({
        symbol: row.symbol.toUpperCase(),
        exchange: row.exchange,
        asOf: date,
        qty,
        avgPrice,
        lastPrice: null,
        pnl: null,
        pnlPct: null,
        dayChange: null,
        dayChangePct: null,
        product: row.product ?? null,
        source,
        raw: serializeRaw(entry.raw),
      });
    }
  }
  return recovered;
}

function parseRawEntries(raw: string | null | undefined): RawMergeEntry[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as RawMergeEntry[]) : null;
  } catch {
    return null;
  }
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Fallback for older merged rows whose raw entries lack qty/avgPrice. */
function extractBrokerQtyAvg(
  source: PortfolioSource,
  raw: unknown,
): { qty: number | null; avgPrice: number | null } {
  if (!raw || typeof raw !== 'object') return { qty: null, avgPrice: null };
  const obj = raw as Record<string, unknown>;
  const qtyKey = source === 'indmoney' ? 'total_qty' : 'quantity';
  const avgKey = source === 'indmoney' ? 'avg_price' : 'average_price';
  return { qty: numberOrNull(obj[qtyKey]), avgPrice: numberOrNull(obj[avgKey]) };
}

function serializeRaw(raw: unknown): string | null {
  if (raw == null) return null;
  return typeof raw === 'string' ? raw : JSON.stringify(raw);
}
