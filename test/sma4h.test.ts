import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeIndicators, sma4hFill, sma4hLiveOk, sma4hTrigger } from '../src/strategy.ts';
import type { Bar } from '../src/data/prices.ts';

// NYAX, Dec 4–11 2026 (real daily bars).
const nyax: Bar[] = [
  { date: '2026-12-04', open: 52.45, high: 53.11, low: 51.16, close: 51.16 },
  { date: '2026-12-07', open: 51.15, high: 51.46, low: 50.695, close: 50.83 },
  { date: '2026-12-08', open: 52.15, high: 52.36, low: 51.8001, close: 52.04 },
  { date: '2026-12-09', open: 51.25, high: 52.07, low: 51.25, close: 51.62 },
  { date: '2026-12-10', open: 50.32, high: 50.95, low: 48.655, close: 48.9 },
];

test('SMA4H and SMA4L are the 4-day averages of the highs and lows', () => {
  const x = computeIndicators(nyax).at(-1)!;
  assert.ok(Math.abs(x.sma4h! - (51.46 + 52.36 + 52.07 + 50.95) / 4) < 1e-9);
  assert.ok(Math.abs(x.sma4l! - (50.695 + 51.8001 + 51.25 + 48.655) / 4) < 1e-9);
});

test('NYAX on Dec 11: high 50.69 under its SMA4H and the prior close under the prior SMA4H, so no buy', () => {
  assert.equal(sma4hLiveOk(nyax, { high: 50.6885, low: 48.9 }, 'above'), false);
  // The high needed: above (52.36 + 52.07 + 50.95) / 3 = 51.793.
  assert.equal(sma4hTrigger([...nyax, { date: 'x', close: 0, high: 0, low: 0 }], 5, 'above')!.level, (52.36 + 52.07 + 50.95) / 3);
  assert.equal(sma4hLiveOk(nyax, { high: 51.6, low: 50 }, 'above'), false); // passed the old 3-day level (51.51)
  assert.equal(sma4hLiveOk(nyax, { high: 51.8, low: 50 }, 'above'), true);
});

test('a prior close above the prior SMA4H passes without a new high; the rising version also needs H > H[-4] and L > L[-4]', () => {
  const up: Bar[] = [...nyax.slice(0, 4), { date: '2026-12-10', open: 51.7, high: 52.5, low: 51.6, close: 52.4 }];
  assert.equal(sma4hLiveOk(up, { high: 52.0, low: 51.9 }, 'above'), true);
  assert.equal(sma4hLiveOk(up, { high: 51.4, low: 51 }, 'aboveRising'), false); // high 51.4 not above 51.46 (4 sessions back)
  assert.equal(sma4hLiveOk(up, { high: 52.0, low: 51.9 }, 'aboveRising'), true);
  assert.equal(sma4hLiveOk(up, { high: 52.0, low: 50.6 }, 'aboveRising'), false); // low 50.6 not above 50.695
});

test('in the backtest, the next-open buy is a stop order at the SMA4H level', () => {
  const day = (o: number, h: number): Bar => ({ date: '2026-12-11', open: o, high: h, low: Math.min(o, 49), close: h - 0.1 });
  assert.equal(sma4hFill([...nyax, day(50.2, 50.69)], 5, 'above', 'nextOpen'), null);
  assert.equal(sma4hFill([...nyax, day(50.2, 52)], 5, 'above', 'nextOpen'), (52.36 + 52.07 + 50.95) / 3);
  assert.equal(sma4hFill([...nyax, day(51.8, 52)], 5, 'above', 'nextOpen'), 51.8); // gapped above the level: bought at the open
});
