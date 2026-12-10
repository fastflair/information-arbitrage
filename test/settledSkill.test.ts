import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clusterZ, settledStats, type SettledBet } from '../src/bots/settledSkill.ts';

const bet = (i: number, won: boolean, price = 0.5, event = `e${i}`): SettledBet => ({ price, won, event, t: 1_000 + i, usd: 2000 });

test('a record like the "skill 4.5" wallet (41% wins at ~49% prices) scores negative and does not qualify', () => {
  const bets = Array.from({ length: 200 }, (_, i) => bet(i, i % 100 < 41, 0.49));
  const s = settledStats(bets);
  assert.ok(s.z < 0 && s.ret < 0);
  assert.equal(s.qualified, false);
});

test('real, steady skill qualifies: 62% wins at 50¢ in both halves', () => {
  const bets = Array.from({ length: 200 }, (_, i) => bet(i, i % 50 < 31));
  const s = settledStats(bets);
  assert.ok(s.z >= 2 && s.zFirst > 0 && s.zSecond > 0 && s.ret > 0, JSON.stringify(s));
  assert.equal(s.qualified, true);
});

test('walk-forward: all the skill in the first half (it faded) does not qualify', () => {
  const bets = Array.from({ length: 200 }, (_, i) => bet(i, i < 100 ? i % 4 !== 0 : i % 5 < 2));
  const s = settledStats(bets);
  assert.ok(s.zFirst > 0 && s.zSecond < 0);
  assert.equal(s.qualified, false);
});

test('bets on one event count as one unit: three wins on one game are not three independent wins', () => {
  const one = clusterZ([bet(1, true, 0.5, 'g'), bet(2, true, 0.5, 'g'), bet(3, true, 0.5, 'g')]);
  const three = clusterZ([bet(1, true, 0.5, 'a'), bet(2, true, 0.5, 'b'), bet(3, true, 0.5, 'c')]);
  assert.ok(one.z < three.z);
  assert.equal(one.z, 1); // 1.5 / √(1.5²)
});

test('too few bets never qualify, however good', () => {
  assert.equal(settledStats(Array.from({ length: 40 }, (_, i) => bet(i, true))).qualified, false);
});
