/**
 * PICKS STRATEGY — the rules that turn Candidate rankings into a paper portfolio, shared by the live picks and the backtest.
 *
 * Entry: each trading day, the "Buy candidate" stocks in rank order (score ≥ entry.minScore) fill any free slot.
 * Sizing: at most `maxPositions` (10) at once; each new pick gets `positionPct` (10%) of the portfolio's current value,
 *   or whatever cash is left if less. Cash earns nothing, or SPY's return with `idleIn: "SPY"`. Costs: `costBps` on each side.
 * Exit: the first of stop-loss, trailing stop, take-profit, trend break (close under the 20/50-day average),
 *   dropping off the buy list, or a maximum holding time — whichever the chosen rule enables.
 * Cumulative return = portfolio value ÷ starting value − 1 (compounding, cash drag included), shown against SPY.
 *
 * The backtest replays the rankings day by day using only filings public by that day (filed date ≤ day) and bars up
 * to that day's close, then runs the portfolio for every exit rule in a grid. Limits: Polymarket whale flow is not in
 * the history (it adds ≤ 20 catalyst points live), delisted tickers have no bars (survivorship), fills are at the close.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ctx } from './context.ts';
import { dailyHistory, type Bar } from './data/prices.ts';
import { evaluateTicker, highlightOpts, byRank, type SignalRow } from './bots/highlights.ts';

export type Trend = 'none' | 'sma5' | 'sma10' | 'ma20' | 'ma50';
export interface ExitRule {
  stopPct: number | null; trailPct: number | null; takePct: number | null; maxHoldDays: number | null; trend: Trend; onSignalLoss: boolean;
  /** Closes under the trend average needed in a row (1 = the first close under it). */
  trendConfirm?: 1 | 2;
  /** MACD(12,26,9): 'hist' = histogram below 0; 'int5' / 'int10' = its sum over the last 5 / 10 sessions below 0 (momentum integral). */
  macd?: 'none' | 'hist' | 'int5' | 'int10';
  /** RSI(14): 'drop70' = falls back under 70 after being above; 'over80' = at or above 80. */
  rsi?: 'none' | 'drop70' | 'over80';
  /** Chandelier stop: the highest close since entry minus this many ATR(14). */
  atrTrail?: number | null;
  /** Once the highest close is this % above entry, a close back at entry sells. */
  breakevenPct?: number | null;
  /** After this many sessions, sell if not above the entry price. */
  notWorkingDays?: number | null;
  /** Starts to decline: sell a position in profit (0.2%+) that closes under this average. */
  gainUnder?: SmaLen | null;
  /** Stops gaining: after this many sessions held, sell once the close is not above the close that many sessions earlier. */
  stalledDays?: 15 | 20 | null;
  /** Sell when RSI(2) reaches this (a short-term pop, e.g. 90). */
  rsi2Over?: number | null;
  /** Sell after this many down closes in a row (e.g. 2). */
  downDays?: number | null;
  /** Sell when the 3-day average closes under the 5-day average. */
  sma3x5?: boolean;
  /** Sell when the 3-day average of closes falls under this slower average (10 / 20 / 50 / 200 days). */
  sma3Under?: SmaLen | null;
}
export type SmaLen = 10 | 20 | 50 | 200;
/**
 * When to buy a Buy candidate. Days count sessions on the buy list (day 0 = the first session it ranks as a buy, which is
 * never before its filing is public). Every option defaults to "buy on day 0".
 */
export interface EntryRule {
  minScore: number;
  /** Add to a winner, once: after a close this % above the entry price, buy `addPct`% of a normal position more. The entry price becomes the average. */
  addAtPct?: number | null; addPct?: number;
  /** Live only: skip stocks whose only buys are Form 4s by new insiders (first Form 4 under 3 years before the filing). */
  skipNewInsiders?: boolean;
  /** 'close' = that session's close (optimistic for filings made after the bell); 'nextOpen' / 'nextClose' = the following session. */
  timing?: 'close' | 'nextOpen' | 'nextClose';
  /** Sessions on the buy list before buying. */
  delay?: number;
  /** Buy only within this many sessions of becoming eligible (after `delay`); null = any time while it stays a buy. */
  window?: number | null;
  /** Newest buy filing public at most this many sessions ago. */
  maxAge?: number | null;
  /** Drop a stock from the watch list this many calendar days after its newest buy filing became public. */
  maxFilingDays?: number | null;
  /** Buy only once the close is at least this % below its close on day 0 (a pullback). */
  pullbackPct?: number | null;
  /** Skip if the close is more than this % above its close on day 0 (no chasing). */
  maxChasePct?: number | null;
  confirm?: 'none' | 'upDay' | 'downDay' | 'aboveSma5' | 'belowSma5' | 'aboveSma20' | 'rsiUnder50' | 'rsiOver50' | 'macdUp';
  /** Only the top N ranked candidates of the day. */
  topN?: number | null;
  /** Skip stocks whose annualised volatility (EWMA, λ 0.94) on the decision session is above this % (e.g. 60). */
  maxVolPct?: number | null;
  /** Buy only in an uptrend: on the decision session the low is above the 23-day EMA and RSI(5) is above RSI(14). See uptrendOk. */
  uptrend?: boolean | null;
  /** SMA4H gate on the session of the buy: 'above' = that session's high above its 4-day average of highs (SMA4H), or the
   * previous close above the previous SMA4H; 'aboveRising' = also SMA4H and SMA4L (4-day average of lows) rising. See sma4hTrigger. */
  sma4h?: Sma4hMode | null;
  /** Buy only while the 3-day average of closes is above this slower average; 'all' = above the 10, 20, 50 and 200-day averages. */
  sma3Above?: SmaLen | 'all' | null;
}
export type Sma4hMode = 'above' | 'aboveRising';
export interface Rules { maxPositions: number; positionPct: number; costBps: number; cooldownDays: number; entry: EntryRule; exit: ExitRule;
  /** Money not in a pick is held in SPY (price return). Every buy and sale then also trades SPY: IDLE_COST_BPS more on each side. */
  idleIn?: 'SPY' | null }
export const IDLE_COST_BPS = 5;
/** Indicators for one session (null until enough history). `p*` = the previous session's value. */
export interface Ind { sma5: number | null; sma10: number | null; sma20: number | null; sma50: number | null; sma200?: number | null; pclose: number | null; psma5: number | null; psma10: number | null; psma20: number | null; psma50: number | null;
  hist: number | null; int5: number | null; int10: number | null; rsi: number | null; prsi: number | null; atr: number | null;
  /** RSI(2), stochastic %K(14), annualised EWMA volatility (fraction, 0.6 = 60%), the close two sessions back. */
  rsi2?: number | null; stoch?: number | null; vol?: number | null; pclose2?: number | null; sma3?: number | null;
  /** 4-day averages of the highs and of the lows (SMA4H, SMA4L). */
  sma4h?: number | null; sma4l?: number | null;
  /** The session's low, the 23-day EMA of closes (null for the first 40 sessions, while it settles) and Wilder RSI(5). */
  low?: number | null; ema23?: number | null; rsi5?: number | null;
  /** The closes 15 and 20 sessions back. */
  pclose15?: number | null; pclose20?: number | null }
export interface Quote { close: number; ma20: number | null; ma50: number | null; ind?: Ind;
  /** Live only: the last finished session. Sales are decided on it, as in the backtest, not on the moving price. */
  settled?: { close: number; ind: Ind } }
export interface Position { /** Bought more of since the entry (entry.addAtPct). */ added?: boolean; ticker: string; entryDate: string; entryPrice: number; shares: number; cost: number; peak: number; score: number; setup: string; why?: string }
export interface Closed extends Position { exitDate: string; exitPrice: number; reason: string; ret: number; days: number }
export interface Candidate { ticker: string; score: number; setup: string; why?: string; /** newest buy filing's public date */ filed?: string }
export interface PortState { cash: number; start: number; positions: Position[]; closed: Closed[]; lastExit: Record<string, string> }

export const DEFAULT_RULES: Rules = {
  maxPositions: 10, positionPct: 10, costBps: 10, cooldownDays: 10, entry: { minScore: 0 },
  exit: { stopPct: null, trailPct: 15, takePct: null, maxHoldDays: 20, trend: 'none', onSignalLoss: false }, // chosen by `strategy` (2025-03 → 2026-12)
};

const TREND_N: Record<Trend, string> = { none: '', sma5: '5', sma10: '10', ma20: '20', ma50: '50' };
export const describeEntry = (e: EntryRule) => [
  e.minScore ? `score ≥ ${e.minScore}` : '', e.topN ? `top ${e.topN} only` : '', e.maxAge != null ? `filing ≤ ${e.maxAge} sessions old` : '', e.maxFilingDays != null ? `filed in the last ${e.maxFilingDays} days` : '',
  e.delay ? `wait ${e.delay} session${e.delay > 1 ? 's' : ''}` : '', e.window != null ? `within ${e.window} session${e.window === 1 ? '' : 's'}` : '',
  e.maxVolPct != null ? `volatility ≤ ${e.maxVolPct}%` : '', e.skipNewInsiders ? 'no new-insider-only buys' : '', e.uptrend ? 'low above 23-day EMA & RSI(5) above RSI(14)' : '', e.sma4h ? (e.sma4h === 'aboveRising' ? 'high above SMA4H (or prior close above it) · SMA4H & SMA4L rising' : 'high above SMA4H (or prior close above it)') : '', e.sma3Above ? (e.sma3Above === 'all' ? '3-day avg above 10, 20, 50 & 200-day avgs' : `3-day avg above ${e.sma3Above}-day avg`) : '', e.pullbackPct ? `after a ${e.pullbackPct}% pullback` : '', e.maxChasePct != null ? `skip if ${e.maxChasePct}%+ above day-0 price` : '',
  e.confirm && e.confirm !== 'none' ? ({ upDay: 'on an up day', downDay: 'on a down day', aboveSma5: 'close above 5-day avg', belowSma5: 'close below 5-day avg', aboveSma20: 'close above 20-day avg', rsiUnder50: 'RSI < 50', rsiOver50: 'RSI > 50', macdUp: 'MACD histogram > 0' } as const)[e.confirm] : '',
  ({ close: 'buy at that close', nextOpen: 'buy at next open', nextClose: 'buy at next close' } as const)[e.timing ?? 'close'],
  e.addAtPct ? `add ${e.addPct ?? 100}% more once up ${e.addAtPct}%` : '',
].filter(Boolean).join(' · ');

export const describeExit = (r: ExitRule) => [
  r.stopPct !== null ? `stop −${r.stopPct}%` : '', r.trailPct !== null ? `trailing stop ${r.trailPct}%` : '', r.atrTrail ? `trail ${r.atrTrail}×ATR` : '',
  r.breakevenPct ? `breakeven after +${r.breakevenPct}%` : '', r.takePct !== null ? `target +${r.takePct}%` : '',
  r.trend !== 'none' ? `${r.trendConfirm === 2 ? '2 closes' : 'close'} under ${TREND_N[r.trend]}-day avg` : '',
  r.macd && r.macd !== 'none' ? (r.macd === 'hist' ? 'MACD histogram < 0' : `MACD ${r.macd === 'int5' ? '5' : '10'}-day integral < 0`) : '',
  r.rsi && r.rsi !== 'none' ? (r.rsi === 'drop70' ? 'RSI back under 70' : 'RSI ≥ 80') : '', r.rsi2Over ? `RSI(2) ≥ ${r.rsi2Over}` : '',
  r.downDays ? `${r.downDays} down days in a row` : '', r.sma3x5 ? '3-day avg under 5-day avg' : '', r.sma3Under ? `3-day avg under ${r.sma3Under}-day avg` : '', r.notWorkingDays ? `not up after ${r.notWorkingDays} days` : '',
  r.gainUnder ? `in profit and closes under ${r.gainUnder}-day avg` : '', r.stalledDays ? `no gain in ${r.stalledDays} days` : '',
  r.onSignalLoss ? 'leaves buy list' : '', r.maxHoldDays !== null ? `max ${r.maxHoldDays} trading days` : '',
].filter(Boolean).join(' · ') || 'hold (no exit)';

/** Pure: indicators for every bar, one pass (SMA 5/10/20/50, MACD 12/26/9 histogram + 5/10-day integrals, Wilder RSI 14 / RSI 2 and
 * ATR 14, stochastic %K 14, EWMA volatility λ 0.94 annualised). */
export function computeIndicators(bars: Bar[]): Ind[] {
  const n = bars.length, out: Ind[] = [], c = bars.map((b) => b.close);
  const sma = (len: number) => { const v: (number | null)[] = []; let sum = 0; for (let i = 0; i < n; i++) { sum += c[i]; if (i >= len) sum -= c[i - len]; v.push(i + 1 >= len ? sum / len : null); } return v; };
  const s3 = sma(3), avg4 = (xs: number[]) => xs.map((_, i) => (i >= 3 ? (xs[i] + xs[i - 1] + xs[i - 2] + xs[i - 3]) / 4 : null));
  const s4h = avg4(bars.map((b) => b.high ?? b.close)), s4l = avg4(bars.map((b) => b.low ?? b.close));
  const s5 = sma(5), s10 = sma(10), s20 = sma(20), s50 = sma(50), s200 = sma(200);
  const k12 = 2 / 13, k26 = 2 / 27, k9 = 2 / 10;
  let e12 = c[0] ?? 0, e26 = c[0] ?? 0, sig = 0;
  const hist: (number | null)[] = [];
  for (let i = 0; i < n; i++) {
    if (i) { e12 += k12 * (c[i] - e12); e26 += k26 * (c[i] - e26); }
    const m = e12 - e26;
    sig = i === 25 ? m : i > 25 ? sig + k9 * (m - sig) : 0;
    hist.push(i >= 34 ? m - sig : null);
  }
  const roll = (len: number) => hist.map((_, i) => { if (i + 1 < len || hist[i - len + 1] === null) return null; let t = 0; for (let j = i - len + 1; j <= i; j++) t += hist[j]!; return t; });
  const i5 = roll(5), i10 = roll(10);
  const rsi: (number | null)[] = [], atr: (number | null)[] = [];
  let ag = 0, al = 0, tr = 0;
  for (let i = 0; i < n; i++) {
    const d = i ? c[i] - c[i - 1] : 0, g = Math.max(0, d), l = Math.max(0, -d);
    if (i >= 1 && i <= 14) { ag += g / 14; al += l / 14; } else if (i > 14) { ag = (ag * 13 + g) / 14; al = (al * 13 + l) / 14; }
    rsi.push(i >= 14 ? (al === 0 ? 100 : 100 - 100 / (1 + ag / al)) : null);
    const hi = bars[i].high ?? c[i], lo = bars[i].low ?? c[i], t = i ? Math.max(hi - lo, Math.abs(hi - c[i - 1]), Math.abs(lo - c[i - 1])) : hi - lo;
    if (i < 14) tr += t / 14; else tr = (tr * 13 + t) / 14;
    atr.push(i >= 13 ? tr : null);
  }
  const ema23: (number | null)[] = [], rsi5: (number | null)[] = [];
  let e23 = c[0] ?? 0, g5 = 0, l5 = 0;
  for (let i = 0; i < n; i++) {
    if (i) e23 += (2 / 24) * (c[i] - e23);
    const d = i ? c[i] - c[i - 1] : 0, g = Math.max(0, d), l = Math.max(0, -d);
    if (i >= 1 && i <= 5) { g5 += g / 5; l5 += l / 5; } else if (i > 5) { g5 = (g5 * 4 + g) / 5; l5 = (l5 * 4 + l) / 5; }
    ema23.push(i >= 40 ? e23 : null);
    rsi5.push(i >= 5 ? (l5 === 0 ? 100 : 100 - 100 / (1 + g5 / l5)) : null);
  }
  const rsi2: (number | null)[] = [];
  let g2 = 0, l2 = 0;
  for (let i = 0; i < n; i++) {
    const d = i ? c[i] - c[i - 1] : 0, g = Math.max(0, d), l = Math.max(0, -d);
    if (i >= 1 && i <= 2) { g2 += g / 2; l2 += l / 2; } else if (i > 2) { g2 = (g2 + g) / 2; l2 = (l2 + l) / 2; }
    rsi2.push(i >= 2 ? (l2 === 0 ? 100 : 100 - 100 / (1 + g2 / l2)) : null);
  }
  const stoch: (number | null)[] = [], vol: (number | null)[] = [];
  const lr = c.map((x, i) => (i ? Math.log(x / c[i - 1]) : 0));
  const first = lr.slice(1, 21), m0 = first.reduce((a, b) => a + b, 0) / Math.max(1, first.length);
  let ev = first.length >= 20 ? first.reduce((a, b) => a + (b - m0) ** 2, 0) / first.length : 4e-4;
  for (let i = 0; i < n; i++) {
    if (i >= 13) {
      let lo = Infinity, hi = -Infinity;
      for (let j = i - 13; j <= i; j++) { lo = Math.min(lo, bars[j].low ?? c[j]); hi = Math.max(hi, bars[j].high ?? c[j]); }
      stoch.push(hi > lo ? (100 * (c[i] - lo)) / (hi - lo) : null);
    } else stoch.push(null);
    ev = 0.94 * ev + 0.06 * lr[i] ** 2;
    vol.push(i >= 20 ? Math.sqrt(ev * 252) : null);
  }
  for (let i = 0; i < n; i++) out.push({ low: bars[i].low ?? c[i], ema23: ema23[i], rsi5: rsi5[i], sma3: s3[i], sma4h: s4h[i], sma4l: s4l[i], rsi2: rsi2[i], stoch: stoch[i], vol: vol[i], pclose2: i >= 2 ? c[i - 2] : null, pclose15: i >= 15 ? c[i - 15] : null, pclose20: i >= 20 ? c[i - 20] : null, sma5: s5[i], sma10: s10[i], sma20: s20[i], sma50: s50[i], sma200: s200[i], pclose: i ? c[i - 1] : null, psma5: i ? s5[i - 1] : null, psma10: i ? s10[i - 1] : null, psma20: i ? s20[i - 1] : null, psma50: i ? s50[i - 1] : null,
    hist: hist[i], int5: i5[i], int10: i10[i], rsi: rsi[i], prsi: i ? rsi[i - 1] : null, atr: atr[i] });
  return out;
}

export const smaOf = (x: Ind, n: SmaLen) => (n === 10 ? x.sma10 : n === 20 ? x.sma20 : n === 50 ? x.sma50 : x.sma200 ?? null);
/** Pure: the low is above the 23-day EMA and RSI(5) is above RSI(14). Unknown (too little history) = no. */
export function uptrendOk(x: Ind | undefined): boolean {
  return x?.low != null && x.ema23 != null && x.rsi5 != null && x.rsi != null && x.low > x.ema23 && x.rsi5 > x.rsi;
}
/** Pure: is the 3-day average above the slower average(s)? Unknown (too little history) = no. */
export function sma3AboveOk(x: Ind | undefined, mode: SmaLen | 'all'): boolean {
  if (!x || x.sma3 == null) return false;
  return (mode === 'all' ? ([10, 20, 50, 200] as const) : [mode]).every((n) => { const s = smaOf(x, n); return s != null && x.sma3! > s; });
}

/** Pure: why a position should be sold today, or null to keep it. Checked on the close (live: the latest price). */
export function exitReason(p: Pick<Position, 'entryPrice' | 'peak'>, q: Quote, daysHeld: number, stillBuy: boolean, r: ExitRule): string | null {
  if (q.settled) {
    if (daysHeld < 1) return null; // on the entry day the last finished close is from before the buy
    q = { close: q.settled.close, ma20: q.settled.ind.sma20, ma50: q.settled.ind.sma50, ind: q.settled.ind };
  }
  const chg = q.close / p.entryPrice - 1;
  if (r.stopPct !== null && chg <= -r.stopPct / 100) return `stop-loss (−${r.stopPct}%)`;
  if (r.trailPct !== null && q.close <= p.peak * (1 - r.trailPct / 100)) return `trailing stop (${r.trailPct}% off the high of $${p.peak.toFixed(2)})`;
  const x = q.ind;
  if (r.atrTrail && x?.atr && q.close <= p.peak - r.atrTrail * x.atr) return `ATR trailing stop (${r.atrTrail}×ATR off the high of $${p.peak.toFixed(2)})`;
  if (r.breakevenPct && p.peak >= p.entryPrice * (1 + r.breakevenPct / 100) && q.close <= p.entryPrice) return `breakeven stop (was up ${r.breakevenPct}%+)`;
  if (r.takePct !== null && chg >= r.takePct / 100) return `profit target (+${r.takePct}%)`;
  if (daysHeld >= 3 && r.trend !== 'none') { // indicator exits wait 3 sessions (entries are usually above their averages)
    const key = r.trend === 'ma20' ? 'sma20' : r.trend === 'ma50' ? 'sma50' : r.trend;
    const ma = x ? x[key as 'sma5'] : r.trend === 'ma20' ? q.ma20 : r.trend === 'ma50' ? q.ma50 : null;
    const prevOk = r.trendConfirm !== 2 || (x?.pclose != null && x[`p${key}` as 'psma5'] != null && x.pclose < x[`p${key}` as 'psma5']!);
    if (ma != null && q.close < ma && prevOk) return `${r.trendConfirm === 2 ? '2 closes' : 'closed'} under its ${TREND_N[r.trend]}-day average ($${ma.toFixed(2)})`;
  }
  if (daysHeld >= 3 && x && r.macd && r.macd !== 'none') {
    const v = r.macd === 'hist' ? x.hist : r.macd === 'int5' ? x.int5 : x.int10;
    if (v !== null && v < 0) return r.macd === 'hist' ? 'MACD histogram turned negative' : `MACD momentum integral (${r.macd === 'int5' ? 5 : 10} days) turned negative`;
  }
  if (x && r.rsi === 'drop70' && x.prsi !== null && x.rsi !== null && x.prsi > 70 && x.rsi <= 70) return 'RSI fell back under 70';
  if (x && r.rsi === 'over80' && x.rsi !== null && x.rsi >= 80) return 'RSI at 80+ (overbought)';
  if (x && r.rsi2Over && x.rsi2 != null && x.rsi2 >= r.rsi2Over) return `RSI(2) at ${Math.round(x.rsi2)} (short-term pop)`;
  if (x && r.downDays === 2 && x.pclose != null && x.pclose2 != null && q.close < x.pclose && x.pclose < x.pclose2) return '2 down days in a row';
  if (x && r.sma3x5 && x.sma3 != null && x.sma5 != null && x.sma3 < x.sma5) return '3-day average fell under the 5-day average';
  if (x && r.sma3Under) { const slow = smaOf(x, r.sma3Under); if (x.sma3 != null && slow != null && x.sma3 < slow) return `3-day average fell under the ${r.sma3Under}-day average`; }
  if (r.notWorkingDays && daysHeld >= r.notWorkingDays && q.close <= p.entryPrice) return `not working (not up after ${r.notWorkingDays} sessions)`;
  if (x && daysHeld >= 1) {
    const avg = r.gainUnder ? smaOf(x, r.gainUnder) : null;
    if (avg != null && q.close > p.entryPrice * 1.002 && q.close < avg) return `starting to decline (in profit, closed under its ${r.gainUnder}-day average of $${avg.toFixed(2)})`;
    const ago = r.stalledDays === 15 ? x.pclose15 : r.stalledDays === 20 ? x.pclose20 : null;
    if (r.stalledDays && ago != null && daysHeld >= r.stalledDays && q.close <= ago) return `stopped gaining (no gain in ${r.stalledDays} sessions)`;
  }
  if (r.onSignalLoss && !stillBuy) return 'dropped off the buy list';
  if (r.maxHoldDays !== null && daysHeld >= r.maxHoldDays) return `time exit (${r.maxHoldDays} trading days)`;
  return null;
}

export const portfolioValue = (st: PortState, quote: (t: string) => Quote | null) =>
  st.cash + st.positions.reduce((a, p) => a + p.shares * (quote(p.ticker)?.close ?? p.entryPrice), 0);

/**
 * Pure: one day (or one live check) of the portfolio — mark, sell, then buy. `tradingDays(a, b)` counts sessions from a to b.
 * Mutates `st`; returns what changed.
 */
export function stepDay(st: PortState, date: string, quote: (t: string) => Quote | null, candidates: Candidate[], buySet: Set<string>, r: Rules,
  tradingDays: (a: string, b: string) => number, opts: { allowEntries?: boolean; allowExits?: boolean; entryPrice?: (t: string) => number | null; markPrice?: (t: string) => number | null } = {}): { opened: Position[]; closed: Closed[]; added: Position[]; value: number } {
  const cost = (r.costBps + (r.idleIn ? IDLE_COST_BPS : 0)) / 10_000, opened: Position[] = [], closed: Closed[] = [], added: Position[] = [];
  const mark = opts.markPrice, worth = () => (mark ? st.cash + st.positions.reduce((a, p) => a + p.shares * (mark(p.ticker) ?? p.entryPrice), 0) : portfolioValue(st, quote));
  if (opts.allowExits !== false) for (const p of [...st.positions]) {
    const q = quote(p.ticker);
    if (!q) continue; // no price today (halt / missing bar): hold
    const days = tradingDays(p.entryDate, date);
    p.peak = Math.max(p.peak, q.settled ? (days >= 1 ? q.settled.close : 0) : q.close); // the highest close since entry
    const why = exitReason(p, q, days, buySet.has(p.ticker), r.exit);
    if (!why) continue;
    st.cash += p.shares * q.close * (1 - cost);
    const c: Closed = { ...p, exitDate: date, exitPrice: q.close, reason: why, ret: (p.shares * q.close * (1 - cost)) / p.cost - 1, days };
    st.positions.splice(st.positions.indexOf(p), 1); st.closed.push(c); closed.push(c); st.lastExit[p.ticker] = date;
  }
  if (opts.allowEntries !== false) {
    // Winners first: decided on the last finished close, bought at this price, only while there is cash for at least half of it.
    if (r.entry.addAtPct) for (const p of st.positions) {
      const q = quote(p.ticker), seen = q?.settled?.close ?? mark?.(p.ticker) ?? q?.close;
      if (!q || p.added || seen === undefined || tradingDays(p.entryDate, date) < 1 || seen < p.entryPrice * (1 + r.entry.addAtPct / 100)) continue;
      const target = worth() * (r.positionPct / 100) * ((r.entry.addPct ?? 100) / 100), alloc = Math.min(st.cash, target);
      if (alloc < target * 0.5) continue;
      const shares = (alloc * (1 - cost)) / (opts.entryPrice?.(p.ticker) ?? q.close), px = opts.entryPrice?.(p.ticker) ?? q.close;
      p.entryPrice = (p.entryPrice * p.shares + px * shares) / (p.shares + shares);
      p.shares += shares; p.cost += alloc; p.added = true; st.cash -= alloc; added.push(p);
    }
    for (const c of candidates) {
      if (st.positions.length >= r.maxPositions) break;
      if (c.score < r.entry.minScore || st.positions.some((p) => p.ticker === c.ticker)) continue;
      const last = st.lastExit[c.ticker];
      if (last && tradingDays(last, date) < r.cooldownDays) continue;
      const q = quote(c.ticker);
      if (!q) continue;
      const px = opts.entryPrice?.(c.ticker) ?? q.close;
      const target = worth() * r.positionPct / 100, alloc = Math.min(st.cash, target);
      if (alloc < target * 0.5) break; // out of cash
      const p: Position = { ticker: c.ticker, entryDate: date, entryPrice: px, shares: (alloc * (1 - cost)) / px, cost: alloc, peak: opts.markPrice ? px : Math.max(px, q.close), score: c.score, setup: c.setup, why: c.why };
      st.cash -= alloc; st.positions.push(p); opened.push(p);
    }
  }
  return { opened, closed, added, value: portfolioValue(st, quote) };
}

// ── backtest ────────────────────────────────────────────────────────────────────────────────────────────────────
export interface Series { dates: string[]; idx: Map<string, number>; close: number[]; ma20: (number | null)[]; ma50: (number | null)[]; ind: Ind[]; bars: Bar[] }
export function series(bars: Bar[]): Series {
  const ind = computeIndicators(bars);
  return { dates: bars.map((b) => b.date), idx: new Map(bars.map((b, i) => [b.date, i])), close: bars.map((b) => b.close), ma20: ind.map((x) => x.sma20), ma50: ind.map((x) => x.sma50), ind, bars };
}
/** Index of the last bar on or before `date`. */
export function upto(s: Series, date: string): number {
  let lo = 0, hi = s.dates.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (s.dates[m] <= date) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}

export interface DayRank { date: string; candidates: Candidate[]; buy: string[] }

/** Replay the rankings for every trading day from `start`, point in time. */
export async function replayRankings(ctx: Ctx, start: string, log = ctx.log): Promise<{ days: DayRank[]; series: Map<string, Series>; spy: Series }> {
  const { db, cfg } = ctx, o = highlightOpts(ctx), src = cfg.dips.sources, look = cfg.dips.lookbackDays;
  const rows = db.raw.prepare(`SELECT id, ticker, actor, role, source, side, event_date, filed_date, price, score, subject, sector, usd_min, usd_max, link FROM signals
    WHERE ticker IS NOT NULL AND filed_date IS NOT NULL AND source IN (${src.map(() => '?').join(',')})`).all(...src) as unknown as SignalRow[];
  const byTicker = new Map<string, SignalRow[]>();
  for (const r of rows) byTicker.set(r.ticker, [...(byTicker.get(r.ticker) ?? []), r]);
  const from = new Date(Date.parse(start + 'T00:00:00Z') - (look + 200) * 86_400_000).toISOString().slice(0, 10);
  const spy = series(await dailyHistory('SPY', from));
  const tickers = [...byTicker.keys()].filter((t) => byTicker.get(t)!.some((r) => r.side === 'buy' && String(r.filed_date).slice(0, 10) >= from));
  log(`strategy: loading daily bars for ${tickers.length} tickers…`);
  const ser = new Map<string, Series>();
  let next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < tickers.length) {
      const t = tickers[next++];
      const bars = await dailyHistory(t, from).catch(() => [] as Bar[]);
      if (bars.length >= 25) ser.set(t, series(bars));
    }
  }));
  ser.set('SPY', spy); // idle cash
  const days: DayRank[] = [];
  const cal = spy.dates.filter((d) => d >= start);
  for (const [n, d] of cal.entries()) {
    const lookFrom = new Date(Date.parse(d + 'T00:00:00Z') - look * 86_400_000).toISOString().slice(0, 10);
    const ranked = [];
    for (const [t, list] of byTicker) {
      const s = ser.get(t);
      if (!s) continue;
      const live = list.filter((r) => String(r.filed_date).slice(0, 10) <= d && String(r.event_date).slice(0, 10) >= lookFrom);
      if (!live.some((r) => r.side === 'buy')) continue;
      const i = upto(s, d);
      if (i < 24 || s.dates[i] < cal[Math.max(0, n - 5)]) continue; // stale: no recent bar (delisted / halted)
      const h = evaluateTicker(t, live, s.bars.slice(0, i + 1), o, d);
      if (h) ranked.push(h);
    }
    ranked.sort(byRank);
    const buys = ranked.filter((h) => h.assessment === 'buy');
    days.push({ date: d, candidates: buys.slice(0, 40).map((h) => ({ ticker: h.ticker, score: h.score, setup: h.setup, filed: h.buys.map((b) => b.filed ?? b.date).sort().at(-1) })), buy: buys.map((h) => h.ticker) });
    if (n % 50 === 0) log(`strategy: ranked ${n + 1}/${cal.length} days (${d}: ${buys.length} buy candidates)`);
  }
  return { days, series: ser, spy };
}

export interface SimResult { rules: Rules; value: number[]; trades: Closed[]; open: Position[]; exposure: number }

/** Index of the first calendar session on or after `date` (a filing on a weekend counts from Monday). */
function sessionAtOrAfter(cal: string[], date: string): number {
  let lo = 0, hi = cal.length; while (lo < hi) { const m = (lo + hi) >> 1; if (cal[m] < date) lo = m + 1; else hi = m; } return lo;
}

/** Pure: which of the day's candidates the entry rule allows, in rank order. `start` = each ticker's day 0 (index into `days`). */
export function entryFilter(day: DayRank, n: number, start: Map<string, number>, anchor: Map<string, number>, e: EntryRule, quote: (t: string) => Quote | null, cal: string[], calPos: number): Candidate[] {
  const out: Candidate[] = [];
  for (const [i, c] of day.candidates.entries()) {
    if (e.topN && i >= e.topN) break;
    const listDays = n - (start.get(c.ticker) ?? n), delay = e.delay ?? 0;
    if (listDays < delay || (e.window != null && listDays > delay + e.window)) continue;
    if (e.maxAge != null && c.filed && calPos - sessionAtOrAfter(cal, c.filed) > e.maxAge) continue;
    if (e.maxFilingDays != null && !(c.filed && (Date.parse(day.date) - Date.parse(c.filed.slice(0, 10))) / 86_400_000 <= e.maxFilingDays)) continue;
    const q = quote(c.ticker), a = anchor.get(c.ticker);
    if (!q) continue;
    if (e.maxVolPct != null && !(q.ind?.vol != null && q.ind.vol * 100 <= e.maxVolPct)) continue;
    if (e.uptrend && !uptrendOk(q.ind)) continue;
    if (e.sma3Above && !sma3AboveOk(q.ind, e.sma3Above)) continue;
    if (e.pullbackPct && !(a && q.close <= a * (1 - e.pullbackPct / 100))) continue;
    if (e.maxChasePct != null && a && q.close > a * (1 + e.maxChasePct / 100)) continue;
    const x = q.ind, cf = e.confirm ?? 'none';
    if (cf !== 'none') {
      if (!x) continue;
      const ok = cf === 'upDay' ? x.pclose != null && q.close > x.pclose : cf === 'downDay' ? x.pclose != null && q.close < x.pclose
        : cf === 'aboveSma5' ? x.sma5 != null && q.close > x.sma5 : cf === 'belowSma5' ? x.sma5 != null && q.close < x.sma5 : cf === 'aboveSma20' ? x.sma20 != null && q.close > x.sma20
        : cf === 'rsiUnder50' ? x.rsi != null && x.rsi < 50 : cf === 'rsiOver50' ? x.rsi != null && x.rsi > 50 : x.hist != null && x.hist > 0;
      if (!ok) continue;
    }
    out.push(c);
  }
  return out;
}

/**
 * Pure: the SMA4H gate for buying on bar i, from the bars before it. "Bar i's high above its SMA4H" (the average of the
 * highs of bars i-3..i) is the same as the high rising above (H[i-1] + H[i-2] + H[i-3]) / 3, a level known before the session
 * opens. If the previous close was above the previous SMA4H, no level is needed (−Infinity). 'aboveRising' also needs
 * SMA4H rising (the high above H[i-4]) and SMA4L rising (the low staying above L[i-4]).
 */
export function sma4hTrigger(bars: Bar[], i: number, mode: Sma4hMode): { level: number; minLow: number | null } | null {
  if (i < 4) return null;
  const H = (k: number) => bars[k].high ?? bars[k].close, L = (k: number) => bars[k].low ?? bars[k].close;
  const prevSma4h = (H(i - 1) + H(i - 2) + H(i - 3) + H(i - 4)) / 4;
  let level = bars[i - 1].close > prevSma4h ? -Infinity : (H(i - 1) + H(i - 2) + H(i - 3)) / 3;
  if (mode === 'aboveRising') level = Math.max(level, H(i - 4));
  return { level, minLow: mode === 'aboveRising' ? L(i - 4) : null };
}
/**
 * Pure: the buy price on bar i under the SMA4H gate, or null when the gate is not met that session. At the next open it
 * is a stop order: bought at the open if already past the level, else at the level once the high reaches it; the low so
 * far is taken as the open (daily bars don't say whether the day's low came before or after the buy). At a close: the
 * whole session must pass, bought at the close.
 */
export function sma4hFill(bars: Bar[], i: number, mode: Sma4hMode, timing: EntryRule['timing']): number | null {
  const g = sma4hTrigger(bars, i, mode);
  if (!g) return null;
  const b = bars[i], hi = b.high ?? b.close, lo = b.low ?? b.close, open = b.open ?? b.close;
  if (!(hi > g.level)) return null;
  if (timing === 'nextOpen') return g.minLow !== null && !(open > g.minLow) ? null : Math.max(open, g.level);
  return g.minLow !== null && !(lo > g.minLow) ? null : b.close;
}
/** Pure: the SMA4H gate live, during the session: completed bars before today, and today's high and low so far. */
export function sma4hLiveOk(done: Bar[], today: { high: number; low: number }, mode: Sma4hMode): boolean {
  const bars = [...done, { date: '', close: today.high, high: today.high, low: today.low }];
  const g = sma4hTrigger(bars, bars.length - 1, mode);
  return !!g && today.high > g.level && (g.minLow === null || today.low > g.minLow);
}

export function simulate(days: DayRank[], ser: Map<string, Series>, r: Rules, calendar: string[]): SimResult {
  const idle = r.idleIn ? ser.get(r.idleIn) : undefined;
  if (r.idleIn && !idle) throw new Error(`idle cash in ${r.idleIn}: no price history`);
  const st: PortState = { cash: 100, start: 100, positions: [], closed: [], lastExit: {} };
  const pos = new Map(calendar.map((d, i) => [d, i]));
  const tradingDays = (a: string, b: string) => (pos.get(b) ?? 0) - (pos.get(a) ?? 0);
  const value: number[] = [];
  const e = r.entry, timing = e.timing ?? 'close';
  const start = new Map<string, number>(), anchor = new Map<string, number>();
  let prevBuy = new Set<string>(), pending: Candidate[] = [];
  let invested = 0;
  for (const [n, day] of days.entries()) {
    const quote = (t: string): Quote | null => {
      const s = ser.get(t); if (!s) return null;
      const i = s.idx.get(day.date); if (i === undefined) return null;
      return { close: s.close[i], ma20: s.ma20[i], ma50: s.ma50[i], ind: s.ind[i] };
    };
    // Idle cash follows SPY: last close to this open, then (after the buys at the open) this open to this close.
    const k = n ? idle?.idx.get(day.date) : undefined, atOpen = timing === 'nextOpen' && k ? (idle!.bars[k].open ?? idle!.close[k]) : null;
    if (k) st.cash *= (atOpen ?? idle!.close[k]) / idle!.close[k - 1];
    const buy = new Set(day.buy);
    for (const t of buy) if (!prevBuy.has(t)) { start.set(t, n); const q = quote(t); if (q) anchor.set(t, q.close); else anchor.delete(t); }
    for (const t of prevBuy) if (!buy.has(t)) { start.delete(t); anchor.delete(t); }
    prevBuy = buy;
    const today = entryFilter(day, n, start, anchor, e, quote, calendar, pos.get(day.date) ?? 0);
    let res;
    // The SMA4H gate is checked on the session of the buy itself; at the next open it works as a stop order (see sma4hFill).
    const fill = (t: string) => { const s = ser.get(t), i = s?.idx.get(day.date); if (!s || i === undefined) return null;
      return e.sma4h ? sma4hFill(s.bars, i, e.sma4h, timing) : timing === 'nextOpen' ? (s.bars[i].open ?? null) : s.close[i]; };
    const gated = (cs: Candidate[]) => (e.sma4h ? cs.filter((c) => fill(c.ticker) !== null) : cs);
    if (timing === 'close') res = stepDay(st, day.date, quote, gated(today), buy, r, tradingDays);
    else {
      if (timing === 'nextOpen') {
        // Bought during the session, so before that day's sales at the close: their cash and slots are free only the next
        // day, and positions are sized on the previous close.
        const markPrice = (t: string) => { const s = ser.get(t), i = s ? upto(s, day.date) : -1; if (!s || i < 0) return null; return s.close[s.dates[i] === day.date ? i - 1 : i] ?? null; };
        const bought = stepDay(st, day.date, quote, gated(pending), buy, r, tradingDays, { allowExits: false, entryPrice: fill, markPrice });
        if (k && atOpen) st.cash *= idle!.close[k] / atOpen;
        res = stepDay(st, day.date, quote, [], buy, r, tradingDays, { allowEntries: false });
        res.opened = bought.opened;
      } else res = stepDay(st, day.date, quote, gated(pending), buy, r, tradingDays);
      pending = today;
    }
    value.push(res.value);
    invested += 1 - st.cash / Math.max(1e-9, res.value);
  }
  return { rules: r, value, trades: st.closed, open: st.positions, exposure: invested / Math.max(1, days.length) };
}

const pct = (x: number) => Math.round(x * 1000) / 10;
export function metrics(sim: SimResult, days: DayRank[], spy: Series) {
  const v = sim.value, n = v.length, mid = Math.floor(n / 2);
  const spyAt = (d: string) => spy.close[upto(spy, d)];
  let peak = -Infinity, dd = 0;
  for (const x of v) { peak = Math.max(peak, x); dd = Math.max(dd, 1 - x / peak); }
  const years = n / 252, total = v[n - 1] / 100 - 1;
  const t = sim.trades;
  return {
    totalPct: pct(total), cagrPct: pct(Math.pow(1 + total, 1 / Math.max(years, 1e-9)) - 1), maxDrawdownPct: pct(dd),
    firstHalfPct: pct(v[mid] / 100 - 1), secondHalfPct: pct(v[n - 1] / v[mid] - 1),
    spyPct: pct(spyAt(days[n - 1].date) / spyAt(days[0].date) - 1), spyFirstHalfPct: pct(spyAt(days[mid].date) / spyAt(days[0].date) - 1), spySecondHalfPct: pct(spyAt(days[n - 1].date) / spyAt(days[mid].date) - 1),
    trades: t.length, winRatePct: t.length ? pct(t.filter((x) => x.ret > 0).length / t.length) : 0,
    avgTradePct: t.length ? pct(t.reduce((a, x) => a + x.ret, 0) / t.length) : 0, avgDays: t.length ? Math.round(t.reduce((a, x) => a + x.days, 0) / t.length) : 0,
    exposurePct: pct(sim.exposure),
  };
}

export function exitGrid(): ExitRule[] {
  const out: ExitRule[] = [];
  for (const stopPct of [null, 8, 12, 20]) for (const trailPct of [null, 10, 15, 25]) for (const takePct of [null, 20, 40])
    for (const maxHoldDays of [null, 20, 40, 60, 120]) for (const trend of ['none', 'ma20', 'ma50'] as const) for (const onSignalLoss of [false, true])
      out.push({ stopPct, trailPct, takePct, maxHoldDays, trend, onSignalLoss });
  return out;
}

/** Run the grid and score the configured rule; `bestInGrid` = highest total among rules that made money in BOTH halves with ≥ 20 trades. */
export async function runStrategyBacktest(ctx: Ctx, opts: { start: string }) {
  const { days, series: ser, spy } = await replayRankings(ctx, opts.start);
  if (days.length < 60) throw new Error('not enough history to backtest');
  const cal = spy.dates;
  const base = { ...DEFAULT_RULES, ...(ctx.cfg.picks ?? {}) } as Rules;
  const rows: Array<{ rules: Rules; m: ReturnType<typeof metrics> }> = [];
  for (const minScore of [0, 85]) for (const exit of exitGrid()) {
    const r: Rules = { ...base, entry: { ...base.entry, minScore }, exit };
    rows.push({ rules: r, m: metrics(simulate(days, ser, r, cal), days, spy) });
  }
  const ok = rows.filter((x) => x.m.trades >= 20 && x.m.firstHalfPct > 0 && x.m.secondHalfPct > 0);
  const best = [...(ok.length ? ok : rows)].sort((a, b) => b.m.totalPct - a.m.totalPct)[0];
  const byTotal = [...rows].sort((a, b) => b.m.totalPct - a.m.totalPct);
  // The dashboard shows the rule actually configured (`picks.exit`, chosen by `strategy lab`); the grid's own best is listed in `top`.
  const configured: Rules = base;
  const chosenSim = simulate(days, ser, configured, cal), chosenM = metrics(chosenSim, days, spy);
  const baselines = {
    'hold forever (no exit)': rows.find((x) => x.rules.entry.minScore === 0 && describeExit(x.rules.exit) === 'hold (no exit)')!.m,
    'hold 60 trading days': rows.find((x) => x.rules.entry.minScore === 0 && describeExit(x.rules.exit) === 'max 60 trading days')!.m,
    'configured rule (config picks.exit)': metrics(simulate(days, ser, base, cal), days, spy),
    'same rule, bought at the same-day close (often not tradable)': metrics(simulate(days, ser, { ...base, entry: { minScore: 0 } }, cal), days, spy),
    'stop −12% · trail 15% · max 60d (first draft)': metrics(simulate(days, ser, { ...base, exit: { stopPct: 12, trailPct: 15, takePct: null, maxHoldDays: 60, trend: 'none', onSignalLoss: false } }, cal), days, spy),
  };
  // Robustness: the median result of every rule sharing one setting (a setting that only wins in one combination is luck).
  const med = (xs: number[]) => { const v = [...xs].sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : 0; };
  const fam = (label: string, key: (r: Rules) => string) => {
    const g = new Map<string, number[]>();
    for (const x of rows) { const k = key(x.rules); g.set(k, [...(g.get(k) ?? []), x.m.totalPct]); }
    return [label, Object.fromEntries([...g].map(([k, v]) => [k, med(v)]))] as const;
  };
  const families = Object.fromEntries([
    fam('max hold (trading days)', (r) => String(r.exit.maxHoldDays ?? 'none')), fam('trailing stop %', (r) => String(r.exit.trailPct ?? 'none')),
    fam('stop-loss %', (r) => String(r.exit.stopPct ?? 'none')), fam('profit target %', (r) => String(r.exit.takePct ?? 'none')),
    fam('trend exit', (r) => r.exit.trend), fam('sell when off buy list', (r) => String(r.exit.onSignalLoss)), fam('entry min score', (r) => String(r.entry.minScore)),
  ]);
  // The same, among "clean" rules only (no trend or buy-list exit, which lose in nearly every combination).
  const clean = rows.filter((x) => x.rules.exit.trend === 'none' && !x.rules.exit.onSignalLoss && x.rules.entry.minScore === 0);
  const cleanByHold = Object.fromEntries([20, 40, 60, 120, null].map((h) => { const v = clean.filter((x) => x.rules.exit.maxHoldDays === h); return [String(h ?? 'none'), { median: med(v.map((x) => x.m.totalPct)), beatSpy: Math.round((v.filter((x) => x.m.totalPct > x.m.spyPct).length / Math.max(1, v.length)) * 100) }]; }));
  // Out-of-sample check: choose on the first half only, then see what that rule did in the second half it never saw.
  const wf = [...rows].filter((x) => x.m.trades >= 10).sort((a, b) => b.m.firstHalfPct - a.m.firstHalfPct)[0];
  const walkForward = { chosenOnFirstHalf: `${wf.rules.entry.minScore ? `score≥${wf.rules.entry.minScore} · ` : ''}${describeExit(wf.rules.exit)}`, firstHalfPct: wf.m.firstHalfPct, secondHalfPct: wf.m.secondHalfPct,
    spySecondHalfPct: wf.m.spySecondHalfPct, chosenRuleSecondHalfRank: [...rows].sort((a, b) => b.m.secondHalfPct - a.m.secondHalfPct).indexOf(best) + 1 };
  const step = Math.max(1, Math.floor(days.length / 260));
  const spy0 = spy.close[upto(spy, days[0].date)];
  const result = {
    generatedAt: new Date().toISOString(), start: days[0].date, end: days.at(-1)!.date, tradingDays: days.length, combos: rows.length, qualifying: ok.length,
    avgBuyCandidates: Math.round(days.reduce((a, d) => a + d.buy.length, 0) / days.length),
    chosen: { rules: configured, describe: describeExit(configured.exit), entryDescribe: describeEntry(configured.entry), ...chosenM }, bestInGrid: { rules: best.rules, describe: describeExit(best.rules.exit), ...best.m },
    top: byTotal.slice(0, 15).map((x) => ({ minScore: x.rules.entry.minScore, exit: describeExit(x.rules.exit), rule: x.rules.exit, qualifies: ok.includes(x), ...x.m })),
    baselines, families, cleanByHold, walkForward,
    curve: days.filter((_, i) => i % step === 0 || i === days.length - 1).map((d) => ({ d: d.date, v: Math.round(chosenSim.value[days.indexOf(d)] * 100) / 100, spy: Math.round(spy.close[upto(spy, d.date)] / spy0 * 10_000) / 100 })),
    exitReasons: Object.entries(chosenSim.trades.reduce((m: Record<string, number>, t) => { const k = t.reason.replace(/ \(.*\)$/, ''); m[k] = (m[k] ?? 0) + 1; return m; }, {})).sort((a, b) => b[1] - a[1]),
  };
  const all = rows.map((x) => ({ minScore: x.rules.entry.minScore, ...x.rules.exit, totalPct: x.m.totalPct, firstHalfPct: x.m.firstHalfPct, secondHalfPct: x.m.secondHalfPct, maxDrawdownPct: x.m.maxDrawdownPct, trades: x.m.trades }));
  writeFileSync(join(ctx.cfg.dataDir, `strategy-backtest-${result.generatedAt.slice(0, 10)}.json`), JSON.stringify({ ...result, all }, null, 2));
  ctx.db.kvSet('strategy:backtest', result);
  return result;
}
