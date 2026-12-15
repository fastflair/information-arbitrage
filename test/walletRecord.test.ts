import { test } from 'node:test';
import assert from 'node:assert/strict';
import { breakEven, walletEdge, walletRecord, withOurRecord } from '../src/bots/walletRecord.ts';

test('walletRecord: small lucky record is shrunk hard toward zero', () => {
  const bets = Array.from({ length: 16 }, (_, i) => ({ price: 0.48, won: i < 14 })); // 87.5% vs 48%
  const r = walletRecord(bets, 0.03);
  assert.ok(r.excess > 0.39 && r.excess < 0.40);
  assert.ok(r.shrunk > 0.02 && r.shrunk < 0.03, String(r.shrunk));
});

test('walletRecord: no bets, no adjustment', () => {
  assert.equal(walletRecord([]).shrunk, 0);
});

test('breakEven adds the taker fee', () => {
  assert.equal(Math.round(breakEven(0.64, 0.11) * 1000) / 1000, 0.665);
});

test('walletEdge: precise copy CLV dominates a noisy win record; both missing gives 0', () => {
  const e = walletEdge({ n: 21, excess: 0.0224, se: 0.1058 }, 0.58, 3.66, 0.03);
  assert.ok(e > 0.0055 && e < 0.006, String(e));
  assert.equal(walletEdge({ n: 0, excess: 0, se: 0 }, null, null), 0);
  // Two agreeing measures beat either alone.
  assert.ok(walletEdge({ n: 16, excess: 0.3956, se: 0.1208 }, 1.9, 2.85) > walletEdge({ n: 0, excess: 0, se: 0 }, 1.9, 2.85));
});

test('withOurRecord: a 5/7 record at ~49¢ moves a +0.5 pt wallet edge only slightly; no record leaves it', () => {
  const prices = [0.325, 0.535, 0.515, 0.455, 0.52, 0.64, 0.45], won = [true, true, true, false, true, false, true];
  const rec = walletRecord(prices.map((price, i) => ({ price, won: won[i] })));
  assert.ok(rec.excess > 0.21 && rec.excess < 0.23, String(rec.excess));
  const e = withOurRecord(0.005, rec, 0.03);
  assert.ok(e > 0.009 && e < 0.012, String(e));
  assert.equal(withOurRecord(0.005, null), 0.005);
  assert.equal(withOurRecord(0.005, walletRecord([])), 0.005);
});

test('withOurRecord: a losing record pulls the edge down', () => {
  const rec = walletRecord(Array.from({ length: 40 }, (_, i) => ({ price: 0.5, won: i < 14 })));
  assert.ok(withOurRecord(0.02, rec, 0.03) < 0.02);
});
