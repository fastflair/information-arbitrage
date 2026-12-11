/**
 * DIP WATCH — "they bought, it fell, catch the rebound". Congress trades arrive weeks late, but the late
 * disclosure still tells you the price a well-informed buyer was willing to pay. When a stock later trades
 * well below that entry and starts turning up, that is a setup worth a look.
 *
 * Fires once per original buy when, within `lookbackDays` of the trade:
 *   minDipPct <= drawdown from entry <= maxDipPct   (deeper usually means something actually broke)
 *   and the last close is >= reboundPct above the lowest close of the last 5 sessions (turning up, not still falling)
 * Entry = the insider's reported price (Form 4) or the close on the trade date (Congress reports no price).
 * Backtest (683 House buys, 2024–26, 60 trading days, no costs): stocks ALREADY >= 10% below the member's entry on
 * disclosure day beat SPY by +10.4% on average (61% of the time, n=79); copying every disclosure: +2.1% (50%);
 * drops beyond ~20% stopped working. Hence the default 10–25% band and the disclosure-day bonus in scoring.
 * Small sample, one market regime: re-run `backtest` as history grows before trusting it with money.
 */
import type { Ctx } from '../context.ts';
import type { Scored, Signal } from '../types.ts';
import { isoDaysAgo } from '../context.ts';
import { dailyHistory, type Bar } from '../data/prices.ts';
import { refreshHighlights } from './highlights.ts';
import { runPicks } from './picks.ts';
import { runDipPaper } from './dipPaper.ts';

export interface DipCheck { entry: number; last: number; drawdownPct: number; low5: number; reboundPct: number; lowSinceEntry: number; date: string; drawdownAtDisclosurePct: number | null }

/** Pure: evaluate the bars after a buy. */
export function evaluateDip(bars: Bar[], tradeDate: string, entryPrice: number | null, filedDate?: string): DipCheck | null {
  const after = bars.filter((b) => b.date >= tradeDate.slice(0, 10));
  if (after.length < 2) return null;
  const entry = entryPrice ?? after[0].close;
  const last = after.at(-1)!;
  const low5 = Math.min(...after.slice(-5).map((b) => b.close));
  const atDisc = filedDate ? after.find((b) => b.date >= filedDate.slice(0, 10)) : undefined;
  return {
    drawdownAtDisclosurePct: atDisc ? Math.round((1 - atDisc.close / entry) * 1000) / 10 : null,
    entry, last: last.close, date: last.date, low5, lowSinceEntry: Math.min(...after.map((b) => b.close)),
    drawdownPct: Math.round((1 - last.close / entry) * 1000) / 10,
    reboundPct: Math.round((last.close / low5 - 1) * 1000) / 10,
  };
}

export const isDipSetup = (d: DipCheck, o: { minDipPct: number; maxDipPct: number; reboundPct: number }) =>
  d.drawdownPct >= o.minDipPct && d.drawdownPct <= o.maxDipPct && d.reboundPct >= o.reboundPct;

export async function runDips(ctx: Ctx): Promise<Signal[]> {
  const { cfg, db, log } = ctx;
  const o = cfg.dips;
  const buys = (db.raw.prepare(`SELECT id FROM signals WHERE side = 'buy' AND ticker IS NOT NULL AND event_date >= ? AND source IN (${o.sources.map(() => '?').join(',')}) AND COALESCE(score, 0) >= ?`)
    .all(isoDaysAgo(o.lookbackDays).slice(0, 10), ...o.sources, o.minOriginalScore) as Array<{ id: string }>)
    .map((r) => db.getSignal(r.id)!).filter((s) => !db.getSignal(`dip:${s.id}`));
  const byTicker = new Map<string, Scored[]>();
  for (const s of buys) byTicker.set(s.ticker!, [...(byTicker.get(s.ticker!) ?? []), s]);
  const out: Signal[] = [];
  for (const [ticker, list] of byTicker) {
    const earliest = list.map((s) => s.eventDate).sort()[0];
    const bars = await dailyHistory(ticker, earliest);
    if (!bars.length) continue;
    for (const s of list) {
      const d = evaluateDip(bars, s.eventDate, s.source === 'form4' ? s.price : null, s.filedDate);
      if (!d || !isDipSetup(d, o)) continue;
      out.push({
        id: `dip:${s.id}`, source: 'dip', detectedAt: new Date().toISOString(), eventDate: d.date, filedDate: s.filedDate,
        actor: s.actor, role: s.role, ticker, marketId: null, subject: s.subject, side: 'buy', usdMin: s.usdMin, usdMax: s.usdMax,
        price: d.last, sector: s.sector, link: s.link,
        data: { originalId: s.id, originalSource: s.source, originalScore: s.score, originalTradeDate: s.eventDate, entry: d.entry, drawdownPct: d.drawdownPct, drawdownAtDisclosurePct: d.drawdownAtDisclosurePct, reboundPct: d.reboundPct, low5: d.low5, buyersOnTicker: new Set(list.map((x) => x.actor)).size, committeeSectors: s.data.committeeSectors ?? [] },
      });
    }
  }
  let hl: Awaited<ReturnType<typeof refreshHighlights>> | null = null;
  try { hl = await refreshHighlights(ctx); } catch (e) { log(`highlights: ${(e as Error).message}`); }
  if (hl) try { await runPicks(ctx, hl); } catch (e) { log(`picks: ${(e as Error).message}`); }
  try { await runDipPaper(ctx); } catch (e) { log(`dip paper: ${(e as Error).message}`); }
  log(`dips: ${buys.length} recent buys on ${byTicker.size} tickers checked, ${out.length} dip-and-turn setups`);
  return out;
}
