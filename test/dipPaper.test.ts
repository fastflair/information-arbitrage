import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeIndicators, entryFilter, exitReason, type Ind, type Quote } from '../src/strategy.ts';
import { dipEntry, dipExit, firstOpenAfter } from '../src/bots/dipPaper.ts';
import type { Bar } from '../src/data/prices.ts';

const day = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
const mk = (closes: number[]): Bar[] => closes.map((c, i) => ({ date: day(i), open: c, close: c, high: c * 1.005, low: c * 0.995 }));

test('indicators: RSI(2), stochastic, EWMA volatility, close two sessions back', () => {
  const calm = mk(Array.from({ length: 80 }, (_, i) => 100 + Math.sin(i / 3)));
  const x = computeIndicators([...calm.slice(0, 78), { date: day(78), close: 95, open: 99, high: 99, low: 95 }, { date: day(79), close: 93, open: 95, high: 95, low: 93 }]).at(-1)!;
  assert.ok(x.rsi2! < 5, `rsi2 ${x.rsi2}`);
  assert.ok(x.stoch! < 5, `stoch ${x.stoch}`);
  assert.equal(x.pclose2, calm[77].close);
  const quiet = computeIndicators(calm).at(-1)!.vol!, wild = computeIndicators(mk(Array.from({ length: 80 }, (_, i) => 100 * (i % 2 ? 1.08 : 0.94)))).at(-1)!.vol!;
  assert.ok(quiet < 0.3 && wild > 1, `vol ${quiet} ${wild}`);
});

test('entry: volatility filter skips volatile stocks', () => {
  const ind = (vol: number) => ({ vol } as Ind);
  const quote = (t: string): Quote => ({ close: 10, ma20: null, ma50: null, ind: ind(t === 'CALM' ? 0.35 : 0.9) });
  const day0 = { date: day(0), candidates: [{ ticker: 'CALM', score: 80, setup: 'x' }, { ticker: 'WILD', score: 90, setup: 'x' }], buy: ['CALM', 'WILD'] };
  const out = entryFilter(day0, 0, new Map([['CALM', 0], ['WILD', 0]]), new Map(), { minScore: 0, maxVolPct: 60 }, quote, [day(0)], 0);
  assert.deepEqual(out.map((c) => c.ticker), ['CALM']);
});

test('exit: RSI(2) pop and two down days', () => {
  const r = { stopPct: null, trailPct: null, takePct: null, maxHoldDays: null, trend: 'none' as const, onSignalLoss: false, rsi2Over: 90, downDays: 2 };
  const p = { entryPrice: 100, peak: 100 };
  assert.match(exitReason(p, { close: 101, ma20: null, ma50: null, ind: { rsi2: 95 } as Ind }, 1, true, r)!, /RSI\(2\)/);
  assert.match(exitReason(p, { close: 98, ma20: null, ma50: null, ind: { rsi2: 20, pclose: 99, pclose2: 100 } as Ind }, 1, true, r)!, /2 down days/);
  assert.equal(exitReason(p, { close: 98, ma20: null, ma50: null, ind: { rsi2: 20, pclose: 99, pclose2: 98 } as Ind }, 1, true, r), null);
});

test('dip paper: first open after the notice, dip entry within 3 sessions, exits', () => {
  const bars = mk(Array.from({ length: 70 }, () => 100));
  assert.equal(firstOpenAfter(bars, `${day(60)}T13:00:00Z`), 60);   // 8am ET: that day's open
  assert.equal(firstOpenAfter(bars, `${day(60)}T21:00:00Z`), 61);   // after the close: next session
  const ind = (o: Record<number, Partial<Ind>>) => bars.map((_, i) => ({ ...(o[i] ?? { rsi2: 50, stoch: 50, vol: 0.3 }) } as Ind));
  const dip = { rsi2: 5, stoch: 10, vol: 0.4 };
  assert.equal(dipEntry(bars, ind({ 61: dip }), 61), 62);             // close of 61 dips → buy the open of 62
  assert.equal(dipEntry(bars, ind({ 61: { ...dip, vol: 0.8 } }), 61), -2); // too volatile, window passes
  assert.equal(dipEntry(bars.slice(0, 62), ind({}), 61), -1);         // window not over yet
  const zig = (n: number) => Array.from({ length: n }, (_, i) => (i % 2 ? 99.6 : 100)); // RSI(2) ~ 33/67, never 2 down days
  const up = mk([...zig(62), 100, 106, 106, 106]);
  const x = dipExit(up, computeIndicators(up), 62)!;
  assert.equal(x.idx, 64); assert.match(x.reason, /RSI|target/);      // +6% close on day 63: sold at the next open
  const side = mk(zig(80));
  const t = dipExit(side, computeIndicators(side), 62)!;
  assert.equal(t.idx, 71); assert.equal(t.reason, 'time (10 sessions)');
});

test('SMA3-under-SMA5 exit fires only when the 3-day average is below the 5-day', () => {
  const base = { stopPct: null, trailPct: null, takePct: null, maxHoldDays: null, trend: 'none' as const, onSignalLoss: false, sma3x5: true };
  const p = { entryPrice: 100, peak: 105 };
  const q = (sma3: number, sma5: number) => ({ close: 101, ma20: null, ma50: null, ind: { sma3, sma5 } as unknown as Ind });
  assert.match(exitReason(p, q(100, 102), 4, true, base) ?? '', /3-day average/);
  assert.equal(exitReason(p, q(103, 102), 4, true, base), null);
});
