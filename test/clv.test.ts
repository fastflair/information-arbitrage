import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeTime, copyClv, priceAt, summarizeClv } from '../src/bots/clv.ts';
import { BEST_DEFAULTS, selectGated } from '../src/bots/bestBets.ts';

const pts = [{ t: 0, p: 0.40 }, { t: 600, p: 0.42 }, { t: 900, p: 0.43 }, { t: 5000, p: 0.47 }, { t: 9000, p: 1 }];

test('price at a time is the last point at or before it', () => {
  assert.equal(priceAt(pts, 899), 0.42);
  assert.equal(priceAt(pts, 900), 0.43);
  assert.equal(priceAt(pts, -1), null);
});

test('copy CLV uses the price 15 minutes after the trade and the last price a minute before the close', () => {
  assert.ok(Math.abs(copyClv(pts, 0, 6000)! - (0.47 - 0.43)) < 1e-9);
  assert.equal(copyClv(pts, 0, 9100), null); // closing price already resolved to 1: not a market price
});

test('close time is the game start when it comes first', () => {
  assert.equal(closeTime({ gameStartTime: '2026-12-10 03:30:00+00', endDate: '2026-12-17T00:00:00Z' }), Date.parse('2026-12-10T03:30:00Z') / 1000);
  assert.equal(closeTime({}), null);
});

test('wallet score averages bets on one market first and takes t across markets', () => {
  const s = summarizeClv([{ cond: 'a', clv: 0.02 }, { cond: 'a', clv: 0.04 }, { cond: 'b', clv: 0.01 }, { cond: 'c', clv: 0.02 }]);
  assert.equal(s.markets, 3); assert.equal(s.n, 4); assert.equal(s.pts, 2);
  assert.ok(s.t! > 3);
});

test('the CLV gate needs t, enough markets, a positive edge and a settled score above the floor', () => {
  const w = (wallet: string, z: number) => ({ wallet, rank: 1, name: wallet, pnl: 0, volume: 0, tags: [], stats: { method: 'settled', qualified: true, z, edge: 0.1, edgeLow: 0.05 } as any });
  const clv = { at: '', days: 30, delayMin: 15, wallets: { a: { n: 80, markets: 50, pts: 0.6, t: 3.3, pctPos: 60 }, b: { n: 80, markets: 50, pts: 0.6, t: 1.5, pctPos: 55 }, c: { n: 20, markets: 12, pts: 2, t: 3, pctPos: 70 }, d: { n: 80, markets: 50, pts: 0.6, t: 3.3, pctPos: 60 } } };
  const got = selectGated([w('a', 0.1), w('b', 3), w('c', 3), w('d', -1)], clv, BEST_DEFAULTS);
  assert.deepEqual(got.map((x) => x.wallet), ['a']);
  assert.equal(got[0].edge, 0.006);
  assert.deepEqual(selectGated([w('b', 3)], clv, { ...BEST_DEFAULTS, gate: 'settled' }).map((x) => x.wallet), ['b']);
});

test('near-qualifying wallets: positive copy CLV with a looser t and market bar, excluding wallets that already pass', async () => {
  const { selectNear } = await import('../src/bots/bestBets.ts');
  const w = (wallet: string) => ({ wallet, rank: 1, name: wallet, pnl: 0, volume: 0, tags: [], stats: { method: 'settled', z: 0.5 } as any });
  const clv = { at: '', days: 30, delayMin: 15, wallets: { a: { n: 80, markets: 50, pts: 0.6, t: 3.3, pctPos: 60 }, b: { n: 30, markets: 14, pts: 2.1, t: 2.9, pctPos: 52 }, c: { n: 20, markets: 8, pts: 2, t: 3, pctPos: 70 }, d: { n: 40, markets: 30, pts: -0.3, t: 1.8, pctPos: 40 }, e: { n: 50, markets: 49, pts: 0.8, t: 2.1, pctPos: 57 } } };
  const got = selectNear([w('a'), w('b'), w('c'), w('d'), w('e')], clv, BEST_DEFAULTS, new Set(['a']));
  assert.deepEqual(got.map((x) => x.wallet), ['b', 'e']);
});
