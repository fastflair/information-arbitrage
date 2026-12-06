import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fdaCategory, matchApplicant, namesIssuer, normalizeCo, parsePmn, reaction, runwayMonths } from '../src/bots/fda.ts';
import { findConfirmation, simulateExit } from '../src/bots/fdaPaper.ts';
import { scoreSignal } from '../src/bots/convergence.ts';
import type { Signal } from '../src/types.ts';

const PMN = [
  'KNUMBER|APPLICANT|CONTACT|STREET1|STREET2|CITY|STATE|COUNTRY_CODE|ZIP|POSTAL_CODE|DATERECEIVED|DECISIONDATE|DECISION|REVIEWADVISECOMM|PRODUCTCODE|STATEORSUMM|CLASSADVISECOMM|SSPINDICATOR|TYPE|THIRDPARTY|EXPEDITEDREVIEW|DEVICENAME',
  'K263888|Senseonics, Incorporated|A B|1 Rd||Germantown|MD|US|20876|20876|10/30/2026|11/20/2026|SESE|CH|SBA|Summary|CH||Special|N||Eversense 365 Continuous Glucose Monitoring (CGM) System',
  'DEN250054|Virtuoso Surgical, Inc.|R H|4560 Dr.||Nashville|TN|US|37204|37204|10/01/2025|10/30/2026|DENG|SU|SJS||SU||Direct|N||Virtuoso Endoscopy System',
].join('\n');

test('FDA file: parses records, dates, De Novo', () => {
  const r = parsePmn(PMN);
  assert.equal(r.length, 2);
  assert.equal(r[0].k, 'K263888'); assert.equal(r[0].decisionDate, '2026-11-20'); assert.equal(r[0].type, 'Special');
  assert.equal(r[1].decision, 'DENG'); assert.equal(r[1].decisionDate, '2026-10-30');
});

test('applicant → listed company: verified map, exact name, distinctive first word; never generic words', () => {
  const listed = [{ ticker: 'SENS', cik: 1, title: 'Senseonics Holdings, Inc.' }, { ticker: 'ALGN', cik: 2, title: 'ALIGN TECHNOLOGY INC' }, { ticker: 'DHR', cik: 3, title: 'DANAHER CORP' }, { ticker: 'MDX', cik: 4, title: 'Medical Systems Corp' }];
  assert.equal(normalizeCo('Align Technology, Inc.'), 'align technology');
  assert.deepEqual(matchApplicant('Align Technology, Inc.', listed, {})?.confidence, 'exact');
  const sens = matchApplicant('Senseonics, Incorporated', listed, {});
  assert.equal(sens?.ticker, 'SENS'); assert.equal(sens?.confidence, 'exact'); // 'Holdings' and 'Incorporated' both strip away
  const nameOnly = matchApplicant('Senseonics Diabetes Unit', listed, {});
  assert.equal(nameOnly?.ticker, 'SENS'); assert.equal(nameOnly?.confidence, 'name');
  assert.equal(matchApplicant('Cepheid®', listed, { Cepheid: 'DHR' })?.confidence, 'verified');
  assert.equal(matchApplicant('Medical Devices LLC', listed, {}), null); // generic first word
  assert.equal(matchApplicant('Shenzhen Mindray Bio-Medical', listed, {}), null);
  const more = [...listed, { ticker: 'QIND', cik: 5, title: 'Quality Industrial Corp' }, { ticker: 'HZ', cik: 6, title: 'Hangzhou Steam Turbine Co' }, { ticker: 'TCMD', cik: 7, title: 'Tactile Systems Technology Inc' }];
  assert.equal(matchApplicant('Quality Electrodynamics', more, {}), null); // distinctive second words differ
  assert.equal(matchApplicant('Hangzhou AllTest Biotech Co., Ltd.', more, {}), null); // place name
  assert.equal(matchApplicant('Tactile Medical', more, {})?.ticker, 'TCMD'); // generic second word is ignored
});

test('announcement headlines must name the issuer or brand', () => {
  assert.ok(namesIssuer('Senseonics receives FDA clearance for Eversense 365', 'Senseonics Holdings, Inc.', 'Eversense 365'));
  assert.ok(!namesIssuer('Continuous Glucose Monitoring Market: FDA-Cleared OTC', 'Senseonics Holdings, Inc.', 'Eversense 365'));
});

const day = (i: number) => new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10);
const bars = (closes: number[], vol = 1_000_000) => closes.map((c, i) => ({ date: day(i), close: c, low: c, high: c, volume: vol }));

test('reaction: excess vs benchmark, volatility-scaled threshold, liquidity', () => {
  const flat = [...Array(25).fill(10).map((c, i) => c + (i % 2 ? 0.1 : -0.1)), 10.05, 10.1];
  const r = reaction(bars(flat), day(25), bars(Array(27).fill(100)), 2);
  assert.ok(r.thresholdPct! >= 2 && r.thresholdPct! <= 8);
  assert.equal(fdaCategory(false, r, { maxVolumeSpike: 2 }), 'quiet');
  const jump = reaction(bars([...flat.slice(0, 25), 11.5, 12]), day(25), [], 2);
  assert.equal(fdaCategory(false, jump, { maxVolumeSpike: 2 }), 'moved-no-news');
  assert.equal(fdaCategory(true, jump, { maxVolumeSpike: 2 }), 'announced-breakout');
  assert.equal(r.advUsd, 10_000_000);
});

test('cash runway and paper exits', () => {
  assert.equal(runwayMonths({ shares: 1, cash: 30e6, annualOpCashFlow: -36e6, asOf: null }), 10);
  assert.equal(runwayMonths({ shares: 1, cash: 30e6, annualOpCashFlow: 5e6, asOf: null }), null);
  const o = { stopPct: 7, targetPct: 14, maxHoldDays: 10 };
  const b = bars([4, 4.1, 4.3, 4.6]); b[3].high = 4.6;
  const ex = simulateExit(b, 0, 4, o);
  assert.equal(ex?.reason, 'target'); assert.equal(ex?.idx, 3); assert.ok(Math.abs(ex!.price - 4.56) < 1e-9);
  const d = bars([4, 3.9, 3.7]); assert.equal(simulateExit(d, 0, 4, o)?.reason, 'stop');
  assert.equal(simulateExit(bars(Array(12).fill(4)), 0, 4, o)?.reason, 'time');
  const c = bars([4, 4.05, 4.2], 100); c[2].volume = 200;
  assert.equal(findConfirmation(c, 0, 4, 100, { confirmPct: 3, confirmVolumeX: 1.5, confirmDays: 5 }), 2);
  assert.equal(findConfirmation(bars(Array(8).fill(4)), 0, 4, 1, { confirmPct: 3, confirmVolumeX: 1.5, confirmDays: 5 }), -2);
});

test('FDA scoring: a quiet, significant De Novo at a liquid small cap clears 80; a routine Special does not', () => {
  const ctx = { related: [] as Signal[], prioritySectors: [], clusterDays: 7 };
  const base = { id: 'fda:x', source: 'fda', detectedAt: '', eventDate: '', filedDate: '', actor: 'X (X)', role: '', ticker: 'X', marketId: null, subject: 'Device', side: 'buy', usdMin: 0, usdMax: 0, price: 4, sector: 'healthcare', link: '' } as const;
  const strong = scoreSignal({ ...base, data: { significance: 8, kind: 'new product', category: 'quiet', clearanceType: 'De Novo', priorSameCode: 0, advUsd: 3e6, marketCap: 150e6, runwayMonths: 24, match: 'verified' } } as Signal, ctx);
  assert.ok(strong.score >= 80, `strong scored ${strong.score}`);
  const routine = scoreSignal({ ...base, data: { significance: 1, kind: 'modification', category: 'quiet', clearanceType: 'Special', priorSameCode: 5, advUsd: 3e6, marketCap: 150e6, runwayMonths: 9, match: 'name' } } as Signal, ctx);
  assert.ok(routine.score < 40, `routine scored ${routine.score}`);
});
