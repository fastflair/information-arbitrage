import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sellPlanLine, sellReason, shouldOpen, TRACK_DEFAULTS } from '../src/bots/polyBets.ts';

const bet = { target: 0.52, wallets: [{ wallet: 'w', name: 'w', z: 4.5, shares: 76_000 }] };

test('sell: skilled wallet sold more than half (a hedge counts, via net shares)', () => {
  assert.match(sellReason(bet, 0.45, 30_000, TRACK_DEFAULTS)!, /sold: now hold 39%/);
  assert.equal(sellReason(bet, 0.45, 75_500, TRACK_DEFAULTS), null); // small in-game trades are not an exit
  assert.match(sellReason(bet, 0.45, -500, TRACK_DEFAULTS)!, /now hold 0%/); // flipped to the other side
});

test('sell: take profit at the target, not before; off when disabled; unknown holdings do not sell', () => {
  assert.equal(sellReason(bet, 0.515, 76_000, TRACK_DEFAULTS), null);
  assert.match(sellReason(bet, 0.52, 76_000, TRACK_DEFAULTS)!, /take profit/);
  assert.equal(sellReason(bet, 0.6, 76_000, { ...TRACK_DEFAULTS, takeProfit: false }), null);
  assert.equal(sellReason(bet, 0.4, null, TRACK_DEFAULTS), null);
});

test('open: enough edge left, not already open, not just closed, under the cap', () => {
  const item = { tokenId: 't', edgeLeft: 0.145 };
  assert.equal(shouldOpen(item, new Set(), new Set(), 0, TRACK_DEFAULTS), true);
  assert.equal(shouldOpen({ ...item, edgeLeft: 0.03 }, new Set(), new Set(), 0, TRACK_DEFAULTS), false);
  assert.equal(shouldOpen(item, new Set(['t']), new Set(), 1, TRACK_DEFAULTS), false);
  assert.equal(shouldOpen(item, new Set(), new Set(['t']), 0, TRACK_DEFAULTS), false);
  assert.equal(shouldOpen(item, new Set(), new Set(), 10, TRACK_DEFAULTS), false);
});

test('sell plan text matches the sell rules in force', () => {
  assert.match(sellPlanLine({ ...TRACK_DEFAULTS, takeProfit: false }, 0.602), /^Sell plan: SELL alert if the skilled wallet sells 50%\+ .*hold to the result/);
  assert.doesNotMatch(sellPlanLine({ ...TRACK_DEFAULTS, takeProfit: false }, 0.602), /0\.602/);
  assert.match(sellPlanLine(TRACK_DEFAULTS, 0.602), /reaches 0\.602 \(take profit\)/);
});

import { edgeNote, netEdge } from '../src/bots/polyBets.ts';
test('net edge after the polymarket.us price and taker fee', () => {
  // 0.7 pts edge, US ask 1¢ above polymarket.com, fee 0.11·0.54·0.46 ≈ 2.73¢ → about −3.0 pts.
  assert.ok(Math.abs(netEdge(0.007, 0.53, 0.54, TRACK_DEFAULTS) - (0.007 - 0.01 - 0.11 * 0.54 * 0.46)) < 1e-9);
  // Same price on both (US price unknown): half a tick is charged instead.
  assert.ok(Math.abs(netEdge(0.05, 0.5, 0.5, TRACK_DEFAULTS) - (0.05 - 0.11 * 0.25 - 0.005)) < 1e-9);
});

test('hold to result: plan text says no early sell', () => {
  assert.match(sellPlanLine({ ...TRACK_DEFAULTS, holdToResult: true }, 0.6), /Hold to the result: no early sell/);
});

test('edgeNote: no edge-left text when the entry price is ignored', () => {
  assert.equal(edgeNote({ ignoreEntryPrice: true }, -0.007), '');
  assert.equal(edgeNote({ ignoreEntryPrice: false }, 0.007), '; edge left +0.7 pts');
});
