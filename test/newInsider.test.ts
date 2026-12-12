import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isNewInsider } from '../src/data/sec.ts';

test('new insider: no Form 4 before the filing, or the first under 3 years earlier', () => {
  assert.equal(isNewInsider({ dates: [], more: false }, '2026-06-01'), true);
  assert.equal(isNewInsider({ dates: ['2026-06-01'], more: false }, '2026-06-01'), true); // only this filing
  assert.equal(isNewInsider({ dates: ['2024-01-10', '2026-06-01'], more: false }, '2026-06-01'), true);
  assert.equal(isNewInsider({ dates: ['2023-05-31', '2026-06-01'], more: false }, '2026-06-01'), false);
  assert.equal(isNewInsider({ dates: ['2025-01-01'], more: true }, '2026-06-01'), false); // older filings beyond the list
  assert.equal(isNewInsider(null, '2026-06-01'), false); // unknown never blocks
});
