/**
 * Human-in-the-loop GTT tickets for the briefing (decision support only).
 * Eligible: OPEN AI_PICK paper trades when regime is BULL_TRENDING, within a
 * 20% experimental sleeve. Never places orders.
 */

import type { Database as DatabaseType } from 'better-sqlite3';
import { getDb, getLatestHoldings, getOpenPaperTrades, resolveBookValueInr } from '../db/index.js';
import type { PaperTradeRow } from '../db/queries.js';
import { getRegimeForCalendarDate } from '../db/regime-queries.js';

/** First-activation sleeve from docs/gtt-activation-criteria.md Gate 4. */
export const GTT_EXPERIMENTAL_SLEEVE_PCT = 20;

/** Live sleeve is AI_PICK-only until other types clear Gates 1+2. */
export const GTT_ELIGIBLE_SIGNAL_TYPE = 'AI_PICK' as const;

/**
 * Historical Gate 3 blackout admission (pre-fail-closed). Never suggest a live GTT.
 * @see docs/gtt-activation-criteria.md
 */
export const GTT_EXCLUDED_SYMBOLS = new Set(['LTF']);

export type GttTicketSide = 'BUY_ENTRY' | 'SELL_PROTECTIVE';

export interface GttTicket {
  paperTradeId: number;
  symbol: string;
  side: GttTicketSide;
  qty: number | null;
  entryPrice: number;
  stopLoss: number;
  target: number;
  weightPct: number | null;
  notionalInr: number | null;
  trailRaisedToday: boolean;
  inKiteHoldings: boolean;
  notes: string[];
}

export interface GttSuggestResult {
  regime: string | null;
  regimeEligible: boolean;
  bookValueInr: number;
  sleeveCapInr: number;
  sleeveUsedInr: number;
  tickets: GttTicket[];
  skipped: Array<{ symbol: string; reason: string }>;
}

function esc(s: string | number | undefined | null): string {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtInr(n: number): string {
  return `₹${Math.round(n).toLocaleString('en-IN')}`;
}

/** Derive CNC qty from paper weight × book / entry (floor). */
export function qtyFromWeight(
  bookValueInr: number,
  weightPct: number | null | undefined,
  entryPrice: number,
): number | null {
  if (weightPct == null || weightPct <= 0 || entryPrice <= 0 || bookValueInr <= 0) return null;
  const qty = Math.floor((bookValueInr * (weightPct / 100)) / entryPrice);
  return qty > 0 ? qty : null;
}

/**
 * Protective SELL when stop is below entry (normal long risk).
 * BUY_ENTRY when stop has trailed above entry (lock-in) — operator must not
 * place a naive buy-at-stop; ticket notes that case.
 */
export function ticketSide(entryPrice: number, stopLoss: number): GttTicketSide {
  return stopLoss < entryPrice ? 'SELL_PROTECTIVE' : 'BUY_ENTRY';
}

export function buildGttTickets(date: string, db: DatabaseType = getDb()): GttSuggestResult {
  const regimeRow = getRegimeForCalendarDate(date, db);
  const regime = regimeRow?.regime ?? null;
  const regimeEligible = regime === 'BULL_TRENDING';
  const book = resolveBookValueInr(db);
  const bookValueInr = book.bookValueInr;
  const sleeveCapInr = bookValueInr * (GTT_EXPERIMENTAL_SLEEVE_PCT / 100);
  const holdings = new Set(
    getLatestHoldings(db)
      .filter((h) => h.qty > 0)
      .map((h) => h.symbol.toUpperCase()),
  );

  const skipped: GttSuggestResult['skipped'] = [];
  if (!regimeEligible) {
    return {
      regime,
      regimeEligible: false,
      bookValueInr,
      sleeveCapInr,
      sleeveUsedInr: 0,
      tickets: [],
      skipped: [
        {
          symbol: '—',
          reason: `regime ${regime ?? 'missing'} — GTT tickets only when BULL_TRENDING`,
        },
      ],
    };
  }

  const opens = getOpenPaperTrades(db).filter(
    (t) => t.signalType === GTT_ELIGIBLE_SIGNAL_TYPE,
  ) as PaperTradeRow[];

  const tickets: GttTicket[] = [];
  let sleeveUsedInr = 0;

  for (const t of opens) {
    const symbol = t.symbol.toUpperCase();
    if (GTT_EXCLUDED_SYMBOLS.has(symbol)) {
      skipped.push({ symbol, reason: 'Gate 3 historical blackout exclusion' });
      continue;
    }
    if (t.pricingStatus === 'UNPRICED') {
      skipped.push({ symbol, reason: 'UNPRICED — resolve quotes before any ticket' });
      continue;
    }

    const weightPct = t.positionWeightPct ?? null;
    const qty = qtyFromWeight(bookValueInr, weightPct, t.entryPrice);
    const notionalInr =
      qty != null
        ? qty * t.entryPrice
        : weightPct != null
          ? (bookValueInr * weightPct) / 100
          : null;

    if (notionalInr != null && sleeveUsedInr + notionalInr > sleeveCapInr + 1e-6) {
      skipped.push({
        symbol,
        reason: `would exceed ${GTT_EXPERIMENTAL_SLEEVE_PCT}% sleeve (${fmtInr(sleeveCapInr)})`,
      });
      continue;
    }

    const side = ticketSide(t.entryPrice, t.stopLoss);
    const notes: string[] = [];
    if (side === 'BUY_ENTRY' && t.stopLoss >= t.entryPrice) {
      notes.push(
        'Stop ≥ entry (trail lock-in) — do not place a BUY GTT at stop; review protective/update only',
      );
    }
    if (t.stopRaisedToday === 1) {
      notes.push(
        `Trail raised today — if a GTT exists, update trigger to ₹${t.stopLoss.toFixed(2)}`,
      );
    }
    if (holdings.has(symbol)) {
      notes.push('Already in broker holdings — prefer protective SELL GTT, not a new BUY');
    } else {
      notes.push('Not in latest broker holdings snapshot — paper long only until you buy CNC');
    }

    tickets.push({
      paperTradeId: t.id,
      symbol,
      side,
      qty,
      entryPrice: t.entryPrice,
      stopLoss: t.stopLoss,
      target: t.target,
      weightPct,
      notionalInr,
      trailRaisedToday: t.stopRaisedToday === 1,
      inKiteHoldings: holdings.has(symbol),
      notes,
    });
    if (notionalInr != null) sleeveUsedInr += notionalInr;
  }

  return {
    regime,
    regimeEligible: true,
    bookValueInr,
    sleeveCapInr,
    sleeveUsedInr,
    tickets,
    skipped,
  };
}

/** Pre-rendered HTML block for composeBriefing; empty string when nothing to show. */
export function renderGttSuggestBriefingBlock(date: string, db: DatabaseType = getDb()): string {
  const result = buildGttTickets(date, db);
  if (!result.regimeEligible && result.tickets.length === 0) {
    return `
  <section class="card gtt-suggest-card" aria-label="Experimental GTT tickets">
    <h2 class="h">Experimental GTT tickets (do not auto-place)</h2>
    <p class="muted">Sleeve idle: ${esc(result.skipped[0]?.reason ?? 'regime not BULL_TRENDING')}.</p>
  </section>`;
  }

  if (result.tickets.length === 0 && result.skipped.length === 0) {
    return `
  <section class="card gtt-suggest-card" aria-label="Experimental GTT tickets">
    <h2 class="h">Experimental GTT tickets (do not auto-place)</h2>
    <p class="muted">No OPEN AI_PICK paper trades. Regime ${esc(result.regime)} — sleeve cap ${esc(fmtInr(result.sleeveCapInr))} (${GTT_EXPERIMENTAL_SLEEVE_PCT}% of book).</p>
  </section>`;
  }

  const rows = result.tickets
    .map((t) => {
      const sideLabel = t.side === 'SELL_PROTECTIVE' ? 'SELL protective' : 'BUY / review';
      return `<tr>
        <td>${esc(t.symbol)}</td>
        <td>${esc(sideLabel)}</td>
        <td>${t.qty != null ? esc(t.qty) : '—'}</td>
        <td>${esc(t.entryPrice.toFixed(2))}</td>
        <td>${esc(t.stopLoss.toFixed(2))}</td>
        <td>${esc(t.target.toFixed(2))}</td>
        <td>${t.weightPct != null ? esc(`${t.weightPct.toFixed(1)}%`) : '—'}</td>
        <td>${esc(t.notes.join('; '))}</td>
      </tr>`;
    })
    .join('\n');

  const skippedHtml =
    result.skipped.length > 0
      ? `<p class="muted">Skipped: ${esc(result.skipped.map((s) => `${s.symbol} (${s.reason})`).join('; '))}</p>`
      : '';

  return `
  <section class="card gtt-suggest-card" aria-label="Experimental GTT tickets">
    <h2 class="h">Experimental GTT tickets (do not auto-place)</h2>
    <p class="muted">AI_PICK only · regime ${esc(result.regime)} · sleeve ${esc(fmtInr(result.sleeveUsedInr))} / ${esc(fmtInr(result.sleeveCapInr))} (${GTT_EXPERIMENTAL_SLEEVE_PCT}% of book ${esc(fmtInr(result.bookValueInr))}). Place via Kite (manual or MCP approval) — pipeline does not route orders.</p>
    <table class="gtt-suggest-table">
      <thead>
        <tr>
          <th>Symbol</th><th>Side</th><th>Qty</th><th>Entry</th><th>Stop / trigger</th><th>Target</th><th>Weight</th><th>Notes</th>
        </tr>
      </thead>
      <tbody>
        ${rows || '<tr><td colspan="8">None</td></tr>'}
      </tbody>
    </table>
    ${skippedHtml}
  </section>`;
}
