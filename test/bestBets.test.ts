import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BEST_DEFAULTS, rankBestBets, teamSide, type Held } from '../src/bots/bestBets.ts';

const pos = (o: Record<string, unknown>) => ({ condition_id: 'c1', token_id: 't1', outcome: 'Yes', title: 'Will X happen?', slug: 'will-x', event_slug: 'will-x', current_size: 10_000, current_price: 0.4, avg_price: 0.38, end_date: '2027-01-01', ...o });
const held = (wallet: string, p: Record<string, unknown>, z = 4.5, edge = 0.14): Held => ({ wallet, name: wallet, z, edge, pos: pos(p) as Held['pos'] });
const live = () => true;

test('an unhedged skilled bet is listed with edge left = edge − run-up', () => {
  const [b] = rankBestBets([held('a', {})], BEST_DEFAULTS, live);
  assert.equal(b.tokenId, 't1');
  assert.equal(b.edgeLeft, 0.12); // 0.14 − (0.40 − 0.38)
});

test('hedge: both sides of one market are dropped', () => {
  assert.equal(rankBestBets([held('a', {}), held('a', { token_id: 't2', outcome: 'No', current_size: 3000 })], BEST_DEFAULTS, live).length, 0);
});

test('hedge: Yes on two markets of one negative-risk event is dropped; other events stay', () => {
  const list = rankBestBets([
    held('a', { condition_id: 'c1', token_id: 't1', negative_risk: true, event_id: 9 }),
    held('a', { condition_id: 'c2', token_id: 't3', negative_risk: true, event_id: 9 }),
    held('a', { condition_id: 'c5', token_id: 't5', negative_risk: true, event_id: 7 }),
  ], BEST_DEFAULTS, live);
  assert.deepEqual(list.map((b) => b.tokenId), ['t5']);
});

test('skilled wallets on opposite sides: market dropped; same side: they add up', () => {
  assert.equal(rankBestBets([held('a', {}), held('b', { token_id: 't2', outcome: 'No' })], BEST_DEFAULTS, live).length, 0);
  const [b] = rankBestBets([held('a', {}), held('b', {})], BEST_DEFAULTS, live);
  assert.equal(b.wallets.length, 2);
  assert.equal(b.edgeLeft, 0.24);
});

test('filters: small, ended, run-away price, short-term crypto', () => {
  assert.equal(rankBestBets([held('a', { current_size: 100 })], BEST_DEFAULTS, live).length, 0);
  assert.equal(rankBestBets([held('a', {})], BEST_DEFAULTS, () => false).length, 0);
  assert.equal(rankBestBets([held('a', { current_price: 0.6, avg_price: 0.4 })], BEST_DEFAULTS, live).length, 0);
  assert.equal(rankBestBets([held('a', { slug: 'btc-updown-15m-1', event_slug: 'btc-updown-15m-1' })], BEST_DEFAULTS, live).length, 0);
});

test('opposite teams in different markets of one game: team bets dropped, totals kept', () => {
  const g = { event_slug: 'nhl-fla-phi-2026-12-15', slug: 'nhl-fla-phi-2026-12-15' };
  const list = rankBestBets([
    held('a', { ...g, condition_id: 'ml', token_id: 'phi', title: 'Panthers vs. Flyers', outcome: 'Flyers' }),
    held('b', { ...g, condition_id: 'sp', token_id: 'fla', title: 'Spread: Panthers (-1.5)', outcome: 'Panthers' }),
    held('b', { ...g, condition_id: 'tot', token_id: 'under', title: 'Panthers vs. Flyers: O/U 5.5', outcome: 'Under' }),
  ], BEST_DEFAULTS, live);
  assert.deepEqual(list.map((b) => b.tokenId), ['under']);
  // Same team in two markets is agreement, not a conflict.
  assert.equal(rankBestBets([
    held('a', { ...g, condition_id: 'ml', token_id: 'phi', title: 'Panthers vs. Flyers', outcome: 'Flyers' }),
    held('b', { ...g, condition_id: 'sp', token_id: 'phi2', title: 'Spread: Flyers (-1.5)', outcome: 'Flyers' }),
  ], BEST_DEFAULTS, live).length, 2);
});

test('teamSide', () => {
  assert.equal(teamSide('Panthers vs. Flyers', 'Flyers'), 'flyers');
  assert.equal(teamSide('Will Arsenal win on 2026-12-20?', 'Yes'), 'arsenal');
  assert.equal(teamSide('Panthers vs. Flyers: O/U 5.5', 'Over'), null);
  assert.equal(teamSide('Will Arsenal win on 2026-12-20?', 'No'), null);
});
