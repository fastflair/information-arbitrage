import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { betDirection, betSignal, createMilitaryWatch, findCluster, intelSignal, isStandout, militaryBets, militaryMarket, MILITARY_DEFAULTS as O, type MilitaryBet } from '../src/bots/military.ts';
import { alertBar, alertBlock, scoreSignal } from '../src/bots/convergence.ts';
import { formatBrief } from '../src/bots/brief.ts';
import { openDb } from '../src/db.ts';
import type { Ctx } from '../src/context.ts';
import type { Signal } from '../src/types.ts';
import type { WhaleTrade } from '../src/bots/whales.ts';

const at = (t: string) => militaryMarket(t);
test('military markets: theater is the target, and Yes points the right way', () => {
  assert.deepEqual(at('US strike on Cuba by December 31?'), { theater: 'Cuba', yes: 'escalation' });
  assert.deepEqual(at('Will US or Israel strike Iran by February 28, 2026?'), { theater: 'Iran', yes: 'escalation' });
  assert.deepEqual(at('Israel military action against Lebanon on December 30, 2026?'), { theater: 'Lebanon', yes: 'escalation' });
  assert.deepEqual(at('Will Russia capture Orikhiv by January 31?'), { theater: 'Ukraine', yes: 'escalation' });
  assert.deepEqual(at('Maduro out by January 31, 2026?'), { theater: 'Venezuela', yes: 'escalation' });
  assert.deepEqual(at('US x Cuba effective ceasefire continues through January 5, 2027?'), { theater: 'Cuba', yes: 'calm' });
  assert.deepEqual(at('Russia x Ukraine ceasefire by end of 2026?'), { theater: 'Ukraine', yes: 'calm' });
  assert.deepEqual(at('Israel x Iran ceasefire ends before Netanyahu out?'), { theater: 'Iran', yes: 'escalation' });
  assert.deepEqual(at('US announces end of Iranian blockade by January 31?'), { theater: 'Iran', yes: 'calm' });
  assert.deepEqual(at('Will the US not strike Iran by March 31?'), { theater: 'Iran', yes: 'calm' });
  assert.equal(betDirection(at('US x Cuba effective ceasefire continues through January 5, 2027?')!, 'No'), 'escalation');
  assert.equal(betDirection(at('US strike on Cuba by December 31?')!, 'No'), 'calm');
  assert.equal(betDirection(at('US strike on Cuba by December 31?')!, 'Iran'), null);
});
test('not military: games, labour strikes, votes, odds markets, ordinary politics', () => {
  for (const t of ['Counter-Strike: Heroic vs B8 (BO3) - DraculaN Playoffs', 'Will the UAW strike end by October 31?', 'Congress passes Cuba War Powers Resolution by January 31?', 'Odds of US strikes Iran in February over 50% by Feb 13?',
    'UN General Assembly condemns US strikes on Cuba by January 31, 2027?', 'Will Xiaomi be added to the Chinese Military Companies list by June 30?', 'Netanyahu out by June 30?', 'Will Kim Jong Un be the next leader out in 2026?', 'US imposes new sanctions on Cuba by January 31?', 'Will Gold hit $3,800 in December?'])
    assert.equal(at(t), null, t);
});

const T0 = Math.floor(Date.now() / 1000), OLD = T0 - 60 * 86_400;
const bet = (i: number, x: Partial<MilitaryBet> = {}): MilitaryBet => ({ wallet: `0x${i}`, tokenId: 'yes', conditionId: '0xc', title: 'US strike on Cuba by December 31?', outcome: 'Yes', slug: 'us-strike-on-cuba-by-december-31', eventSlug: 'us-strike-on-cuba-by', theater: 'Cuba', direction: 'escalation', usd: 450, shares: 3750, firstTs: T0 - i * 3600, lastTs: T0 - i * 3600, ageHours: 0.3, ...x });

test('standout bet: the $1,127 Cuba bet passes; a small, old-account or expensive one does not', () => {
  const b = bet(1, { usd: 1127, shares: 9951, ageHours: 0.57 });
  assert.equal(isStandout(b, 0.5, O), true);
  assert.equal(isStandout({ ...b, usd: 400, shares: 3500 }, 0.5, O), false);
  assert.equal(isStandout({ ...b, ageHours: O.betMaxAgeHours + 1 }, 0.5, O), false);
  assert.equal(isStandout({ ...b, shares: 2000 }, 0.5, O), false); // 56¢
  assert.equal(isStandout(b, 20, O), false);   // busy theater: $5,000 needed
  assert.equal(isStandout(b, null, O), false); // no history yet: treated as busy
});
test('cluster: counts distinct new accounts on one side of one theater inside the window', () => {
  const bets = Array.from({ length: O.intelMinWallets }, (_, i) => bet(i + 1, { usd: O.intelMinUsd / O.intelMinWallets, shares: 5000 }));
  assert.equal(findCluster(bets, 'Cuba', 'escalation', T0, OLD, O)?.wallets, O.intelMinWallets);
  assert.equal(findCluster(bets.slice(1), 'Cuba', 'escalation', T0, OLD, O), null);
  assert.equal(findCluster([...bets.slice(1), bet(2, { tokenId: 'other', usd: 9000 })], 'Cuba', 'escalation', T0, OLD, O), null);  // same wallet twice
  assert.equal(findCluster([...bets.slice(1), bet(99, { direction: 'calm' })], 'Cuba', 'escalation', T0, OLD, O), null);
  assert.equal(findCluster([...bets.slice(1), bet(98, { firstTs: T0 - (O.intelWindowHours + 1) * 3600 })], 'Cuba', 'escalation', T0, OLD, O), null);
});
test('cluster: a surge over the normal level, not a count; no verdict without history', () => {
  const now = Array.from({ length: 7 }, (_, i) => bet(i + 1)), before = (perDay: number) => Array.from({ length: 14 * perDay }, (_, i) => bet(1000 + i, { firstTs: T0 - 86_400 - Math.floor(((i + 0.5) * 86_400) / perDay) }));
  assert.equal(findCluster(now, 'Cuba', 'escalation', T0, OLD, O)?.normal, 0.5);
  assert.equal(findCluster([...now, ...before(2)], 'Cuba', 'escalation', T0, OLD, O)?.normal, 2);
  assert.equal(findCluster([...now, ...before(5)], 'Cuba', 'escalation', T0, OLD, O), null);
  assert.equal(findCluster(now, 'Cuba', 'escalation', T0, T0 - 2 * 86_400, O), null);
});
test('one-sided only: hedging accounts are left out, and a split or minority side gives no warning', () => {
  const up = (n: number) => Array.from({ length: n }, (_, i) => bet(i + 1, { firstTs: T0 - 60 * (i + 1) })), down = (n: number, usd = 450) => Array.from({ length: n }, (_, i) => bet(500 + i, { direction: 'calm', tokenId: 'no', usd, firstTs: T0 - 60 * (i + 1) }));
  const at = (bets: MilitaryBet[], dir: string) => findCluster(bets, 'Cuba', dir, T0, OLD, O);
  const lopsided = [...up(47), ...down(5)];
  assert.equal(at(lopsided, 'escalation')?.wallets, 47); assert.equal(at(lopsided, 'calm'), null);
  const split = [...up(10), ...down(12)];
  assert.equal(at(split, 'escalation'), null); assert.equal(at(split, 'calm'), null);
  assert.equal(at([...up(10), ...down(1, 5000)], 'escalation'), null); // few accounts, but most of the money
  assert.equal(at(up(O.intelMinWallets).map((b, i) => ({ ...b, hedged: i === 0 })), 'escalation'), null);
  assert.equal(isStandout(bet(1, { usd: 1127, shares: 9951, hedged: true }), 0.5, O), false);
});
test('military signals alert whatever the whale bar, unless found late; messages say what happened', async () => {
  const cfg = { minScore: 80, whales: { minScore: 90, alertMinWallets: 4 } } as unknown as Ctx['cfg'], none = { related: [], prioritySectors: [], clusterDays: 7 };
  const prices = { now: async () => null, on: async () => null, mid: async () => 0.13 };
  const b = betSignal(bet(1, { usd: 1127, shares: 9951, ageHours: 0.57 }), false);
  assert.equal(alertBar(b, cfg), 0); assert.equal(alertBlock(b, cfg), null);
  assert.match(String(alertBlock(betSignal(bet(1), true), cfg)), /late/);
  const m1 = await formatBrief({ ...b, ...scoreSignal(b, none) }, prices);
  assert.match(m1, /MILITARY BET/); assert.match(m1, /created 34 min before the bet/); assert.match(m1, /US strike on Cuba by December 31\? — Yes/);
  const c = findCluster(Array.from({ length: 12 }, (_, i) => bet(i + 1)), 'Cuba', 'escalation', T0, OLD, O)!, s = intelSignal(c, O);
  const m2 = await formatBrief({ ...s, ...scoreSignal(s, none) }, prices);
  assert.match(m2, /MILITARY INTEL/); assert.match(m2, /Cuba: 12 new accounts betting on escalation/); assert.match(m2, /normally 0.5 new accounts a day/);
  const whale = { ...b, data: { kind: 'conviction' } } as Signal;
  assert.equal(alertBar(whale, cfg), 90);
});

test('live: fills add up, old accounts are ignored, the cluster warns once, and repeats do not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mil-')), db = openDb(dir), realFetch = globalThis.fetch, asked: string[] = [];
  globalThis.fetch = (async (u: string | URL | Request) => {
    const q = new URL(String(u)).searchParams;
    if (q.get('user')) return new Response(JSON.stringify({ data: q.get('user') === '0xearlier' ? [{ side: 'BUY', outcome: 'No', price: 0.88, size: 50, timestamp: T0 - 1700, title: 'US strike on Cuba by January 31?', slug: 's2' }] : [] }), { status: 200 });
    const w = q.get('address')!; asked.push(w);
    return new Response(JSON.stringify({ createdAt: new Date((w.startsWith('0xold') ? T0 - 400 * 86_400 : T0 - 1800) * 1000).toISOString() }), { status: 200 });
  }) as typeof fetch;
  try {
    const got: Signal[] = [], ctx = { db, log: () => {}, cfg: { whales: { excludeSlugPrefixes: [] } } } as unknown as Ctx;
    db.kvSet('military:since', OLD);
    const w = createMilitaryWatch(ctx, async (s) => { for (const x of s) if (db.addSignal(x)) got.push(x); });
    const tr = (wallet: string, usd: number, tx: string, x: Partial<WhaleTrade> = {}): WhaleTrade => ({ tx, tokenId: 'yes', wallet, conditionId: '0xc', outcome: 'Yes', side: 'BUY', size: usd / 0.12, price: 0.12, ts: T0 - 60, title: 'US strike on Cuba by December 31?', slug: 's', eventSlug: 'e', ...x });
    w.onTrade(tr('0xbig', 600, 'a')); w.onTrade(tr('0xbig', 600, 'b')); w.onTrade(tr('0xbig', 600, 'b')); // the last is a duplicate
    w.onTrade(tr('0xold1', 5000, 'c')); w.onTrade(tr('0xsmall', 20, 'd')); w.onTrade(tr('0xsell', 5000, 'e', { side: 'SELL' }));
    w.onTrade(tr('0xgame', 5000, 'f', { title: 'Counter-Strike: A vs B' }));
    for (let i = 0; i < O.intelMinWallets; i++) w.onTrade(tr(`0xnew${i}`, 500, `n${i}`));
    // Hedges: the other leg at 88¢ on the stream, or only in the account's earlier trades. Neither may alert.
    w.onTrade(tr('0xhedge', 2000, 'h1')); w.onTrade(tr('0xhedge', 900, 'h2', { tokenId: 'no', outcome: 'No', price: 0.88 }));
    w.onTrade(tr('0xearlier', 2000, 'h3'));
    await new Promise((r) => setTimeout(r, 4500));
    const all = militaryBets(ctx, 0), bets = all.filter((b) => !b.hedged);
    assert.deepEqual(all.filter((b) => b.hedged).map((b) => b.wallet).sort(), ['0xearlier', '0xhedge']);
    w.onTrade(tr('0xnew0', 50, 'late', { tokenId: 'no', outcome: 'No', price: 0.9 })); // hedged after its bet was recorded
    assert.equal(militaryBets(ctx, 0).filter((b) => b.hedged).length, 3);
    assert.equal(bets.length, O.intelMinWallets + 1);
    assert.equal(Math.round(bets.find((b) => b.wallet === '0xbig')!.usd), 1200);
    assert.deepEqual(got.map((s) => s.data.kind).sort(), ['military-bet', 'military-intel']);
    assert.ok(!asked.includes('0xsmall') && !asked.includes('0xsell') && !asked.includes('0xgame'));
    w.stop();
  } finally { globalThis.fetch = realFetch; db.close(); rmSync(dir, { recursive: true, force: true }); }
});
