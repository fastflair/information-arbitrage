import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveHouseFilings, type HouseFiling } from '../src/bots/congress.ts';

const filing = (year: number) => ({ docId: `d${year}`, year: String(year) }) as HouseFiling;
const index = (missing: number[], status = 404) => async (year: number) => {
  if (missing.includes(year)) throw new Error(`HTTP ${status} for https://example.test/${year}FD.zip: not found`);
  return [filing(year)];
};
const ids = async (...a: Parameters<typeof liveHouseFilings>) => (await liveHouseFilings(...a)).map((f) => f.docId);

test('January: last year is still read, and a new file that is not up yet is not an error', async () => {
  const now = new Date('2027-01-01T01:00:00Z');
  assert.deepEqual(await ids('2026-12-25', now, index([2027])), ['d2026']);
  assert.deepEqual(await ids('2026-12-25', now, index([])), ['d2026', 'd2027']);
  await assert.rejects(ids('2026-12-25', now, index([2027], 500)), /HTTP 500/);
  await assert.rejects(ids('2026-12-25', now, index([2026])), /HTTP 404/);
});

test('later in the year only this year is read, and a missing file is an error', async () => {
  const now = new Date('2027-06-01T00:00:00Z');
  assert.deepEqual(await ids('2027-05-20', now, index([])), ['d2027']);
  await assert.rejects(ids('2027-05-20', now, index([2027])), /HTTP 404/);
});
