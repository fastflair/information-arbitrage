import { test } from 'node:test';
import assert from 'node:assert/strict';
import { companyName, interleave, namesCompany, priceAt, titleMatches } from '../src/data/relatedMarkets.ts';

test('company names from filing subjects', () => {
  assert.equal(companyName('Datadog, Inc. - Class A Common Stock (DDOG) [ST]'), 'Datadog');
  assert.equal(companyName('Microsoft Corporation - Common Stock (MSFT) [ST]'), 'Microsoft');
  assert.equal(companyName('Merck & Company Inc. (MRK)'), 'Merck');
  assert.equal(companyName('Liberty Media Corporation - Series C Liberty Formula One (FWONK) [ST]'), 'Liberty Media');
});

test('company match is whole-name and word-bounded', () => {
  assert.ok(namesCompany('Microsoft’s Market Cap end of 2026?', 'Microsoft', 'MSFT'));
  assert.ok(namesCompany('What will Microsoft Corporation (MSFT) hit in December?', 'Microsoft', 'MSFT'));
  assert.ok(!namesCompany('What price will World Liberty Financial hit?', 'Liberty Media', 'FWONK'));
  assert.ok(!namesCompany('Will Intelligence agencies ...', 'Intel', 'INTC'));
});

test('odds at a date: last daily point on or before it, null before listing', () => {
  const h = [{ t: 1000, p: 0.2 }, { t: 1000 + 86_400, p: 0.3 }, { t: 1000 + 3 * 86_400, p: 0.6 }];
  assert.equal(priceAt(h, 1000 + 2 * 86_400), 0.6); // one-day tolerance: the next day's daily point counts
  assert.equal(priceAt(h, 1000 + 86_400), 0.3);
  assert.equal(priceAt(h, 0 - 2 * 86_400), null);
});

test('policy query matching and round-robin', () => {
  assert.ok(titleMatches('China Chip Manufacturing Export Restrictions become law', 'chip export'));
  assert.ok(titleMatches('Will the Fed increase interest rates?', 'Fed'));
  assert.ok(!titleMatches('Will Dune get the most Academy Award nominations?', 'ACA'));
  assert.ok(!titleMatches('Federer wins Wimbledon', 'Fed'));
  assert.deepEqual(interleave([[1, 2, 3], [10, 20], [1, 30]], String, 5), [1, 10, 2, 20, 30]);
});
