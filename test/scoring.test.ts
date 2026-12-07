import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreSignal } from '../src/bots/convergence.ts';
import { findConsensus, type WhaleTrade } from '../src/bots/whales.ts';
import { formatBrief, formatGroup, groupByTicker } from '../src/bots/brief.ts';
import type { Signal } from '../src/types.ts';

const base = (o: Partial<Signal>): Signal => ({
  id: 'x', source: 'form4', detectedAt: '2026-12-04T21:00:00Z', eventDate: '2026-12-03', filedDate: '2026-12-04', actor: 'Doe Jane', role: 'CEO',
  ticker: 'ACME', marketId: null, subject: 'Acme', side: 'buy', usdMin: 1_000_000, usdMax: 1_000_000, price: 25, sector: 'defense', link: 'https://sec', data: { roles: ['ceo'] }, ...o,
});
const ctx = { related: [] as Signal[], prioritySectors: ['defense', 'tech', 'energy'], clusterDays: 7 };

test('a lone $1M CEO buy is not enough (67 < 80)', () => {
  const r = scoreSignal(base({}), ctx);
  assert.equal(r.score, 67);
});

test('a second insider buying the same week pushes it over 80', () => {
  const r = scoreSignal(base({}), { ...ctx, related: [base({ id: 'y', actor: 'Roe Rick', data: { roles: ['director'] } })] });
  assert.ok(r.score >= 80, r.reasons.join(', '));
  assert.ok(r.reasons.some((x) => x.includes('cluster')));
});

test('the same insider filing twice is not a cluster', () => {
  const r = scoreSignal(base({}), { ...ctx, related: [base({ id: 'y' })] });
  assert.equal(r.score, 67);
});

test('Congress: committee-sector match + insider overlap', () => {
  const s = base({ source: 'house', usdMin: 50_001, usdMax: 100_000, price: null, data: { amount: '$50,001 - $100,000', committeeSectors: ['defense'], lagDays: 6 } });
  const lone = scoreSignal(s, ctx);
  assert.equal(lone.score, 38 + 20 + 5 + 5);
  const withInsider = scoreSignal(s, { ...ctx, related: [base({ id: 'f4' })] });
  assert.ok(withInsider.score >= 80);
});

test('whales: 3 wallets is the floor; price > 0.85 is penalised', () => {
  const w = (n: number, price = 0.4, usd = 60_000) => base({ source: 'whale', ticker: null, price, usdMin: usd, data: { wallets: Array(n).fill({}), bestRank: 20 } });
  assert.equal(scoreSignal(w(3), ctx).score, 76);
  assert.equal(scoreSignal(w(4), ctx).score, 83);
  assert.equal(scoreSignal(w(4, 0.9), ctx).score, 73);
});

test('findConsensus: distinct wallets, BUYs, inside the window, price band', () => {
  const now = 1_800_000_000;
  const t = (wallet: string, tokenId: string, ago: number, o: Partial<WhaleTrade> = {}): WhaleTrade => ({ tx: `${wallet}${tokenId}${ago}`, tokenId, wallet, conditionId: 'c', outcome: 'Yes', side: 'BUY', size: 2000, price: 0.5, ts: now - ago, title: 'Q', slug: 's', eventSlug: 'e', ...o });
  const trades = [t('a', 'T1', 60), t('a', 'T1', 120), t('b', 'T1', 300), t('c', 'T1', 800), t('d', 'T1', 2000), t('e', 'T2', 10), t('f', 'T2', 10), t('g', 'T2', 10, { side: 'SELL' }), t('h', 'T3', 5, { price: 0.97 }), t('i', 'T3', 5, { price: 0.97 }), t('j', 'T3', 5, { price: 0.97 })];
  const g = findConsensus(trades, { windowMinutes: 15, minWallets: 3, minUsdPerWallet: 500, minPrice: 0.05, maxPrice: 0.92 }, now);
  assert.equal(g.length, 1);
  assert.equal(g[0].tokenId, 'T1');
  assert.equal(g[0].wallets.length, 3); // d is outside 15 min
  assert.equal(g[0].wallets[0].wallet, 'a'); // largest first (two trades)
});

test('findConsensus: wallets buying both sides of a market are hedgers, not consensus', () => {
  const now = 1_800_000_000;
  const t = (wallet: string, tokenId: string): WhaleTrade => ({ tx: wallet + tokenId, tokenId, wallet, conditionId: 'c', outcome: tokenId, side: 'BUY', size: 2000, price: 0.5, ts: now - 60, title: 'Q', slug: 's', eventSlug: 'e' });
  const o = { windowMinutes: 15, minWallets: 3, minUsdPerWallet: 500, minPrice: 0.05, maxPrice: 0.92 };
  assert.equal(findConsensus([t('a', 'YES'), t('b', 'YES'), t('c', 'YES')], o, now).length, 1);
  assert.equal(findConsensus([t('a', 'YES'), t('b', 'YES'), t('c', 'YES'), t('c', 'NO')], o, now).length, 0);
});

test('brief is exactly 5 lines with the filing link last', async () => {
  const s = { ...base({}), score: 86, reasons: ['+50 $1.00M open-market buy', '+12 C-suite buyer', '+15 cluster: 1 other insider bought within 7d'] };
  const text = await formatBrief(s, { now: async () => 27.5, on: async () => null, mid: async () => null });
  const lines = text.split('\n');
  assert.equal(lines.length, 5);
  assert.match(lines[0], /FORM 4 86\/100/);
  assert.match(lines[2], /Entry \$25\.00 → now \$27\.50 \(\+10\.0%\)/);
  assert.match(lines[3], /cluster/);
  assert.equal(lines[4], 'Filing: https://sec');
});

test('same-ticker alerts combine into one message; shared lines appear once', async () => {
  const dip = (id: string, actor: string, usd: number, orig: number) => ({
    ...base({ id, source: 'dip', actor, role: 'Director', ticker: 'ABTC', usdMin: usd, usdMax: usd, price: 4.88, link: `https://sec/${id}`,
      data: { entry: 5.98, drawdownPct: 18.2, originalTradeDate: '2026-12-02', originalScore: orig, reboundPct: 3.4 } }),
    score: 86, reasons: ['+18 18.2% below the buyer\'s entry', `+8 original buy scored ${orig}`],
  });
  const hits = [dip('a', 'Mateen Justin', 4_040_000, 78), dip('b', 'Busch Richard', 269_000, 74), { ...base({ id: 'c', ticker: 'OTHER' }), score: 90, reasons: [] }];
  const groups = groupByTicker(hits);
  assert.equal(groups.length, 2);
  const [msg, ...rest] = await formatGroup(groups[0], { now: async () => 4.88, on: async () => null, mid: async () => null });
  assert.equal(rest.length, 0);
  const lines = msg.split('\n');
  assert.equal(lines[0], '🔔 $ABTC · 2 DIP SETUP alerts · top 86/100');
  assert.equal(lines[1], 'Their entry $5.98 → now $4.88 · +3.4% off 5-day low'); // shared, printed once
  assert.equal(msg.match(/Their entry/g)?.length, 1);
  assert.match(msg, /1\) 86\/100 · 18\.2% below Mateen Justin's entry/);
  assert.match(msg, /2\) 86\/100 · 18\.2% below Busch Richard's entry/);
  assert.match(msg, /Their size: \$4\.04M · original score 78/);
  assert.match(msg, /Filing: https:\/\/sec\/a[\s\S]*Filing: https:\/\/sec\/b/);
});
