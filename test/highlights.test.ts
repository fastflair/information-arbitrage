import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assess, classify, dossier, priceShape, rankScore } from '../src/bots/highlights.ts';
import { parseFormIndex } from '../src/backfill.ts';
import type { Bar } from '../src/data/prices.ts';

/** Daily bars from a list of closes, ending on 2026-12-04 (one bar per calendar day keeps the date math simple). */
const bars = (closes: number[]): Bar[] => closes.map((c, i) => ({ date: new Date(Date.parse('2026-12-04T00:00:00Z') - (closes.length - 1 - i) * 86_400_000).toISOString().slice(0, 10), close: c, low: c, high: c }));
const TODAY = '2026-12-04';
const ramp = (a: number, b: number, n: number) => Array.from({ length: n }, (_, i) => a + ((b - a) * i) / (n - 1));

test('flat: under 15% from low to high', () => {
  const p = priceShape(bars(ramp(100, 108, 120)), 90, TODAY)!;
  assert.equal(classify(p).setup, 'flat');
});

test('highlight: dipped, bounced, back above the 20- and 50-day, room to the high', () => {
  const p = priceShape(bars([...ramp(100, 100, 40), ...ramp(100, 125, 30), ...ramp(125, 95, 30), ...ramp(95, 108, 20)]), 90, TODAY)!;
  const c = classify(p);
  assert.equal(c.setup, 'highlight', c.why);
  assert.ok(p.bouncePct >= 3 && p.vsMa20Pct > 0 && p.pos < 0.8);
});

test('turning: bounced but still well under the 50-day', () => {
  const p = priceShape(bars([...ramp(150, 150, 60), ...ramp(150, 100, 40), ...ramp(100, 110, 15)]), 90, TODAY)!;
  const c = classify(p);
  assert.equal(c.setup, 'turning', c.why);
  assert.equal(c.entryHint, p.ma50);
});

test('watch: at the top of the range', () => {
  const p = priceShape(bars([...ramp(100, 80, 60), ...ramp(80, 120, 60)]), 90, TODAY)!;
  const c = classify(p);
  assert.equal(c.setup, 'watch', c.why);
  assert.equal(c.entryHint, p.ma20);
});

test('falling: under the 20-day, no turn', () => {
  const p = priceShape(bars(ramp(150, 100, 120)), 90, TODAY)!;
  assert.equal(classify(p).setup, 'falling');
});

test('too little history: no shape', () => {
  assert.equal(priceShape(bars(ramp(1, 2, 10)), 90, TODAY), null);
});

test('momentum: above a recent buyer entry and a rising 20-day beats "near the top"', () => {
  const p = priceShape(bars([...ramp(10, 9, 70), ...ramp(9, 12.3, 50)]), 90, TODAY)!;
  assert.equal(classify(p).setup, 'watch'); // without a buyer: just near the top
  const c = classify(p, undefined, { entry: 9.94, daysAgo: 7 });
  assert.equal(c.setup, 'momentum', c.why);
  assert.equal(classify(p, undefined, { entry: 9.94, daysAgo: 90 }).setup, 'watch'); // buy too old
  assert.equal(classify(p, undefined, { entry: 12.2, daysAgo: 7 }).setup, 'watch'); // barely above the entry
  assert.equal(assess('momentum', 40), 'buy');
  assert.equal(assess('momentum', 10), 'watch');
  assert.equal(assess('falling', 90), 'pass');
  assert.ok(rankScore('momentum', p, 40) > rankScore('turning', p, 40));
});

test('dossier: insider dollars and dates, distance from the buyer average, levels that change the call', () => {
  const shape = priceShape(bars([...ramp(10, 9, 70), ...ramp(9, 12.34, 50)]), 90, TODAY)!;
  const buys = [
    { id: 'a', link: 'https://www.sec.gov/x', actor: 'Wes Cummins', role: 'Director', source: 'form4', date: '2026-11-30', filed: '2026-12-01', entry: 10.2, score: 70, vsEntryPct: 21, usdMin: 494200, usdMax: 494200 },
    { id: 'b', link: null, actor: 'Wes Cummins', role: 'Director', source: 'form4', date: '2026-11-27', filed: '2026-12-01', entry: 9.68, score: 70, vsEntryPct: 27, usdMin: 500000, usdMax: 500000 },
  ];
  const d = dossier({ ticker: 'CHRN', company: 'ChronoScale', setup: 'momentum', why: 'x', entryHint: null, buys, sells: 0, whale: { buyUsd: 0, sellUsd: 0, wallets: 0, markets: [] }, shape }, 'buy');
  assert.match(d.whyHere, /\$994,200 in CHRN purchases by director Wes Cummins on Nov 27, 2026 and Nov 30, 2026/);
  assert.match(d.whyCall, /about 2\d\.\d% above the buyer's average of \$9\.9\d/);
  assert.match(d.change, /A close below the 20-day/);
  assert.equal(d.links[0].label, 'Insider filing');
});

test('EDGAR daily form index: Form 4 rows only, one per accession', () => {
  const idx = [
    'Form Type   Company Name   CIK   Date Filed  File Name',
    '-----',
    '1-K              Circle of Wealth Fund III LLC                                 1762825     20261201    edgar/data/1762825/0001213900-26-125516.txt',
    '4                10x Genomics, Inc.                                            1770787     20261201    edgar/data/1770787/0001610717-26-000473.txt',
    '4                Some Owner                                                    1999999     20261201    edgar/data/1999999/0001610717-26-000473.txt',
    '4/A              AAR CORP                                                      1750        20261201    edgar/data/1750/0000001750-26-000110.txt',
  ].join('\n');
  const r = parseFormIndex(idx);
  assert.equal(r.length, 1);
  assert.deepEqual(r[0], { accession: '0001610717-26-000473', cik: '1999999', date: '2026-12-01', path: 'edgar/data/1999999/0001610717-26-000473.txt' });
});

test('reversal: an insider bought near the low and the stock is well above that entry (the CHRN shape)', () => {
  // 22 -> 7.7 slide, insider buys at 9.94 near the low, sharp bounce to 12.4: still under a falling 50-day.
  const p = priceShape(bars([...ramp(20, 22.5, 40), ...ramp(22.5, 7.7, 65), ...ramp(7.7, 9.9, 5), ...ramp(9.9, 12.4, 10)]), 90, TODAY)!;
  assert.equal(classify(p).setup, 'watch'); // stretched above the 20-day; without the buyer it is not a buy
  const c = classify(p, undefined, { entry: 9.94, daysAgo: 9 });
  assert.equal(c.setup, 'reversal', c.why);
  assert.equal(assess('reversal', 60), 'buy');
  assert.equal(classify(p, undefined, { entry: 20, daysAgo: 9 }).setup, 'watch'); // bought far above the low: no
});
