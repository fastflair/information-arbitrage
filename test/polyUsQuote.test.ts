import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { usQuoteFor, type UsMarket } from '../src/data/polyUs.ts';

const M = JSON.parse(readFileSync(new URL('./fixtures/polyus-tb-stl.json', import.meta.url), 'utf8')) as UsMarket[];

test('polymarket.us ask: moneyline both sides', () => {
  assert.deepEqual(usQuoteFor(M, 'Lightning vs. Blues', 'Lightning'), { status: 'ok', ask: 0.54, market: 'aec-nhl-tb-stl-2026-12-13', side: 'Lightning' });
  const b = usQuoteFor(M, 'Lightning vs. Blues', 'Blues');
  assert.equal(b.status, 'ok'); assert.equal(b.status === 'ok' && b.ask, 0.47);
});

test('polymarket.us ask: full-game totals, not period totals', () => {
  const o = usQuoteFor(M, 'Lightning vs. Blues: O/U 6.5', 'Over'), u = usQuoteFor(M, 'Lightning vs. Blues: O/U 6.5', 'Under');
  assert.equal(o.status === 'ok' && o.ask, 0.46);
  assert.equal(u.status === 'ok' && u.ask, 0.55);
  assert.equal(usQuoteFor(M, 'Lightning vs. Blues: O/U 12.5', 'Over').status, 'missing');
});

test('polymarket.us ask: spreads for the named team and the other side', () => {
  const fav = usQuoteFor(M, 'Spread: Lightning (-1.5)', 'Lightning'), dog = usQuoteFor(M, 'Spread: Lightning (-1.5)', 'Blues');
  assert.equal(fav.status === 'ok' && fav.ask, 0.33);
  assert.equal(fav.status === 'ok' && fav.market, 'asc-nhl-tb-stl-2026-12-13-neg-1pt5');
  assert.equal(dog.status === 'ok' && dog.ask, 0.68);
  // Named team listed second on polymarket.us: Blues -1.5 is the short side of "TBL +1.5".
  const blues = usQuoteFor(M, 'Spread: Blues (-1.5)', 'Blues');
  assert.equal(blues.status === 'ok' && blues.market, 'asc-nhl-tb-stl-2026-12-13-pos-1pt5');
  assert.equal(blues.status === 'ok' && blues.ask, 0.26);
});

test('polymarket.us ask: halves, draws and combos are not compared', () => {
  assert.equal(usQuoteFor(M, 'Lightning vs. Blues: 1H O/U 3.5', 'Over').status, 'unchecked');
  assert.equal(usQuoteFor(M, 'Will Lightning vs. Blues end in a draw?', 'Yes').status, 'unchecked');
});
