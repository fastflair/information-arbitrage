import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeIndicators, sma3hFill, sma3hLiveOk, sma3hTrigger } from '../src/strategy.ts';
import type { Bar } from '../src/data/prices.ts';

// NYAX, Dec 5–11 2026 (the Dec 5 bar is a stand-in; only Dec 8–11 matter here).
const nyax: Bar[] = [
  { date: '2026-12-04', open: 55, high: 55.6, low: 54, close: 54.5 },
  { date: '2026-12-05', open: 54, high: 55.57, low: 52, close: 52.5 },
  { date: '2026-12-08', open: 52.15, high: 52.36, low: 51.8001, close: 52.04 },
  { date: '2026-12-09', open: 51.25, high: 52.07, low: 51.25, close: 51.62 },
  { date: '2026-12-10', open: 50.32, high: 50.95, low: 48.655, close: 48.9 },
];

test('SMA3H and SMA3L are the 3-day averages of the highs and lows', () => {
  const x = computeIndicators(nyax).at(-1)!;
  assert.ok(Math.abs(x.sma3h! - (52.36 + 52.07 + 50.95) / 3) < 1e-9);
  assert.ok(Math.abs(x.sma3l! - (51.8001 + 51.25 + 48.655) / 3) < 1e-9);
});

test('NYAX on Dec 11: high 50.69 under its SMA3H and the prior close under the prior SMA3H, so no buy', () => {
  assert.equal(sma3hLiveOk(nyax, { high: 50.6885, low: 48.9 }, 'above'), false);
  // The high needed: above (52.07 + 50.95) / 2 = 51.51.
  assert.equal(sma3hTrigger([...nyax, { date: 'x', close: 0, high: 0, low: 0 }], 5, 'above')!.level, (52.07 + 50.95) / 2);
  assert.equal(sma3hLiveOk(nyax, { high: 51.6, low: 50 }, 'above'), true);
});

test('a prior close above the prior SMA3H passes without a new high; the rising version also needs H > H[-3] and L > L[-3]', () => {
  const up: Bar[] = [...nyax.slice(0, 4), { date: '2026-12-10', open: 51.7, high: 52.5, low: 51.6, close: 52.4 }];
  assert.equal(sma3hLiveOk(up, { high: 52.0, low: 51.9 }, 'above'), true);
  assert.equal(sma3hLiveOk(up, { high: 52.0, low: 51.9 }, 'aboveRising'), false); // high 52.0 not above 52.36 (3 sessions back)
  assert.equal(sma3hLiveOk(up, { high: 52.5, low: 51.9 }, 'aboveRising'), true);
  assert.equal(sma3hLiveOk(up, { high: 52.5, low: 51.7 }, 'aboveRising'), false); // low 51.7 not above 51.8001
});

test('in the backtest, the next-open buy is a stop order at the SMA3H level', () => {
  const day = (o: number, h: number): Bar => ({ date: '2026-12-11', open: o, high: h, low: Math.min(o, 49), close: h - 0.1 });
  assert.equal(sma3hFill([...nyax, day(50.2, 50.69)], 5, 'above', 'nextOpen'), null);
  assert.equal(sma3hFill([...nyax, day(50.2, 52)], 5, 'above', 'nextOpen'), (52.07 + 50.95) / 2);
  assert.equal(sma3hFill([...nyax, day(51.8, 52)], 5, 'above', 'nextOpen'), 51.8); // gapped above the level: bought at the open
});
