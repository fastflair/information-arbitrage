import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { form4Rejects, form4Signal, parseFeed, parseForm4, rolesOf } from '../src/bots/form4.ts';
import { keepPtrTx, parseAmountRange, parseHouseIndex, parseSenatePtr, usDate } from '../src/bots/congress.ts';
import { unzip } from '../src/lib/zip.ts';
import { sectorForSic, committeeSectors } from '../src/data/sectors.ts';
import { findMember, type Member } from '../src/data/committees.ts';

const fx = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8');
const opts = { minUsd: 250_000, roles: ['ceo', 'cfo', 'president', 'coo', 'chair', 'officer', 'director'], includeTenPercentOwners: false };

test('EDGAR atom: one entry per accession, 4 and 4/A only', () => {
  const e = parseFeed(fx('edgar-current.atom'));
  assert.equal(e.length, 2);
  assert.equal(e[0].accession, '0001999999-26-000001');
  assert.match(e[0].indexUrl, /-index\.htm$/);
});

test('Form 4: keeps only code P acquisitions, sums size, weighted price', () => {
  const p = parseForm4(fx('form4-ceo-buy.xml'))!;
  assert.equal(p.ticker, 'ACME');
  assert.equal(p.transactions.length, 2); // the code A grant is dropped
  assert.equal(p.shares, 30_000);
  assert.equal(Math.round(p.usd), 20_000 * 25.1 + 10_000 * 25.7);
  assert.deepEqual(p.owners[0].roles, ['ceo', 'president', 'director']);
  assert.equal(p.plan10b5_1, false);
  assert.deepEqual(form4Rejects(p, opts), []);
  const s = form4Signal(p, '0001999999-26-000001', 'https://x/index.htm', '2026-12-04T16:04:12-05:00', 'defense');
  assert.equal(s.id, 'form4:0001999999-26-000001');
  assert.equal(s.data.holdingsIncreasePct, 30); // 30k on top of 100k
});

test('Form 4: grants, exercises and sales are noise', () => {
  assert.equal(parseForm4(fx('form4-grant-only.xml')), null);
});

test('Form 4: 10b5-1 plan purchases are rejected', () => {
  const p = parseForm4(fx('form4-10b51-buy.xml'))!;
  assert.ok(form4Rejects(p, opts).includes('10b5-1 plan'));
});

test('roles from officer titles', () => {
  assert.deepEqual(rolesOf({ isDirector: false, isOfficer: true, isTenPercentOwner: false, officerTitle: 'EVP & Chief Financial Officer' }), ['cfo']);
  assert.deepEqual(rolesOf({ isDirector: false, isOfficer: true, isTenPercentOwner: false, officerTitle: 'Senior Vice President' }), ['officer']);
  assert.deepEqual(rolesOf({ isDirector: false, isOfficer: false, isTenPercentOwner: true, officerTitle: '' }), ['tenpct']);
});

test('amount ranges and dates', () => {
  assert.deepEqual(parseAmountRange('$15,001 - $50,000'), [15001, 50000]);
  assert.deepEqual(parseAmountRange('Over $50,000,000'), [50000001, 50000001]);
  assert.equal(usDate('1/5/2026'), '2026-01-05');
});

test('House FD zip: real index unzips and yields PTRs', () => {
  const files = unzip(new Uint8Array(readFileSync(new URL('./fixtures/house-2026FD.zip', import.meta.url))));
  const xml = new TextDecoder().decode(files.get('2026FD.xml')!);
  const ptrs = parseHouseIndex(xml);
  assert.ok(ptrs.length > 100);
  assert.ok(ptrs.every((p) => /^\d+$/.test(p.docId) && /^\d{4}-\d{2}-\d{2}$/.test(p.filingDate)));
});

test('Senate PTR table parse + PTR filters', () => {
  const t = parseSenatePtr(fx('senate-ptr.html'));
  assert.equal(t.length, 3);
  assert.equal(t[0].ticker, 'LMT');
  assert.equal(t[0].type, 'P');
  assert.equal(keepPtrTx(t[0], false, 15001), true);
  assert.equal(keepPtrTx(t[1], false, 1000), false); // no ticker
  assert.equal(keepPtrTx(t[2], false, 15001), false); // sale excluded by default
  assert.equal(keepPtrTx(t[2], true, 15001), true);
});

test('sectors and committee matching', () => {
  assert.equal(sectorForSic('3812'), 'defense');
  assert.equal(sectorForSic(7372), 'tech');
  assert.equal(sectorForSic(1311), 'energy');
  assert.deepEqual(committeeSectors(['HSAS', 'HSAS28']), ['defense']);
  const members: Member[] = [
    { bioguide: 'A', first: 'Rudy', last: 'Yakym', chamber: 'rep', state: 'IN', committees: [], committeeNames: [] },
    { bioguide: 'B', first: 'Mike', last: 'Johnson', chamber: 'rep', state: 'LA', committees: [], committeeNames: [] },
    { bioguide: 'C', first: 'Dusty', last: 'Johnson', chamber: 'rep', state: 'SD', committees: [], committeeNames: [] },
  ];
  assert.equal(findMember(members, { first: 'Rudy C.', last: 'Yakym', state: 'IN' })?.bioguide, 'A');
  assert.equal(findMember(members, { first: 'Dusty', last: 'Johnson', state: 'SD' })?.bioguide, 'C');
});

test('local LLM: PDF parts become text, scans return null, JSON replies are unwrapped', async () => {
  const { pdfPartsToText, parseJsonReply, pdfPart } = await import('../src/lib/llm.ts');
  const part = pdfPart('x.pdf', new Uint8Array([1, 2, 3]));
  assert.equal(pdfPartsToText([part], () => ''), null);
  const t = pdfPartsToText([part], () => 'Transaction: SP NVDA Purchase 11/03/2026 $1,001 - $15,000 Rep. Example');
  assert.match(String(t), /text extracted from the PDF[\s\S]*NVDA Purchase/);
  assert.equal(pdfPartsToText('plain', () => ''), 'plain');
  assert.deepEqual(parseJsonReply('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJsonReply('Sure! {"transactions":[]} Hope this helps.'), { transactions: [] });
});

import { modelLabel } from '../src/lib/llm.ts';
test('modelLabel: short names for local model ids', () => {
  assert.equal(modelLabel('H:\\models\\Qwen4-abliterated-UD\\UD-IQ4_XS\\Qwen4-35B-A3B-abliterated-UD-IQ4_XS-00001-of-00002.gguf'), 'QWEN 4 35B');
  assert.equal(modelLabel('/models/llama-3.1-8b-instruct.Q4_K_M.gguf'), 'LLAMA 3.1 8B');
  assert.equal(modelLabel('mistral-small'), 'mistral-small');
});

test('local reasoning guard: only levels the local chat template accepts (no "medium"), off by default', async () => {
  const { localLevel } = await import('../src/lib/llm.ts');
  assert.equal(localLevel(undefined), null);
  assert.equal(localLevel('none'), null);
  assert.equal(localLevel('low'), 'low');
  assert.equal(localLevel('medium'), 'high');
  assert.equal(localLevel('high'), 'high');
  assert.equal(localLevel('xhigh'), 'xhigh');
});

test('scanned PDFs: OCR text when there is no text layer, marked for the prompt; empty when OCR is missing', async () => {
  const { readableText, pdfPartsToText, pdfPart, OCR_MARK } = await import('../src/lib/llm.ts');
  const pdf = new Uint8Array([1]), row = 'SP NVDA Purchase 11/03/2026 $1,001 - $15,000 Rep. Example filer';
  let ocrCalls = 0;
  assert.equal(readableText(pdf, () => row, () => { ocrCalls++; return ''; }), row); // text layer: no OCR
  assert.equal(ocrCalls, 0);
  assert.equal(readableText(pdf, () => '  ', () => row), OCR_MARK + row);
  assert.equal(readableText(pdf, () => '', () => { throw new Error('spawn tesseract ENOENT'); }), '');
  const t = String(pdfPartsToText([pdfPart('x.pdf', pdf)], () => OCR_MARK + row));
  assert.match(t, /by OCR: expect some misread characters/);
  assert.ok(!t.includes(OCR_MARK) && t.includes('NVDA Purchase'));
});
