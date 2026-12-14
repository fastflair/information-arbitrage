import { test } from 'node:test';
import assert from 'node:assert/strict';
import { breakEven, walletRecord } from '../src/bots/walletRecord.ts';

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
