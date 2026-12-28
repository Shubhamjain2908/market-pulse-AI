/**
 * NSE daily delivery volume ingest from `sec_bhavdata_full_DDMMYYYY.csv`.
 * Only EQ-series rows for tracked `symbols` are stored. Fail-open on HTTP errors
 * (holidays / not-yet-published files return 404).
 */

import type { Database as DatabaseType } from 'better-sqlite3';
import { getDb } from '../db/connection.js';
import { child } from '../logger.js';
import { isoDateIst } from './base/dates.js';

const log = child({ component: 'nse-delivery' });

export const NSE_DELIVERY_URL_BASE =
  'https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_';
export const NSE_DELIVERY_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36';

export interface NseDeliveryRow {
  symbol: string;
  date: string;
  ttlTrdQnty: number | null;
  turnoverLacs: number | null;
  delivQty: number | null;
  delivPer: number | null;
}

export interface IngestNseDeliveryOptions {
  /** ISO date YYYY-MM-DD of the trading session. Defaults to today IST. */
  date?: string;
  db?: DatabaseType;
  /** Test seam: override global fetch. */
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Test seam: override tracked symbol list. */
  trackedSymbols?: Iterable<string>;
}

export interface IngestNseDeliveryResult {
  date: string;
  rowsFetched: number;
  written: number;
  skippedNotTracked: number;
  skippedDateMismatch: number;
  failed: boolean;
  /** Human-readable reason when `failed` is true. */
  error?: string;
}

const MONTHS: Record<string, string> = {
  jan: '01',
  feb: '02',
  mar: '03',
  apr: '04',
  may: '05',
  jun: '06',
  jul: '07',
  aug: '08',
  sep: '09',
  oct: '10',
  nov: '11',
  dec: '12',
};

/** Parse NSE dates like `28-Dec-2026` (or ISO) to YYYY-MM-DD. */
export function parseNseBhavDate(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(t);
  if (!m) return null;
  const mm = MONTHS[m[2]?.toLowerCase() ?? ''];
  if (!mm) return null;
  const dd = (m[1] ?? '').padStart(2, '0');
  return `${m[3]}-${mm}-${dd}`;
}

function parseNum(raw: string | undefined): number | null {
  if (raw == null) return null;
  const t = raw.trim();
  if (!t || t === '-') return null;
  const n = Number(t.replaceAll(',', ''));
  return Number.isFinite(n) ? n : null;
}

function parseNullableInt(raw: string | undefined): number | null {
  const n = parseNum(raw);
  return n == null ? null : Math.trunc(n);
}

/**
 * Parse `sec_bhavdata_full` CSV into EQ-series rows. All cells are trimmed
 * because NSE pads values with leading spaces after commas.
 */
export function parseNseBhavdataCsv(csv: string): NseDeliveryRow[] {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];

  const header = (lines[0] ?? '').split(',').map((c) => c.trim().toUpperCase());
  const idx = (name: string): number => header.indexOf(name);
  const iSymbol = idx('SYMBOL');
  const iSeries = idx('SERIES');
  const iDate = idx('DATE1');
  const iTtl = idx('TTL_TRD_QNTY');
  const iTurnover = idx('TURNOVER_LACS');
  const iDelivQty = idx('DELIV_QTY');
  const iDelivPer = idx('DELIV_PER');
  if (iSymbol < 0 || iSeries < 0 || iDate < 0) return [];

  const rows: NseDeliveryRow[] = [];
  for (const line of lines.slice(1)) {
    const cells = line.split(',').map((c) => c.trim());
    if (cells[iSeries] !== 'EQ') continue;
    const symbol = (cells[iSymbol] ?? '').toUpperCase();
    if (!symbol) continue;
    const date = parseNseBhavDate(cells[iDate] ?? '');
    if (!date) continue;
    rows.push({
      symbol,
      date,
      ttlTrdQnty: iTtl >= 0 ? parseNullableInt(cells[iTtl]) : null,
      turnoverLacs: iTurnover >= 0 ? parseNum(cells[iTurnover]) : null,
      delivQty: iDelivQty >= 0 ? parseNullableInt(cells[iDelivQty]) : null,
      delivPer: iDelivPer >= 0 ? parseNum(cells[iDelivPer]) : null,
    });
  }
  return rows;
}

function loadTrackedSymbols(db: DatabaseType): Set<string> {
  const rows = db.prepare('SELECT symbol FROM symbols').all() as Array<{ symbol: string }>;
  return new Set(rows.map((r) => r.symbol.toUpperCase()));
}

export async function ingestNseDelivery(
  opts: IngestNseDeliveryOptions = {},
): Promise<IngestNseDeliveryResult> {
  const date = opts.date ?? isoDateIst();
  const db = opts.db ?? getDb();
  const result: IngestNseDeliveryResult = {
    date,
    rowsFetched: 0,
    written: 0,
    skippedNotTracked: 0,
    skippedDateMismatch: 0,
    failed: false,
  };

  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!dateMatch) {
    log.warn({ date }, 'nse delivery ingest skipped: invalid ISO date');
    result.failed = true;
    result.error = `invalid ISO date: ${date}`;
    return result;
  }
  const ddmmyyyy = `${dateMatch[3]}${dateMatch[2]}${dateMatch[1]}`;
  const url = `${NSE_DELIVERY_URL_BASE}${ddmmyyyy}.csv`;
  const fetchImpl = opts.fetchImpl ?? fetch;

  let csv: string;
  try {
    const res = await fetchImpl(url, {
      headers: { 'User-Agent': NSE_DELIVERY_USER_AGENT },
      signal: opts.signal,
    });
    if (!res.ok) {
      log.warn(
        { date, url, status: res.status },
        res.status === 404
          ? 'nse delivery file unavailable (HTTP 404: holiday or not yet uploaded)'
          : `nse delivery fetch failed (HTTP ${res.status})`,
      );
      result.failed = true;
      result.error = res.status === 404 ? 'HTTP 404: file not published' : `HTTP ${res.status}`;
      return result;
    }
    csv = await res.text();
  } catch (err) {
    log.warn({ date, err: (err as Error).message }, 'nse delivery fetch failed');
    result.failed = true;
    result.error = (err as Error).message;
    return result;
  }

  const parsed = parseNseBhavdataCsv(csv);
  result.rowsFetched = parsed.length;
  const sessionRows = parsed.filter((r) => r.date === date);
  const dateMismatch = parsed.length - sessionRows.length;
  if (dateMismatch > 0) {
    log.warn(
      { date, dateMismatch },
      'nse delivery rows rejected: DATE1 does not match the requested session',
    );
    result.skippedDateMismatch = dateMismatch;
  }
  if (parsed.length > 0 && sessionRows.length === 0) {
    result.failed = true;
    result.error = `DATE1 mismatch for all ${parsed.length} rows (requested ${date})`;
    return result;
  }
  const tracked = opts.trackedSymbols
    ? new Set([...opts.trackedSymbols].map((s) => s.toUpperCase()))
    : loadTrackedSymbols(db);
  const rows = sessionRows.filter((r) => tracked.has(r.symbol));
  result.skippedNotTracked = sessionRows.length - rows.length;

  const upsert = db.prepare(`
    INSERT INTO nse_delivery (symbol, date, ttl_trd_qnty, turnover_lacs, deliv_qty, deliv_per)
    VALUES (@symbol, @date, @ttlTrdQnty, @turnoverLacs, @delivQty, @delivPer)
    ON CONFLICT(symbol, date) DO UPDATE SET
      ttl_trd_qnty = excluded.ttl_trd_qnty,
      turnover_lacs = excluded.turnover_lacs,
      deliv_qty = excluded.deliv_qty,
      deliv_per = excluded.deliv_per
  `);
  const tx = db.transaction((batch: NseDeliveryRow[]) => {
    for (const r of batch) upsert.run(r);
  });
  tx(rows);
  result.written = rows.length;

  log.info(
    {
      date,
      rowsFetched: result.rowsFetched,
      written: result.written,
      skippedNotTracked: result.skippedNotTracked,
    },
    'nse delivery ingest complete',
  );
  return result;
}
