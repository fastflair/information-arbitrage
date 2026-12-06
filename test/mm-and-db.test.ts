import { test } from 'node:test';
import assert from 'node:assert/strict';
import { optimalSpread, quote, reservationPrice, sidesAllowed, sigma2PerSecond } from '../src/mm/avellanedaStoikov.ts';
import { openDb } from '../src/db.ts';
import { converge } from '../src/bots/convergence.ts';
import { buildDigest } from '../src/digest.ts';
import type { Ctx } from '../src/context.ts';
import type { Signal } from '../src/types.ts';

const P = { gamma: 0.1, kappa: 150, tick: 0.01 };

test('A–S: long inventory lowers the reservation price', () => {
  const s = { mid: 0.5, inventory: 0, sigma2PerSec: 4e-6, secondsLeft: 600 };
  assert.equal(reservationPrice(s, P), 0.5);
  assert.ok(reservationPrice({ ...s, inventory: 100 }, P) < 0.5);
  assert.ok(reservationPrice({ ...s, inventory: -100 }, P) > 0.5);
});

test('A–S: spread shrinks toward expiry and the pair costs under $1', () => {
  const s = { mid: 0.5, inventory: 0, sigma2PerSec: 1e-3, secondsLeft: 600 };
  assert.ok(optimalSpread(s, P) > optimalSpread({ ...s, secondsLeft: 10 }, P));
  const q = quote(s, P);
  assert.ok(q.pairCost < 1);
  assert.ok(q.edgePerPair > 0);
  assert.ok(Math.abs(q.bidYes * 100 - Math.round(q.bidYes * 100)) < 1e-9); // on the tick
});

test('A–S: quotes never cross the book (post-only)', () => {
  const q = quote({ mid: 0.5, inventory: 0, sigma2PerSec: 0, secondsLeft: 0 }, P, { bestAskYes: 0.47, bestAskNo: 0.49 });
  assert.ok(q.bidYes <= 0.46 && q.bidNo <= 0.48);
});

test('A–S: sigma² per second and inventory gate', () => {
  assert.ok(Math.abs(sigma2PerSecond([{ t: 0, p: 0.5 }, { t: 10, p: 0.6 }]) - 0.001) < 1e-12);
  assert.deepEqual(sidesAllowed(95, 100, 10), { yes: false, no: true });
});

test('pipeline: duplicates are ignored, a second insider re-scores the first, digest hides Congress by default', async () => {
  const db = openDb(':memory:');
  const logs: string[] = [];
  const ctx = {
    cfg: { minScore: 80, prioritySectors: ['defense'], form4: { clusterDays: 7 } },
    db, llm: { available: false }, sec: { enabled: false, sectorForTicker: async () => null }, log: (m: string) => logs.push(m),
  } as unknown as Ctx;
  const mk = (id: string, actor: string, source: Signal['source'] = 'form4'): Signal => ({
    id, source, detectedAt: new Date().toISOString(), eventDate: new Date().toISOString().slice(0, 10), filedDate: new Date().toISOString().slice(0, 10),
    actor, role: 'CEO', ticker: 'ACME', marketId: null, subject: 'Acme', side: 'buy', usdMin: 1_000_000, usdMax: 1_000_000, price: 25, sector: 'defense', link: 'l',
    data: source === 'form4' ? { roles: ['ceo'] } : { amount: '$15,001 - $50,000', committeeSectors: [] },
  });
  assert.equal((await converge(ctx, [mk('a', 'Doe')])).length, 0); // lone buy: 67
  assert.equal((await converge(ctx, [mk('a', 'Doe')])).length, 0); // duplicate ignored
  const hits = await converge(ctx, [mk('b', 'Roe')]);
  assert.deepEqual(hits.map((h) => h.id).sort(), ['a', 'b']); // both now part of a cluster
  await converge(ctx, [mk('h', 'Rep. X', 'house')]);
  const d = await buildDigest(ctx, { kind: 'ticker', ticker: 'acme' }, { includeCongress: false, summarize: false });
  assert.ok(d.alerts.every((x) => x.source !== 'house'));
  assert.equal(d.count, 2);
  db.close();
});
