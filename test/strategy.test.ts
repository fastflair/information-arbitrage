import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_RULES, computeIndicators, entryFilter, exitReason, series, simulate, stepDay, type PortState, type Quote, type Rules } from '../src/strategy.ts';
import { forwardFrom } from '../src/trackRecord.ts';
import { healthIssues } from '../src/bots/daily.ts';
import { etClock } from '../src/bots/picks.ts';
import { topBuyTickers } from '../src/bots/highlights.ts';
import { openDb } from '../src/db.ts';

const rule = (o: Partial<Rules['exit']>): Rules['exit'] => ({ stopPct: null, trailPct: null, takePct: null, maxHoldDays: null, trend: 'none', onSignalLoss: false, ...o });
const q = (close: number, ma20: number | null = null, ma50: number | null = null): Quote => ({ close, ma20, ma50 });

test('exit rules: stop, trailing stop off the peak, target, trend, buy-list, time', () => {
  const p = { entryPrice: 100, peak: 130 };
  assert.match(exitReason(p, q(87), 3, true, rule({ stopPct: 12 }))!, /stop-loss/);
  assert.equal(exitReason(p, q(89), 3, true, rule({ stopPct: 12 })), null);
  assert.match(exitReason(p, q(110), 3, true, rule({ trailPct: 15 }))!, /trailing stop/); // 130 × 0.85 = 110.5
  assert.equal(exitReason(p, q(111), 3, true, rule({ trailPct: 15 })), null);
  assert.match(exitReason(p, q(121), 3, true, rule({ takePct: 20 }))!, /profit target/);
  assert.match(exitReason(p, q(105, 106), 3, true, rule({ trend: 'ma20' }))!, /20-day/);
  assert.equal(exitReason(p, q(105, 106), 2, true, rule({ trend: 'ma20' })), null); // not in the first 3 sessions
  assert.match(exitReason(p, q(105), 3, false, rule({ onSignalLoss: true }))!, /buy list/);
  assert.match(exitReason(p, q(105), 20, true, rule({ maxHoldDays: 20 }))!, /time exit/);
  assert.equal(exitReason(p, q(105), 19, true, rule({ maxHoldDays: 20 })), null);
});

test('portfolio: 10% of current value per pick, at most N open, cash never negative, cooldown after a sale', () => {
  const r: Rules = { ...DEFAULT_RULES, maxPositions: 3, positionPct: 10, costBps: 0, cooldownDays: 2, exit: rule({ maxHoldDays: 1 }) };
  const st: PortState = { cash: 100, start: 100, positions: [], closed: [], lastExit: {} };
  const prices: Record<string, number> = { A: 10, B: 20, C: 50, D: 5 };
  const quote = (t: string) => (prices[t] ? q(prices[t]) : null);
  const cands = ['A', 'B', 'C', 'D'].map((t, i) => ({ ticker: t, score: 90 - i, setup: 'momentum' }));
  const cal = ['d0', 'd1', 'd2', 'd3', 'd4'], td = (a: string, b: string) => cal.indexOf(b) - cal.indexOf(a);
  const d0 = stepDay(st, 'd0', quote, cands, new Set(), r, td);
  assert.deepEqual(d0.opened.map((p) => p.ticker), ['A', 'B', 'C']);
  assert.ok(Math.abs(st.cash - 70) < 1e-9);
  prices.A = 12; // A +20%
  const d1 = stepDay(st, 'd1', quote, cands, new Set(), r, td); // all hit the 1-day time exit, then refill
  assert.equal(d1.closed.length, 3);
  assert.ok(Math.abs(d1.closed.find((c) => c.ticker === 'A')!.ret - 0.2) < 1e-9);
  assert.deepEqual(d1.opened.map((p) => p.ticker), ['D']); // A/B/C are cooling down
  assert.ok(st.cash >= 0);
  assert.ok(Math.abs(d1.value - 102) < 1e-9); // 100 + A's $2 gain: compounding value, not a sum of percentages
});

test('simulate: compounding equity curve over trading days', () => {
  const mk = (closes: number[]) => series(closes.map((c, i) => ({ date: `2026-01-${String(i + 1).padStart(2, '0')}`, close: c, low: c })));
  const ser = new Map([['A', mk([10, 11, 12.1, 13.31])]]);
  const days = ser.get('A')!.dates.map((d) => ({ date: d, candidates: [{ ticker: 'A', score: 90, setup: 'momentum' }], buy: ['A'] }));
  const r: Rules = { ...DEFAULT_RULES, maxPositions: 1, positionPct: 100, costBps: 0, exit: rule({}) };
  const sim = simulate(days, ser as any, r, ser.get('A')!.dates);
  assert.ok(Math.abs(sim.value.at(-1)! - 133.1) < 1e-6);
});

test('track record: forward returns and excess over SPY from the first close on/after the alert', () => {
  const bars = (cl: number[]) => cl.map((c, i) => ({ date: `2026-02-${String(i + 1).padStart(2, '0')}`, close: c, low: c }));
  const f = forwardFrom(bars([100, 102, 104, 106, 108, 110, 120]), bars([400, 400, 404, 404, 408, 412, 420]), '2026-02-01')!;
  assert.equal(f.ref, 100);
  assert.ok(Math.abs(f.h5.r! - 0.10) < 1e-9);
  assert.ok(Math.abs(f.h5.x! - (0.10 - 0.03)) < 1e-9);
  assert.equal(f.h20.r, null);
  assert.ok(Math.abs(f.toDate - 0.2) < 1e-9);
});

test('health: a source with no successful poll in 3× its interval (min 12 hours) is flagged; shorter stalls are not', () => {
  const db = openDb(':memory:');
  const ctx = { db, cfg: { whales: { enabled: false, realtime: false } } } as any;
  const t0 = Date.parse('2026-12-08T12:00:00Z');
  db.kvSet('botok:form4', { at: new Date(t0).toISOString() });
  const bots = [{ name: 'form4', everyMs: 5 * 60_000 }];
  assert.equal(healthIssues(ctx, bots, t0 - 3_600_000, t0 + 3 * 3_600_000).length, 0); // a House pass abandoned for a few hours: no alert
  assert.equal(healthIssues(ctx, bots, t0 - 3_600_000, t0 + 11.9 * 3_600_000).length, 0);
  assert.equal(healthIssues(ctx, bots, t0 - 3_600_000, t0 + 12.1 * 3_600_000).length, 1);
});

test('health: the whale stream is flagged only after an hour-long outage, not a brief reconnect', () => {
  const db = openDb(':memory:');
  const ctx = { db, cfg: { whales: { enabled: true, realtime: true } } } as any;
  const t0 = Date.parse('2026-12-08T12:00:00Z'), started = t0 - 5 * 3_600_000, iso = (t: number) => new Date(t).toISOString();
  const status = (connected: boolean, at: number, downSince: string) => db.kvSet('stream:status', { connected, since: '', downSince, at: iso(at) });
  status(false, t0, iso(t0 - 2_000)); // caught mid-reconnect
  assert.equal(healthIssues(ctx, [], started, t0).length, 0);
  status(false, t0, iso(t0 - 59 * 60_000));
  assert.equal(healthIssues(ctx, [], started, t0).length, 0);
  status(false, t0, iso(t0 - 61 * 60_000));
  assert.equal(healthIssues(ctx, [], started, t0).length, 1);
  status(true, t0, '');
  assert.equal(healthIssues(ctx, [], started, t0).length, 0);
  status(true, t0 - 30 * 60_000, ''); // stopped reporting 30 min ago
  assert.equal(healthIssues(ctx, [], started, t0).length, 0);
  status(true, t0 - 61 * 60_000, '');
  assert.equal(healthIssues(ctx, [], started, t0).length, 1);
  status(false, t0, iso(started - 3_600_000)); // outage stamped before this process started counts from start
  assert.equal(healthIssues(ctx, [], t0 - 30 * 60_000, t0).length, 0);
});

test('market clock: regular hours in New York only, weekdays', () => {
  assert.equal(etClock(new Date('2026-12-08T15:00:00Z')).open, true);  // 10:00 ET Tue
  assert.equal(etClock(new Date('2026-12-08T14:00:00Z')).open, false); // 09:00 ET
  assert.equal(etClock(new Date('2026-12-12T15:00:00Z')).open, false); // Saturday
  assert.equal(etClock(new Date('2026-12-25T15:00:00Z')).open, false); // holiday
});

test('copy list: unique buy tickers in rank order, class shares dashed', () => {
  assert.deepEqual(topBuyTickers([{ ticker: 'BRK.B', assessment: 'buy' }, { ticker: 'brk.b', assessment: 'buy' }, { ticker: 'X', assessment: 'watch' }, { ticker: 'KOD', assessment: 'buy' }]), ['BRK-B', 'KOD']);
});

test('indicators: SMA, RSI extremes, MACD histogram sign, ATR on a constant range', () => {
  const up = computeIndicators(Array.from({ length: 60 }, (_, i) => ({ date: String(i), close: 100 + i, low: 99 + i, high: 101 + i })));
  assert.equal(up[59].sma5, (155 + 156 + 157 + 158 + 159) / 5);
  assert.equal(up[59].rsi, 100);                       // only gains
  assert.ok(up[40].hist !== null && up[39].hist !== null);
  assert.ok(Math.abs(up[59].atr! - 2) < 1e-9);        // high − low = 2, gaps of 1 inside the range
  const down = computeIndicators(Array.from({ length: 60 }, (_, i) => ({ date: String(i), close: 200 - i * (i > 40 ? 3 : 0.1), low: 0 })));
  assert.ok(down[50].hist! < 0 && down[50].int5! < 0); // a sharp fall turns the momentum integral negative
  assert.equal(up[10].sma20, null);
});

test('new exits: ATR chandelier, breakeven, not working, 2-close SMA confirm, MACD integral, RSI', () => {
  const ind = (o: object) => ({ sma5: null, sma10: null, sma20: null, sma50: null, pclose: null, psma5: null, psma10: null, psma20: null, psma50: null, hist: null, int5: null, int10: null, rsi: null, prsi: null, atr: null, ...o });
  const qi = (close: number, o: object) => ({ close, ma20: null, ma50: null, ind: ind(o) });
  assert.match(exitReason({ entryPrice: 100, peak: 120 }, qi(112, { atr: 2.5 }), 5, true, rule({ atrTrail: 3 }))!, /ATR/); // stop at 120 − 7.5 = 112.5
  assert.equal(exitReason({ entryPrice: 100, peak: 120 }, qi(113, { atr: 2.5 }), 5, true, rule({ atrTrail: 3 })), null);
  assert.match(exitReason({ entryPrice: 100, peak: 111 }, qi(100, {}), 5, true, rule({ breakevenPct: 10 }))!, /breakeven/);
  assert.equal(exitReason({ entryPrice: 100, peak: 109 }, qi(100, {}), 5, true, rule({ breakevenPct: 10 })), null);
  assert.match(exitReason({ entryPrice: 100, peak: 102 }, qi(99, {}), 10, true, rule({ notWorkingDays: 10 }))!, /not working/);
  assert.equal(exitReason({ entryPrice: 100, peak: 102 }, qi(101, {}), 10, true, rule({ notWorkingDays: 10 })), null);
  assert.equal(exitReason({ entryPrice: 100, peak: 110 }, qi(104, { sma10: 105, pclose: 106, psma10: 105 }), 5, true, rule({ trend: 'sma10', trendConfirm: 2 })), null);
  assert.match(exitReason({ entryPrice: 100, peak: 110 }, qi(104, { sma10: 105, pclose: 104.5, psma10: 105 }), 5, true, rule({ trend: 'sma10', trendConfirm: 2 }))!, /2 closes/);
  assert.match(exitReason({ entryPrice: 100, peak: 110 }, qi(104, { int10: -0.1 }), 5, true, rule({ macd: 'int10' }))!, /integral/);
  assert.match(exitReason({ entryPrice: 100, peak: 110 }, qi(104, { prsi: 72, rsi: 69 }), 1, true, rule({ rsi: 'drop70' }))!, /RSI/);
});

test('entry timing: next open fills at the following open; delay and pullback gate entries', () => {
  const bars = [100, 102, 99, 104, 106, 103, 108].map((c, i) => ({ date: `2026-02-0${i + 1}`, close: c, low: c, open: c - 1 }));
  const ser = new Map([['AAA', series(bars)]]), cal = bars.map((b) => b.date);
  const days = cal.map((date) => ({ date, candidates: [{ ticker: 'AAA', score: 90, setup: 'uptrend', filed: '2026-02-01' }], buy: ['AAA'] }));
  const rules = (entry: Partial<Rules['entry']>): Rules => ({ ...DEFAULT_RULES, maxPositions: 1, positionPct: 100, costBps: 0, entry: { minScore: 0, ...entry }, exit: rule({}) });
  const entryOf = (e: Partial<Rules['entry']>) => { const s = simulate(days, ser, rules(e), cal); return s.open[0] ? [s.open[0].entryDate, s.open[0].entryPrice] : null; };
  assert.deepEqual(entryOf({}), ['2026-02-01', 100]);                       // same-day close
  assert.deepEqual(entryOf({ timing: 'nextOpen' }), ['2026-02-02', 101]);    // next session's open
  assert.deepEqual(entryOf({ timing: 'nextClose' }), ['2026-02-02', 102]);
  assert.deepEqual(entryOf({ delay: 3 }), ['2026-02-04', 104]);
  assert.deepEqual(entryOf({ pullbackPct: 1 }), ['2026-02-03', 99]);         // first close ≥ 1% under day 0's 100
  assert.equal(entryOf({ maxAge: 0, delay: 1 }), null);                      // filing too old by then
  const q = (t: string) => ({ close: 100, ma20: null, ma50: null });
  assert.equal(entryFilter(days[0], 0, new Map([['AAA', 0]]), new Map([['AAA', 100]]), { minScore: 0, topN: 1 }, q, cal, 0).length, 1);
});

test('3-day average vs slower averages: buy filter (needs the history to exist) and cross-under sell', async () => {
  const { computeIndicators, sma3AboveOk, exitReason } = await import('../src/strategy.ts');
  const rising = Array.from({ length: 210 }, (_, i) => ({ date: `d${i}`, close: 100 + i, low: 100 + i }));
  const x = computeIndicators(rising).at(-1)!;
  assert.ok(Math.abs(x.sma200! - (100 + 209 - 99.5)) < 1e-9);
  assert.ok(sma3AboveOk(x, 200) && sma3AboveOk(x, 'all') && sma3AboveOk(x, 10));
  assert.equal(sma3AboveOk(computeIndicators(rising.slice(0, 150)).at(-1)!, 200), false); // no 200-day average yet
  const fell = computeIndicators([...rising, ...[250, 240, 230, 220].map((c, i) => ({ date: `e${i}`, close: c, low: c }))]).at(-1)!;
  assert.equal(sma3AboveOk(fell, 10), false);
  const r = { stopPct: null, trailPct: null, takePct: null, maxHoldDays: null, trend: 'none' as const, onSignalLoss: false, sma3Under: 10 as const };
  assert.match(exitReason({ entryPrice: 200, peak: 250 }, { close: 220, ma20: null, ma50: null, ind: fell }, 5, true, r)!, /under the 10-day average/);
  assert.equal(exitReason({ entryPrice: 200, peak: 300 }, { close: 309, ma20: null, ma50: null, ind: x }, 5, true, r), null);
});

test('sell when a gain starts to decline or the price stops gaining', () => {
  const p = { entryPrice: 100, peak: 130 }, r = rule({ stopPct: 20, gainUnder: 20, stalledDays: 20 });
  const ind = (o: object) => ({ sma20: 90, pclose20: 80, ...o }) as unknown as NonNullable<Quote['ind']>;
  const qd = (close: number, o: object, settled?: Quote['settled']): Quote => ({ close, ma20: null, ma50: null, ind: ind(o), settled });
  assert.match(exitReason(p, qd(110, { sma20: 112 }), 3, true, r)!, /starting to decline/);
  assert.equal(exitReason(p, qd(114, { sma20: 112 }), 3, true, r), null); // still above its average
  assert.equal(exitReason(p, qd(95, { sma20: 112 }), 3, true, r), null); // a loss is left to the stop and the stall rule
  assert.match(exitReason(p, qd(79.9, {}), 3, true, r)!, /stop-loss/);
  assert.match(exitReason(p, qd(110, { pclose20: 110 }), 20, true, r)!, /stopped gaining/); // a winner that went flat is sold too
  assert.equal(exitReason(p, qd(110, { pclose20: 110 }), 19, true, r), null);
  assert.equal(exitReason(p, qd(110, { pclose20: 105 }), 40, true, r), null); // still gaining: keep it
  // Live: decided on the last finished close, not on the moving price, and never on the entry day.
  const up = { close: 115, ind: ind({ sma20: 112 }) }, down = { close: 110, ind: ind({ sma20: 112 }) };
  assert.equal(exitReason(p, qd(110, { sma20: 112 }, up), 3, true, r), null);
  assert.match(exitReason(p, qd(115, { sma20: 112 }, down), 3, true, r)!, /starting to decline/);
  assert.equal(exitReason(p, qd(115, { sma20: 112 }, down), 0, true, r), null);
  const s = rule({ stopPct: 10, trailPct: 30, notWorkingDays: 15 }), at = (close: number) => ({ close, ind: ind({}) });
  assert.equal(exitReason({ entryPrice: 100, peak: 100 }, qd(88, {}, at(95)), 3, true, s), null); // an intraday dip is not a sale
  assert.match(exitReason({ entryPrice: 100, peak: 100 }, qd(95, {}, at(89)), 3, true, s)!, /stop-loss/);
  assert.equal(exitReason({ entryPrice: 100, peak: 300 }, qd(200, {}, at(215)), 90, true, s), null); // a big winner keeps running
  assert.match(exitReason({ entryPrice: 100, peak: 300 }, qd(215, {}, at(209)), 90, true, s)!, /trailing stop/); // and is closed 30% off its high
});
