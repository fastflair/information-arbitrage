import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_RULES, entryFilter, series, simulate, type Rules } from '../src/strategy.ts';
import { markIdle } from '../src/bots/picks.ts';

const DATES = ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09'];
const mk = (closes: number[]) => series(closes.map((c, i) => ({ date: DATES[i], open: c, high: c, low: c, close: c })));
const never: Rules['exit'] = { stopPct: null, trailPct: null, takePct: null, maxHoldDays: null, trend: 'none', onSignalLoss: false };

test('next-open backtest: cash and slots from a sale at the close cannot fund a buy earlier the same day', () => {
  const ser = new Map([['A', mk([10, 10, 13, 13, 13])], ['B', mk([20, 20, 20, 20, 20])]]);
  const c = (t: string, score: number) => ({ ticker: t, score, setup: 'momentum' });
  // A is bought on the 6th and hits its target at the close of the 7th; B, a candidate since the 6th, waits for the slot.
  const days = DATES.map((date, i) => ({ date, candidates: i ? [c('A', 90), c('B', 80)] : [c('A', 90)], buy: ['A', 'B'] }));
  const r: Rules = { ...DEFAULT_RULES, maxPositions: 1, positionPct: 100, costBps: 0, entry: { minScore: 0, timing: 'nextOpen' }, exit: { ...never, takePct: 20 } };
  const sim = simulate(days, ser, r, DATES);
  assert.deepEqual(sim.trades.map((t) => [t.ticker, t.entryDate, t.exitDate]), [['A', '2026-01-06', '2026-01-07']]);
  assert.deepEqual(sim.open.map((p) => [p.ticker, p.entryDate]), [['B', '2026-01-08']]); // not the 7th
});

test('watch window: a stock leaves the list a set number of calendar days after its newest filing', () => {
  const s = mk([10, 10, 10, 10, 10]), day = (filed?: string) => ({ date: '2026-01-31', candidates: [{ ticker: 'A', score: 90, setup: 'momentum', filed }], buy: ['A'] });
  const run = (filed: string | undefined, maxFilingDays: number | null) => entryFilter(day(filed), 0, new Map(), new Map(), { minScore: 0, maxFilingDays }, () => ({ close: s.close[0], ma20: null, ma50: null }), DATES, 0).length;
  assert.equal(run('2026-01-01', 30), 1);
  assert.equal(run('2025-12-31', 30), 0);
  assert.equal(run(undefined, 30), 0); // no filing date: unknown age is not fresh
  assert.equal(run('2025-06-01', null), 1); // off by default
});

test('idle cash held in SPY: earns its return from the first day on, and an empty portfolio tracks SPY', () => {
  const D = ['2026-01-02', '2026-01-05', '2026-01-06', '2026-01-07'], px = [100, 102, 101, 110];
  const spy = series(D.map((date, i) => ({ date, open: px[i] - 0.5, high: px[i] + 1, low: px[i] - 1, close: px[i], volume: 1 })));
  const days = D.map((date) => ({ date, candidates: [], buy: [] }));
  for (const timing of ['nextOpen', 'close'] as const) {
    const r: Rules = { ...DEFAULT_RULES, idleIn: 'SPY', entry: { minScore: 0, timing } };
    simulate(days, new Map([['SPY', spy]]), r, D).value.forEach((v, i) => assert.ok(Math.abs(v - px[i]) < 1e-9));
    assert.deepEqual(simulate(days, new Map([['SPY', spy]]), { ...r, idleIn: null }, D).value, [100, 100, 100, 100]);
  }
  assert.throws(() => simulate(days, new Map(), { ...DEFAULT_RULES, idleIn: 'SPY' }, D), /no price history/);
});

test('live idle cash: first check records the price, later checks follow SPY, a missing price changes nothing', () => {
  assert.deepEqual(markIdle(40, undefined, 700, true), { cash: 40, idleSpy: 700 });
  assert.deepEqual(markIdle(40, 700, 770, true), { cash: 44, idleSpy: 770 });
  assert.deepEqual(markIdle(40, 700, null, true), { cash: 40, idleSpy: 700 });
  assert.deepEqual(markIdle(40, 700, 770, false), { cash: 40, idleSpy: null });
});

test('add to a winner: once, after a close 50% up, at the next open; the entry price becomes the average', () => {
  const ser = new Map([['A', mk([10, 10, 15, 16, 40])]]);
  const days = DATES.map((date) => ({ date, candidates: [{ ticker: 'A', score: 90, setup: 'momentum' }], buy: ['A'] }));
  const r: Rules = { ...DEFAULT_RULES, maxPositions: 10, positionPct: 10, costBps: 0, entry: { minScore: 0, timing: 'nextOpen', addAtPct: 50, addPct: 100 }, exit: never };
  const p = simulate(days, ser, r, DATES).open[0]; // bought at 10 on the 6th, closed at 15 on the 7th, so more is bought at 16 on the 8th
  assert.equal(p.added, true);
  assert.ok(Math.abs(p.cost - (10 + 10.5)) < 1e-9); // 10% of 100, then 10% of 105; the later jump to 40 adds nothing more
  assert.ok(Math.abs(p.entryPrice - p.cost / p.shares) < 1e-9);
  const off = simulate(days, ser, { ...r, entry: { minScore: 0, timing: 'nextOpen' } }, DATES).open[0];
  assert.deepEqual([off.cost, off.entryPrice, off.added], [10, 10, undefined]);
  const full = simulate(days, ser, { ...r, maxPositions: 1, positionPct: 100 }, DATES).open[0];
  assert.equal(full.added, undefined); // no cash left: nothing is added, and it can still happen later
});
