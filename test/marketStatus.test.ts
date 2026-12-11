import { test } from 'node:test';
import assert from 'node:assert/strict';
import { outcomeWon, phaseOf, type MarketStatus } from '../src/data/marketStatus.ts';

const st = (o: Partial<MarketStatus>): MarketStatus => ({ closed: false, endDate: null, outcomes: ['Yes', 'No'], prices: [0.4, 0.6], checkedAt: '2026-12-09T00:00:00Z', ...o });
const now = Date.parse('2026-12-09T12:00:00Z');

test('phaseOf: unknown and future end dates are live; past end date is ended; closed is resolved', () => {
  assert.equal(phaseOf(null, now), 'live');
  assert.equal(phaseOf(st({ endDate: '2026-12-10T00:00:00Z' }), now), 'live');
  assert.equal(phaseOf(st({ endDate: null }), now), 'live');
  assert.equal(phaseOf(st({ endDate: '2026-12-09T02:00:00Z' }), now), 'ended');
  assert.equal(phaseOf(st({ closed: true, endDate: '2026-12-20T00:00:00Z' }), now), 'resolved');
});

test('outcomeWon: only for a resolved market with a clear 1/0 price', () => {
  assert.equal(outcomeWon(st({ closed: true, prices: [1, 0] }), 'Yes'), true);
  assert.equal(outcomeWon(st({ closed: true, prices: [1, 0] }), 'no'), false);
  assert.equal(outcomeWon(st({ closed: true, prices: [0.5, 0.5] }), 'Yes'), null);
  assert.equal(outcomeWon(st({ prices: [1, 0] }), 'Yes'), null); // not closed yet
  assert.equal(outcomeWon(st({ closed: true, prices: [1, 0] }), 'Maybe'), null);
  assert.equal(outcomeWon(null, 'Yes'), null);
});

test('a market settled before its listed deadline ends at its close time, not the deadline', async () => {
  const { endedAt } = await import('../src/data/marketStatus.ts');
  const base = { outcomes: ['Yes', 'No'], prices: [1, 0], checkedAt: '2026-12-11T10:00:00.000Z' };
  assert.equal(endedAt({ ...base, closed: true, endDate: '2026-12-18T09:00:00Z', closedTime: '2026-12-10 21:14:05+00' }), '2026-12-10T21:14:05.000Z');
  assert.equal(endedAt({ ...base, closed: true, endDate: '2026-12-18T09:00:00Z' }), '2026-12-11T10:00:00.000Z'); // older record: first seen closed
  assert.equal(endedAt({ ...base, closed: true, endDate: '2026-12-09T09:00:00Z' }), '2026-12-09T09:00:00.000Z');
  assert.equal(endedAt({ ...base, closed: false, endDate: '2026-12-09T09:00:00Z' }), '2026-12-09T09:00:00.000Z');
});
