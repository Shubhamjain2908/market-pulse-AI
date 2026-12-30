/**
 * Portfolio Sync agent. Pulls today's holdings into `portfolio_holdings` from
 * one or more brokers (PORTFOLIO_SOURCES, else PORTFOLIO_SOURCE):
 *
 *   kite     → Zerodha Kite Connect (live holdings + LTP)
 *   groww    → Groww Trade API holdings
 *   indmoney → INDmoney / INDstocks holdings
 *   manual   → config/portfolio.json (static, edit by hand)
 *
 * Rows from all sources are merged by symbol (summed qty, weighted average
 * price) and written as one snapshot. Fail-closed: if any broker throws, the
 * snapshot is not written, so stale-holdings protection still works.
 */

import type { Database as DatabaseType } from 'better-sqlite3';
import { config, type PortfolioSource, resolvePortfolioSources } from '../config/env.js';
import { loadPortfolio } from '../config/loaders.js';
import {
  getDb,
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
  for (const source of sources) {
    const rows = await fetchSourceHoldings(source, date, db);
    log.info({ date, source, holdings: rows.length }, 'broker holdings fetched');
    perSource.push(...rows);
  }
  const rows = mergeHoldingsBySymbol(perSource, date, db).filter((r) => r.qty > 0);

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
      return fetchKiteHoldings(date);
    case 'groww':
      return fetchGrowwHoldings(date, db);
    case 'indmoney':
      return fetchIndMoneyHoldings(date, db);
    default:
      return readManualHoldings(date, db);
  }
}

async function fetchKiteHoldings(date: string): Promise<PortfolioHoldingRow[]> {
  const db = getDb();
  const token = resolveKiteAccessToken(db, config.KITE_ACCESS_TOKEN);
  if (!token) {
    throw new Error(
      'PORTFOLIO_SOURCE=kite but no access token found. Save config.kite_access_token via auth server or set KITE_ACCESS_TOKEN.',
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
    .filter((h) => h.quantity > 0)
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

async function fetchGrowwHoldings(date: string, db: DatabaseType): Promise<PortfolioHoldingRow[]> {
  const client = new GrowwClient();
  const holdings = await client.getHoldings();
  return holdings
    .filter((h) => h.quantity > 0)
    .map<PortfolioHoldingRow>((h) => {
      const symbol = h.trading_symbol.toUpperCase();
      return {
        ...resolveManualPnl(symbol, h.average_price, h.quantity, date, db),
        symbol,
        exchange: 'NSE',
        asOf: date,
        qty: h.quantity,
        avgPrice: h.average_price,
        dayChange: null,
        dayChangePct: null,
        product: 'CNC',
        source: 'groww',
        raw: JSON.stringify(h),
      };
    });
}

async function fetchIndMoneyHoldings(
  date: string,
  db: DatabaseType,
): Promise<PortfolioHoldingRow[]> {
  const client = new IndMoneyClient();
  const holdings = await client.getHoldings();
  return holdings
    .filter((h) => h.total_qty > 0)
    .map<PortfolioHoldingRow>((h) => {
      const symbol = h.symbol.toUpperCase();
      return {
        ...resolveManualPnl(symbol, h.avg_price, h.total_qty, date, db),
        symbol,
        exchange: 'NSE',
        asOf: date,
        qty: h.total_qty,
        avgPrice: h.avg_price,
        dayChange: null,
        dayChangePct: null,
        product: 'CNC',
        source: 'indmoney',
        raw: JSON.stringify(h),
      };
    });
}

export function resolveKiteAccessToken(db: DatabaseType, envToken?: string): string {
  const row = db
    .prepare("SELECT value FROM config WHERE key = 'kite_access_token' LIMIT 1")
    .get() as { value: string | null } | undefined;
  const fromDb = row?.value?.trim() ?? '';
  if (fromDb) return fromDb;
  return envToken?.trim() ?? '';
}

function readManualHoldings(date: string, db: DatabaseType): PortfolioHoldingRow[] {
  const portfolio = loadPortfolio();
  return portfolio.holdings.map<PortfolioHoldingRow>((h) => ({
    ...resolveManualPnl(h.symbol.toUpperCase(), h.avgPrice, h.qty, date, db),
    symbol: h.symbol.toUpperCase(),
    exchange: 'NSE',
    asOf: date,
    qty: h.qty,
    avgPrice: h.avgPrice,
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
    const symbol = r.symbol.toUpperCase();
    const list = groups.get(symbol);
    if (list) list.push({ ...r, symbol });
    else groups.set(symbol, [{ ...r, symbol }]);
  }

  const merged: PortfolioHoldingRow[] = [];
  for (const [symbol, group] of groups) {
    if (group.length === 1) {
      merged.push(group[0] as PortfolioHoldingRow);
      continue;
    }
    const first = group[0] as PortfolioHoldingRow;
    const qty = group.reduce((s, r) => s + r.qty, 0);
    const avgPrice =
      qty > 0 ? group.reduce((s, r) => s + r.qty * r.avgPrice, 0) / qty : first.avgPrice;
    const lastPrice =
      group.find((r) => r.lastPrice != null)?.lastPrice ??
      resolveManualPnl(symbol, avgPrice, qty, date, db).lastPrice ??
      null;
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
