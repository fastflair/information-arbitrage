/**
 * Does "they bought, it dipped, buy the turn" beat simply copying the trade on disclosure day?
 * Uses every stored buy (live + backfilled) and free daily prices. Only acts on information available at the
 * time: nothing is bought before the disclosure date. Returns are close-to-close after N trading days,
 * also shown as excess over SPY for the same days. No costs or slippage; small samples are noisy.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ctx } from './context.ts';
import type { Scored } from './types.ts';
import { dailyHistory, type Bar } from './data/prices.ts';

export interface Trade { ret: number; excess: number }
export interface Stats { n: number; mean: number; median: number; hitRate: number; meanExcess: number; hitRateExcess: number }

export function stats(xs: Trade[]): Stats {
  if (!xs.length) return { n: 0, mean: 0, median: 0, hitRate: 0, meanExcess: 0, hitRateExcess: 0 };
  const r = xs.map((x) => x.ret).sort((a, b) => a - b);
  const pct = (v: number) => Math.round(v * 1000) / 10;
  return {
    n: xs.length, mean: pct(r.reduce((a, b) => a + b, 0) / r.length), median: pct(r[Math.floor(r.length / 2)]),
    hitRate: pct(xs.filter((x) => x.ret > 0).length / xs.length), meanExcess: pct(xs.reduce((a, x) => a + x.excess, 0) / xs.length),
    hitRateExcess: pct(xs.filter((x) => x.excess > 0).length / xs.length),
  };
}

const idxOnOrAfter = (bars: Bar[], date: string) => bars.findIndex((b) => b.date >= date.slice(0, 10));

/** Forward return from bar i to i+h, and the same window on the benchmark. */
function forward(bars: Bar[], i: number, h: number, spy: Bar[]): Trade | null {
  if (i < 0 || i + h >= bars.length) return null;
  const s0 = idxOnOrAfter(spy, bars[i].date), s1 = idxOnOrAfter(spy, bars[i + h].date);
  const ret = bars[i + h].close / bars[i].close - 1;
  const bench = s0 >= 0 && s1 >= 0 ? spy[s1].close / spy[s0].close - 1 : 0;
  return { ret, excess: ret - bench };
}

/** First bar on/after disclosure (within maxDays) that is >= dip below entry and turning up. */
export function findDipEntry(bars: Bar[], fromIdx: number, entry: number, o: { dip: number; maxDip: number; rebound: number; maxDays: number }): number {
  for (let i = Math.max(fromIdx, 4); i < Math.min(bars.length, fromIdx + o.maxDays); i++) {
    const dd = 1 - bars[i].close / entry;
    const low5 = Math.min(...bars.slice(i - 4, i + 1).map((b) => b.close));
    if (dd >= o.dip - 1e-9 && dd <= o.maxDip + 1e-9 && bars[i].close >= low5 * (1 + o.rebound) - 1e-9) return i;
  }
  return -1;
}

export async function runBacktest(ctx: Ctx, opts: { sources: string[]; horizons: number[]; dips: number[]; minScore: number }) {
  const { db, log } = ctx;
  const rows = db.raw.prepare(`SELECT id FROM signals WHERE side = 'buy' AND ticker IS NOT NULL AND source IN (${opts.sources.map(() => '?').join(',')}) AND COALESCE(score,0) >= ?`).all(...opts.sources, opts.minScore) as Array<{ id: string }>;
  // One trade per buyer+ticker+date (a PTR often lists the same buy for several accounts).
  const uniq = new Map<string, Scored>();
  for (const { id } of rows) { const s = db.getSignal(id)!; uniq.set(`${s.actor}|${s.ticker}|${s.eventDate}`, s); }
  const buys = [...uniq.values()];
  const earliest = buys.map((b) => b.eventDate).sort()[0];
  if (!earliest) { log('backtest: no stored buys — run `backfill house 2025 2026` first.'); return null; }
  const spy = await dailyHistory('SPY', earliest);
  const byTicker = new Map<string, Scored[]>();
  for (const b of buys) byTicker.set(b.ticker!, [...(byTicker.get(b.ticker!) ?? []), b]);
  log(`backtest: ${buys.length} unique buys on ${byTicker.size} tickers since ${earliest}; loading prices…`);

  const band = (sc: number) => (sc >= 80 ? '80+' : sc >= 60 ? '60-79' : '<60');
  const bands: Record<string, Trade[]> = {};
  const copy: Record<number, Trade[]> = {}, below: Record<string, Trade[]> = {}, dip: Record<string, Trade[]> = {};
  const lag: number[] = [], ddAtDisclosure: number[] = [];
  let priced = 0;
  for (const [ticker, list] of byTicker) {
    const bars = await dailyHistory(ticker, list.map((b) => b.eventDate).sort()[0]);
    if (bars.length < 30) continue;
    for (const b of list) {
      const t0 = idxOnOrAfter(bars, b.eventDate), d0 = idxOnOrAfter(bars, b.filedDate);
      if (t0 < 0 || d0 < 0) continue;
      priced++;
      const entry = b.source === 'form4' && b.price ? b.price : bars[t0].close;
      lag.push(d0 - t0);
      ddAtDisclosure.push(1 - bars[d0].close / entry);
      for (const h of opts.horizons) {
        const f = forward(bars, d0, h, spy);
        if (f) { (copy[h] ??= []).push(f); (bands[`${b.source}|${band(b.score)}|${h}`] ??= []).push(f); (bands[`all|${band(b.score)}|${h}`] ??= []).push(f); }
        for (const dp of opts.dips) {
          if (f && 1 - bars[d0].close / entry >= dp / 100) (below[`${dp}|${h}`] ??= []).push(f);
          const i = findDipEntry(bars, d0, entry, { dip: dp / 100, maxDip: ctx.cfg.dips.maxDipPct / 100, rebound: ctx.cfg.dips.reboundPct / 100, maxDays: 90 });
          const g = i >= 0 ? forward(bars, i, h, spy) : null;
          if (g) (dip[`${dp}|${h}`] ??= []).push(g);
        }
      }
    }
  }
  const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : 0);
  const result = {
    generatedAt: new Date().toISOString(), sources: opts.sources, minScore: opts.minScore, uniqueBuys: buys.length, priced,
    medianLagTradingDays: median(lag), shareBelowEntryAtDisclosure: Math.round((ddAtDisclosure.filter((x) => x > 0).length / Math.max(1, ddAtDisclosure.length)) * 1000) / 10,
    copyAtDisclosure: Object.fromEntries(opts.horizons.map((h) => [`${h}d`, stats(copy[h] ?? [])])),
    alreadyBelowEntryAtDisclosure: Object.fromEntries(opts.dips.flatMap((dp) => opts.horizons.map((h) => [`dip${dp}%_${h}d`, stats(below[`${dp}|${h}`] ?? [])]))),
    copyByScoreBand: Object.fromEntries(Object.keys(bands).sort().map((k) => [k, stats(bands[k])])),
    dipAndTurnAfterDisclosure: Object.fromEntries(opts.dips.flatMap((dp) => opts.horizons.map((h) => [`dip${dp}%_${h}d`, stats(dip[`${dp}|${h}`] ?? [])]))),
  };
  const file = join(ctx.cfg.dataDir, `backtest-${result.generatedAt.slice(0, 10)}.json`);
  writeFileSync(file, JSON.stringify(result, null, 2));
  printTable(result, opts);
  log(`backtest: saved ${file}`);
  return result;
}

function printTable(r: any, opts: { horizons: number[]; dips: number[] }) {
  const row = (label: string, s: Stats) => console.log(`${label.padEnd(34)} n=${String(s.n).padStart(4)}  mean ${String(s.mean).padStart(6)}%  median ${String(s.median).padStart(6)}%  win ${String(s.hitRate).padStart(5)}%  vs SPY ${String(s.meanExcess).padStart(6)}% (beat ${s.hitRateExcess}%)`);
  console.log(`\n${r.priced} priced buys · median ${r.medianLagTradingDays} trading days from trade to disclosure · ${r.shareBelowEntryAtDisclosure}% were already below the buyer's entry when disclosed\n`);
  for (const h of opts.horizons) {
    console.log(`── ${h} trading days after entry ──`);
    row('copy on disclosure day', r.copyAtDisclosure[`${h}d`]);
    for (const dp of opts.dips) row(`already ≥${dp}% below entry at discl.`, r.alreadyBelowEntryAtDisclosure[`dip${dp}%_${h}d`]);
    for (const dp of opts.dips) row(`dip ≥${dp}% then turn (after discl.)`, r.dipAndTurnAfterDisclosure[`dip${dp}%_${h}d`]);
    console.log('');
  }
  console.log('── copy on disclosure day, by source and score band (source|band|days) ──');
  for (const [k, s] of Object.entries(r.copyByScoreBand)) row(k, s as Stats);
}
