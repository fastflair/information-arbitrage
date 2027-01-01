import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { filingBehind } from '../src/bots/picks.ts';

test('open stocks: the filing shown is the newest buy that was public at the purchase', () => {
  const db = openDb(':memory:'), cols = (db.raw.prepare('PRAGMA table_info(signals)').all() as Array<{ name: string; notnull: number; dflt_value: unknown; type: string }>);
  const add = (id: string, filed: string, detected: string, over: Record<string, string> = {}) => {
    const row: Record<string, string | number> = { id, ticker: 'ABC', side: 'buy', source: 'form4', actor: id, filed_date: filed, event_date: filed, detected_at: detected, ...over };
    for (const c of cols) if (c.notnull && c.dflt_value === null && !(c.name in row)) row[c.name] = c.type === 'TEXT' ? '' : 0;
    const k = Object.keys(row); db.raw.prepare(`INSERT INTO signals (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...k.map((x) => row[x]));
  };
  const bought = '2026-12-11T16:28:00.000Z';
  assert.equal(filingBehind(db, 'ABC', bought), null);
  add('old', '2026-11-17', '2026-11-17T20:00:00.000Z');
  add('late-backfill', '2026-12-07', '2026-12-20T00:00:00.000Z'); // public on the 7th, even though we stored it later
  add('same-day-after', '2026-12-11', '2026-12-11T21:00:00.000Z');
  add('later', '2026-12-18', '2026-12-18T21:00:00.000Z');
  add('sale', '2026-12-10', '2026-12-10T21:00:00.000Z', { side: 'sell' });
  add('whale', '2026-12-10', '2026-12-10T21:00:00.000Z', { source: 'whale' });
  assert.equal(filingBehind(db, 'ABC', bought)!.id, 'late-backfill');
  add('same-day-before', '2026-12-11', '2026-12-11T14:00:00.000Z');
  assert.equal(filingBehind(db, 'ABC', bought)!.id, 'same-day-before');
});
