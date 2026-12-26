import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { pollLimits, pollLoop } from '../src/pipeline.ts';
import { fetchFresh } from '../src/bots/form4.ts';
import { deadline, getText } from '../src/lib/http.ts';
import { whaleFlowIndex, type WhaleRow } from '../src/bots/highlights.ts';
import { namesCompany } from '../src/data/relatedMarkets.ts';

const MIN = 60_000;
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

test('pollLoop: a hung poll is written off, and its late finish does not release its successor', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const ends: Array<() => void> = [], logs: string[] = [], fails: string[] = [];
  const loop = pollLoop({ name: 'form4', everyMs: 5 * MIN, ...pollLimits('form4', 5 * MIN), run: () => new Promise<void>((r) => { ends.push(r); }), log: (m) => logs.push(m), onFail: (e) => fails.push(e) });
  const advance = async (min: number) => { for (let i = 0; i < min; i++) { t.mock.timers.tick(MIN); await flush(); } };
  void loop(); await flush();
  await advance(29);
  assert.equal(ends.length, 1);                 // skipped, not overlapped
  assert.match(fails[0], /still running after 10 min/);
  assert.ok(logs.some((l) => /skipping this one/.test(l)));
  await advance(6);
  assert.equal(ends.length, 2);                 // given up on, polling again
  assert.ok(logs.some((l) => /hung for 30 min/.test(l)));
  ends[0](); await flush();                     // the old poll wakes up late
  await advance(15);
  assert.equal(ends.length, 2);                 // the second is still running: no overlap
  ends[1](); await flush();
  await advance(6);
  assert.equal(ends.length, 3);
});

test('pollLimits: slow LLM readers get hours, and giving up never comes before the soft limit', () => {
  assert.equal(pollLimits('house', 15 * MIN).giveUpMs, 360 * MIN);
  assert.equal(pollLimits('form4', 5 * MIN).giveUpMs, 30 * MIN);
  const d = pollLimits('dips', 30 * MIN); assert.ok(d.giveUpMs > d.limitMs);
});

// Each filing is listed twice (issuer + owner), so 100 raw rows are 50 filings, as on EDGAR.
const page = (ids: number[], rows = 100) => Array.from({ length: rows }, (_, i) => ids[i >> 1]).map((id) =>
  `<entry><link rel="alternate" href="https://x/${id}-index.htm"/><updated>2026-12-22T16:00:00-05:00</updated><category term="4"/><id>urn:accession-number=${id}</id></entry>`).join('');
const range = (from: number, n = 50) => Array.from({ length: n }, (_, i) => from - i);
const PAGES = [page(range(1000)), page(range(950)), page(range(900)), page(range(850), 40)];
const read: number[] = [];
const get = async (start: number) => { read.push(start); return PAGES[start / 100]; };
const run = (seen: (n: number) => boolean, sweep = false, g = get) => { read.length = 0; return fetchFresh(g, (a) => seen(Number(a)), { maxRows: 4000, sweep, log: () => {} }); };

test('fetchFresh: a burst over one page is read to the first filing already seen', async () => {
  const r = await run((n) => n <= 920);
  assert.equal(r.fresh.length, 80);
  assert.deepEqual(read, [0, 100]);
});

test('fetchFresh: a normal poll reads one page; a sweep reads all and finds an old gap', async () => {
  const gap = (n: number) => n < 860 || n > 870;
  assert.equal((await run(gap)).fresh.length, 0);
  assert.deepEqual(read, [0]);
  assert.equal((await run(gap, true)).fresh.length, 11);
  assert.deepEqual(read, [0, 100, 200, 300]);
});

test('fetchFresh: a failed later page keeps what was read and reports it incomplete; a failed first page throws', async () => {
  const r = await run(() => false, false, async (s) => { if (s) throw new Error('503'); return get(s); });
  assert.equal(r.fresh.length, 50); assert.equal(r.complete, false);
  await assert.rejects(run(() => false, false, async () => { throw new Error('503'); }), /503/);
});

test('deadline ends a promise that never settles; a stalled body rejects', async () => {
  await assert.rejects(deadline(new Promise(() => {}), 20, 'x'), /no answer/);
  const s = http.createServer((_, r) => { r.writeHead(200); r.write('partial'); }).listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  try { await assert.rejects(getText(`http://127.0.0.1:${(s.address() as AddressInfo).port}/`, { timeoutMs: 100, retries: 0 })); }
  finally { s.closeAllConnections(); s.close(); }
});

test('whaleFlowIndex matches the trade-by-trade result', () => {
  const titles = ['Will Intel beat earnings?', 'Will Intelligence agencies report?', 'INTEL above $40?', 'Largest company (INTC)?', 'Will (intc) rise?', 'Fed cut?'];
  const rows: WhaleRow[] = Array.from({ length: 60 }, (_, i) => ({ wallet: `w${i % 7}`, title: titles[i % 6], side: i % 4 ? 'BUY' : 'SELL', size: i, price: 0.5 }));
  const hit = rows.filter((r) => namesCompany(r.title, 'Intel', 'INTC'));
  const usd = (side: string) => hit.filter((r) => r.side === side).reduce((a, r) => a + r.size * r.price, 0);
  const w = whaleFlowIndex(rows)('Intel', 'INTC');
  assert.deepEqual([w.buyUsd, w.sellUsd, [...w.wallets].sort(), [...w.markets]], [usd('BUY'), usd('SELL'), [...new Set(hit.map((r) => r.wallet))].sort(), [...new Set(hit.map((r) => r.title))]]);
});
