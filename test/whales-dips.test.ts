import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findConviction, isMarketMakerLike, noiseMarket, positionOutcome, provenWallets, selectWatchlist, sharpStats, skillStats, payoutPerShare, type PositionRow, type WhaleTrade } from '../src/bots/whales.ts';
import { freshCandidate, toWhaleTrade } from '../src/bots/whaleStream.ts';
import { evaluateDip, isDipSetup } from '../src/bots/dips.ts';
import { findDipEntry, stats } from '../src/backtest.ts';
import { alertBar, alertBlock, scoreSignal } from '../src/bots/convergence.ts';
import type { Signal } from '../src/types.ts';
import type { AppConfig } from '../src/config.ts';

const whalesCfg = {
  topPnl: 2, topGainers: 2, gainerPeriods: ['DAY', 'WEEK'], minGainerPnl: 1000, maxVolumeToPnl: 40, pinnedWallets: [{ wallet: '0xPIN', name: 'pinned one' }], blockedWallets: ['0xbad'],
  sharp: { enabled: true, maxChecked: 10, sampleSize: 100, minClosed: 30, minEdge: 0.05, minWinRate: 0.55, maxAvgEntry: 0.85, maxWallets: 5 },
} as unknown as AppConfig['whales'];

test('market-maker filter', () => {
  assert.equal(isMarketMakerLike(1_000_000, 100_000_000, 40), true);
  assert.equal(isMarketMakerLike(1_000_000, 5_000_000, 40), false);
  assert.equal(isMarketMakerLike(-5, 100, 40), true);
});

test('lost bets that stay OPEN at ~0 count as losses (no survivorship bias)', () => {
  const now = '2026-12-06T12:00:00Z';
  const rows: PositionRow[] = [
    ...Array.from({ length: 6 }, (_, i) => ({ status: 'CLOSED', avg_price: 0.5, total_pnl: 50, total_cost_usdc: 50, current_price: 1, end_date: '2026-12-01', last_event_at: 100 + i })),
    ...Array.from({ length: 4 }, (_, i) => ({ status: 'OPEN', avg_price: 0.5, total_pnl: -50, total_cost_usdc: 50, current_price: 0.0005, end_date: '2026-12-01', last_event_at: 200 + i })),
    { status: 'OPEN', avg_price: 0.5, total_pnl: 0, total_cost_usdc: 50, current_price: 0.5, end_date: '2027-01-01', last_event_at: 300 }, // unresolved: ignored
  ];
  assert.equal(positionOutcome(rows[6], now), 'lost');
  assert.equal(positionOutcome(rows[10], now), null);
  const s = sharpStats(rows, now);
  assert.equal(s.closed, 10);
  assert.equal(s.winRate, 0.6);
  assert.equal(s.edge, 0.1); // 60% wins buying at 0.50
  // Closed winners report total_cost_usdc 0 in the public API: they must still count.
  const zeroCost = sharpStats(rows.map((r) => (r.status === 'CLOSED' ? { ...r, total_cost_usdc: 0 } : r)), now);
  assert.equal(zeroCost.winRate, 0.6);
});

test('watchlist merges profit, gainers, sharp, pinned; drops blocked and market makers', () => {
  const c = (wallet: string, period: string, rank: number, pnl: number, volume: number) => ({ wallet, name: wallet, period, rank, pnl, volume });
  const cands = [
    c('0xa', 'ALL', 1, 5e6, 2e7), c('0xb', 'ALL', 2, 4e6, 1e9) /* MM */, c('0xbad', 'ALL', 3, 3e6, 1e7), c('0xc', 'ALL', 4, 2e6, 1e7),
    c('0xd', 'WEEK', 9, 20_000, 40_000) /* 50% ROI gainer */, c('0xe', 'DAY', 12, 5_000, 20_000), c('0xf', 'WEEK', 40, 900, 1000) /* too small */,
  ];
  const stats = new Map([['0xc', { closed: 80, winRate: 0.7, avgEntry: 0.5, edge: 0.2, z: 3.6, edgeLow: 0.13 }], ['0xa', { closed: 80, winRate: 0.9, avgEntry: 0.88, edge: 0.02, z: 0.6, edgeLow: -0.03 }]]);
  const list = selectWatchlist(cands, stats, whalesCfg);
  const tags = Object.fromEntries(list.map((w) => [w.wallet, w.tags.join(',')]));
  assert.equal(tags['0xa'], 'pnl');
  assert.equal(tags['0xc'], 'pnl,sharp');
  assert.equal(tags['0xd'], 'gainer');
  assert.equal(tags['0xe'], 'gainer');
  assert.equal(tags['0xpin'], 'pinned');
  assert.ok(!tags['0xb'] && !tags['0xbad'] && !tags['0xf']);
});

test('watchlist keeps wallets with proven copy CLV after they leave the leaderboards', () => {
  const w = (markets: number, pts: number, t: number | null) => ({ n: markets, markets, pts, t, pctPos: 50 });
  const store = { at: '', days: 30, delayMin: 15, wallets: { '0xgood': w(356, 0.8, 4.8), '0xfew': w(9, 10, 4.5), '0xweak': w(90, 0.2, 1.7), '0xneg': w(90, -1, -4), '0xok': w(80, 0.5, 2.9), '0xbad': w(80, 0.5, 5) } };
  const ids = provenWallets(store, { minClvT: 2.5, minClvMarkets: 30 });
  assert.deepEqual(ids, ['0xbad', '0xgood', '0xok']);
  assert.deepEqual(provenWallets(null, { minClvT: 2.5, minClvMarkets: 30 }), []);
  const cands = ids.map((wallet, i) => ({ wallet, name: wallet, period: 'proven', rank: i + 1, pnl: 0, volume: 0 }));
  const list = selectWatchlist([], new Map(), whalesCfg, new Set(['0xok']), cands); // 0xbad is blocked, 0xok inactive
  assert.deepEqual(list.filter((x) => x.tags.includes('proven')).map((x) => x.wallet), ['0xgood']);
});

test('conviction: one wallet, one big directional bet', () => {
  const now = 1_800_000_000;
  const t = (wallet: string, tokenId: string, size: number, price = 0.4): WhaleTrade => ({ tx: wallet + tokenId + size, tokenId, wallet, conditionId: 'c', outcome: tokenId, side: 'BUY', size, price, ts: now - 60, title: 'Q', slug: 's', eventSlug: 'e' });
  const o = { windowMinutes: 15, convictionMinUsd: 25_000, minPrice: 0.05, maxPrice: 0.92 };
  assert.equal(findConviction([t('a', 'YES', 40_000), t('a', 'YES', 40_000)], o, now).length, 1); // $32K
  assert.equal(findConviction([t('a', 'YES', 40_000)], o, now).length, 0); // $16K
  assert.equal(findConviction([t('a', 'YES', 100_000), t('a', 'NO', 100_000)], o, now).length, 0); // hedged
});

test('fresh-wallet pre-filter skips sports/crypto-minute markets and favourites', () => {
  const o = { enabled: true, minUsd: 10_000, maxPrice: 0.6, maxPriorTrades: 15 }, px = ['nba-', 'btc-updown'];
  const base = toWhaleTrade({ proxyWallet: '0xNEW', asset: 'T', conditionId: 'c', outcome: 'Yes', side: 'BUY', size: 50_000, price: 0.3, timestamp: 1, title: 'Will X resign?', slug: 'will-x-resign', eventSlug: 'will-x-resign', transactionHash: '0x1' });
  assert.equal(base.wallet, '0xnew');
  assert.equal(freshCandidate(base, o, px), true);
  assert.equal(freshCandidate({ ...base, eventSlug: 'nba-lal-bos-2026-12-06' }, o, px), false);
  assert.equal(freshCandidate({ ...base, price: 0.8 }, o, px), false);
  assert.equal(freshCandidate({ ...base, size: 1000 }, o, px), false);
});

const bars = (closes: number[], start = '2026-01-01') => closes.map((close, i) => ({ date: new Date(Date.parse(start) + i * 86_400_000).toISOString().slice(0, 10), close, low: close }));

test('dip: below entry and turning up fires; still falling does not', () => {
  const turning = evaluateDip(bars([100, 95, 90, 86, 85, 84, 87]), '2026-01-01', null)!;
  assert.equal(turning.drawdownPct, 13);
  assert.ok(isDipSetup(turning, { minDipPct: 10, maxDipPct: 40, reboundPct: 2 }));
  const falling = evaluateDip(bars([100, 95, 90, 86, 85, 84, 83]), '2026-01-01', null)!;
  assert.ok(!isDipSetup(falling, { minDipPct: 10, maxDipPct: 40, reboundPct: 2 }));
  const collapsed = evaluateDip(bars([100, 60, 50, 45, 44, 43, 46]), '2026-01-01', null)!;
  assert.ok(!isDipSetup(collapsed, { minDipPct: 10, maxDipPct: 40, reboundPct: 2 })); // -54%: something broke
});

test('backtest helpers: dip entry index and stats', () => {
  const b = bars([100, 100, 100, 100, 100, 95, 89, 88, 90, 92]);
  assert.equal(findDipEntry(b, 0, 100, { dip: 0.1, maxDip: 0.4, rebound: 0.02, maxDays: 90 }), 8);
  const s = stats([{ ret: 0.1, excess: 0.05 }, { ret: -0.05, excess: -0.1 }, { ret: 0.2, excess: 0.1 }]);
  assert.equal(s.n, 3); assert.equal(s.mean, 8.3); assert.equal(s.hitRate, 66.7);
});

test('scores: conviction by a proven-edge top wallet and a fresh long-shot bet clear 80', () => {
  const ctx = { related: [] as Signal[], prioritySectors: ['defense'], clusterDays: 7 };
  const w = (data: Record<string, unknown>, usd: number, price: number): Signal => ({ id: 'w', source: 'whale', detectedAt: '', eventDate: '', filedDate: '', actor: '', role: '', ticker: null, marketId: 'm', subject: '', side: 'buy', usdMin: usd, usdMax: usd, price, sector: null, link: '', data });
  assert.equal(scoreSignal(w({ kind: 'conviction', bestRank: 3, bestEdge: 0.15 }, 120_000, 0.4), ctx).score, 85);
  assert.equal(scoreSignal(w({ kind: 'conviction', bestRank: 40, bestEdge: 0 }, 30_000, 0.4), ctx).score, 60);
  assert.equal(scoreSignal(w({ kind: 'fresh', priorTrades: 1 }, 60_000, 0.18), ctx).score, 85);
  const dip: Signal = { ...w({ drawdownPct: 15, originalScore: 82, reboundPct: 3, buyersOnTicker: 2 }, 0, 50), source: 'dip', ticker: 'ACME', sector: 'defense' };
  assert.equal(scoreSignal(dip, ctx).score, 40 + 15 + 15 + 10 + 5);
});

test('whale alerts: sports/crypto markets are noise, politics is not', () => {
  const px = ['nfl-', 'btc-updown'];
  const m = (slug: string, title: string) => noiseMarket({ slug, eventSlug: slug, title }, px);
  assert.equal(m('nfl-det-atl-2026-12-06', 'Lions vs. Falcons'), 'sports market');
  assert.equal(m('nor-sar-bra-2026-12-06', 'Sarpsborg vs. Brann'), 'sports market'); // league not in the list: slug shape
  assert.equal(m('some-event', 'Spread: Lions (-6.5)'), 'sports market');
  assert.equal(m('some-event', 'Bengals vs. Browns: O/U 40.5'), 'sports market');
  assert.equal(m('btc-updown-5m-1765000000', 'Bitcoin Up or Down'), 'short-term crypto/weather market');
  assert.equal(m('highest-temperature-in-chongqing-on-dec-6', 'Highest temperature'), 'short-term crypto/weather market');
  assert.equal(m('will-ilhan-omar-resign-by-december-31', 'Will Ilhan Omar resign?'), null);
  assert.equal(m('fed-decision-in-december-2026-12-10', 'Fed decision in December?'), null);
});

test('whale alert gate: separate bar, 4+ wallets for consensus, muted never alerts', () => {
  const cfg = { minScore: 80, whales: { minScore: 90, alertMinWallets: 4 } } as unknown as AppConfig;
  const w = (data: Record<string, unknown>) => ({ id: 'w', source: 'whale', data } as unknown as Signal);
  assert.equal(alertBar({ source: 'whale' }, cfg), 90);
  assert.equal(alertBar({ source: 'form4' }, cfg), 80);
  assert.match(alertBlock(w({ kind: 'consensus', wallets: [1, 2, 3] }), cfg)!, /need 4\+/);
  assert.equal(alertBlock(w({ kind: 'consensus', wallets: [1, 2, 3, 4] }), cfg), null);
  assert.equal(alertBlock(w({ kind: 'conviction', wallets: [1] }), cfg), null);
  assert.equal(alertBlock(w({ kind: 'consensus', wallets: [1, 2, 3, 4], muted: 'sports market' }), cfg), 'sports market');
  assert.equal(alertBlock({ ...w({}), source: 'form4' } as Signal, cfg), null);
});

test('market topics from Polymarket tags: sports never counts, crypto > stocks > macro', async () => {
  const { categorize } = await import('../src/data/marketTags.ts');
  assert.equal(categorize(['bitcoin', 'hit-price', 'crypto-prices', 'crypto']), 'crypto');
  assert.equal(categorize(['tech', 'finance', 'business', 'anthropic', 'corporate-financials']), 'stocks');
  assert.equal(categorize(['fed', 'fomc', 'economy', 'fed-rates']), 'macro');
  assert.equal(categorize(['crypto', 'trump', 'politics', 'crypto-legal']), 'crypto');
  assert.equal(categorize(['sports', 'games', 'soccer']), 'other');
  assert.equal(categorize(['politics', 'world', 'geopolitics']), 'other');
});

test('wallet activity: separate transactions in the window, fills of one order count once', async () => {
  const { countRecentTrades } = await import('../src/bots/whales.ts');
  const now = 1_800_000_000, since = now - 30 * 86_400;
  assert.equal(countRecentTrades([{ transaction_hash: 'a', timestamp: now }, { transaction_hash: 'a', timestamp: now }], since), 1);
  assert.equal(countRecentTrades([{ transaction_hash: 'a', timestamp: now }, { transaction_hash: 'b', timestamp: now - 86_400 }], since), 2);
  assert.equal(countRecentTrades([{ transaction_hash: 'a', timestamp: now }, { transaction_hash: 'b', timestamp: since - 1 }], since), 1);
  assert.equal(countRecentTrades([], since), 0);
});

test('skill: win rate adjusted for entry prices; z separates skill from luck', () => {
  const bets = (n: number, price: number, wins: number) => Array.from({ length: n }, (_, i) => ({ price, won: i < wins }));
  // Buying favourites at 95¢ and winning 95%: high win rate, zero skill.
  const fav = skillStats(bets(100, 0.95, 95));
  assert.equal(fav.winRate, 0.95); assert.equal(fav.edge, 0); assert.equal(fav.z, 0);
  // Coin flips at 50¢, winning 62 of 100: +12 points, z = 12 / 5 = 2.4 → skill.
  const mid = skillStats(bets(100, 0.5, 62));
  assert.equal(mid.edge, 0.12); assert.equal(mid.z, 2.4); assert.ok(mid.edgeLow! > 0);
  // Longshots at 5¢, 9 wins of 100: +4 points but z ≈ 1.8 → not proven, edge floor near zero.
  const long = skillStats(bets(100, 0.05, 9));
  assert.ok(long.z! < 2); assert.ok(long.edgeLow! < 0.02);
  assert.deepEqual(mid.bands!.map((b) => b.n), [0, 100, 0]);
  assert.equal(skillStats([]).closed, 0);
  // Longshots at 6¢ "won" by selling at 12¢: by labels 43% wins vs 6% expected; by payout only +6 points.
  const flips = skillStats(Array.from({ length: 100 }, (_, i) => ({ price: 0.06, won: i < 43, payout: i < 43 ? 0.12 : 0.06 })));
  assert.equal(flips.winRate, 0.43); assert.ok(flips.edge < 0.03, `edge ${flips.edge}`);
  assert.equal(payoutPerShare({ status: 'CLOSED', avg_price: 0.3, total_pnl: 70, total_cost_usdc: 0, current_price: 1, total_size: 100 }, true), 1);
  assert.equal(payoutPerShare({ status: 'CLOSED', avg_price: 0.06, total_pnl: 6, total_cost_usdc: 0, current_price: 0.1, total_size: 100 }, true), 0.12);
});
