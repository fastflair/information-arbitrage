import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeIndicators, describeEntry, entryFilter, uptrendOk, type Ind, type Quote } from '../src/strategy.ts';
import type { Bar } from '../src/data/prices.ts';

const day = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
const mk = (closes: number[]): Bar[] => closes.map((c, i) => ({ date: day(i), open: c, close: c, high: c * 1.005, low: c * 0.995 }));
const wave = Array.from({ length: 80 }, (_, i) => 100 + 5 * Math.sin(i / 4) + i / 10);

test('EMA23 and RSI(5) match a direct calculation', () => {
  const xs = computeIndicators(mk(wave)), x = xs.at(-1)!;
  let e = wave[0]; for (const c of wave.slice(1)) e = c * (2 / 24) + e * (22 / 24);
  assert.ok(Math.abs(x.ema23! - e) < 1e-9);
  let g = 0, l = 0;
  for (let i = 1; i < wave.length; i++) { const d = wave[i] - wave[i - 1], u = Math.max(d, 0), v = Math.max(-d, 0); if (i <= 5) { g += u / 5; l += v / 5; } else { g = (4 * g + u) / 5; l = (4 * l + v) / 5; } }
  assert.ok(Math.abs(x.rsi5! - (100 - 100 / (1 + g / l))) < 1e-9);
  assert.equal(xs[39].ema23, null);
  assert.notEqual(xs[40].ema23, null);
});

test('uptrend needs the low above the EMA and the fast RSI above the slow one', () => {
  const ok = { low: 101, ema23: 100, rsi5: 60, rsi: 55 } as Ind;
  assert.equal(uptrendOk(ok), true);
  assert.equal(uptrendOk({ ...ok, low: 99.9 }), false);
  assert.equal(uptrendOk({ ...ok, rsi5: 54 }), false);
  assert.equal(uptrendOk({ ...ok, ema23: null }), false);
  assert.equal(uptrendOk(undefined), false);
});

test('entry filter: uptrend stocks only, and only when the rule is on', () => {
  const quote = (t: string): Quote => ({ close: 102, ma20: null, ma50: null, ind: { low: t === 'UP' ? 101 : 99, ema23: 100, rsi5: 60, rsi: 55 } as Ind });
  const d = { date: day(0), candidates: [{ ticker: 'DOWN', score: 90, setup: 'x' }, { ticker: 'UP', score: 80, setup: 'x' }], buy: ['DOWN', 'UP'] };
  const run = (uptrend: boolean) => entryFilter(d, 0, new Map([['UP', 0], ['DOWN', 0]]), new Map(), { minScore: 0, uptrend }, quote, [day(0)], 0).map((c) => c.ticker);
  assert.deepEqual(run(true), ['UP']);
  assert.deepEqual(run(false), ['DOWN', 'UP']);
  assert.match(describeEntry({ minScore: 0, uptrend: true }), /23-day EMA & RSI\(5\) above RSI\(14\)/);
});
