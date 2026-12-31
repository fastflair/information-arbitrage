import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { parseHistory, parseSlv, parseUsgs, silverReference, silverView, usBalance, usFlows, usgsLinks } from '../src/data/silver.ts';
import { flowOutlook, levelOutlook, priceOutlook } from '../src/data/silverForecast.ts';
import { openDb } from '../src/db.ts';
import type { Ctx } from '../src/context.ts';

const near = (a: number | null, b: number, eps = 0.05) => assert.ok(a !== null && Math.abs(a - b) < eps, `${a} ≠ ${b}`);

function zip(files: Record<string, string>): Uint8Array {
  const local: Buffer[] = [], central: Buffer[] = []; let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const n = Buffer.from(name), data = deflateRawSync(Buffer.from(text)), l = Buffer.alloc(30), c = Buffer.alloc(46);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(8, 8); l.writeUInt32LE(data.length, 18); l.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(8, 10); c.writeUInt32LE(data.length, 20); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
    local.push(l, n, data); central.push(c, n); at += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(at, 16);
  return new Uint8Array(Buffer.concat([...local, cd, end]));
}
/** A workbook whose sheets hold the given rows (strings go through the shared-string table, as Excel writes them). */
function workbook(...tabs: Array<Array<Array<string | number | null>>>): Uint8Array {
  const strings: string[] = [], files: Record<string, string> = {};
  tabs.forEach((rows, n) => {
    files[`xl/worksheets/sheet${n + 1}.xml`] = `<sheetData>${rows.map((r, i) => `<row r="${i + 1}">${r.map((v, c) => { const ref = `${String.fromCharCode(65 + c)}${i + 1}`; return v === null ? `<c r="${ref}" s="1"/>` : typeof v === 'number' ? `<c r="${ref}" s="4"><v>${v}</v></c>` : `<c r="${ref}" t="s"><v>${strings.push(v) - 1}</v></c>`; }).join('')}</row>`).join('')}</sheetData>`;
  });
  return zip({ 'xl/sharedStrings.xml': `<sst>${strings.map((s) => `<si><t xml:space="preserve">${s}</t></si>`).join('')}</sst>`, ...files });
}

// Cut from the USGS workbook "Silver in June 2026".
const trade = (dir: string, total: number, unit = 'kilograms') => [[`Table 3. U.S. ${dir} of silver.`], [`[Data are in ${unit}, unless otherwise specified.]`], ['Period and country or locality', 'Bullion', null, 'Dore', null, 'Ores', null, 'Total'], ['2025'],
  ['January–December', 5520000, 0, 638000, 0, 93700, 0, 6250000], ['2026'], ['April', 263000, 0, 40300, 0, 959, 0, 304000], ['May', 271000, 0, 70100, 0, 1900, 0, 343000], ['June'], ['Canada', 141000, 0, 46, 0, 277, 0, 141000], ['Turkey', 23, 0, 0, 0, 0, 0, 23],
  ['Total ', 407000, 0, 65800, 0, 277, 0, total], ['Year–to–date', 1610000, 0, 372000, 0, 11500, 0, 1990000]];
const mine = [['Table 1. Mine production of recoverable silver in the United States, by state. '], ['Mine production (kilograms)'], ['Period', 'Nevada', 'Other states1', 'Total'], ['2025e'], ['December', 22400, 65100, 87500], ['January–December', 242000, 877000, 1120000], ['2026e'], ['April ', 16800, 68500, 85300], ['June', 19200, 67500, 86700], ['Year–to–date', 111000, 415000, 527000]];
test('USGS workbook: months in tons; yearly sums and countries are left out; the open month takes the Total row', () => {
  const m = parseUsgs(workbook([['Silver in June 2026']], mine, trade('Imports', 473000), trade('exports', 115000)), '2026-06');
  assert.deepEqual(m.imports, [{ d: '2026-04-30', v: 304 }, { d: '2026-05-31', v: 343 }, { d: '2026-06-30', v: 473 }]);
  assert.equal(m.exports.at(-1)!.v, 115);
  assert.deepEqual(m.mine, [{ d: '2025-12-31', v: 87.5 }, { d: '2026-04-30', v: 85.3 }, { d: '2026-06-30', v: 86.7 }]);
  assert.throws(() => parseUsgs(workbook(mine, trade('Imports', 1, 'metric tons'), trade('exports', 1)), '2026-06'), /not kilograms/);
  assert.throws(() => parseUsgs(workbook(mine, trade('Imports', 1)), '2026-06'), /layout changed/);
});
test('USGS workbook: years come from the survey month, not from headings USGS has mistyped', () => {
  const typo = (dir: string) => trade(dir, 5000).map((r) => r.map((c) => (c === '2026' ? '2030' : c === 'April' ? 'December' : c === 'May' ? 'January' : c === 'June' ? 'February' : c)));
  assert.deepEqual(parseUsgs(workbook(mine, typo('Imports'), typo('exports')), '2026-02').imports.map((p) => p.d), ['2025-12-31', '2026-01-31', '2026-02-28']);
});
test('USGS links: every spelling of the file name, oldest first, workbooks only', () => {
  const u = (n: string) => `href="https://x.amazonaws.com/files/${n}"`;
  assert.deepEqual(usgsLinks([u('mis-202602-silver.xlsx'), u('mis-202601-silve_0.xlsx'), u('mis-202601-silve_0.pdf'), u('mis-202412-silve.xlsx'), u('mis-202603-gold.xlsx'), u('mis-202602-silver.xlsx')].join(' '), '2025-01').map((x) => x.split('/').at(-1)), ['mis-202601-silve_0.xlsx', 'mis-202602-silver.xlsx']);
});
test('SLV filings: one value per quarter, the latest filing wins, per-share noise ignored', () => {
  const f = (end: string, val: number, filed: string) => ({ end, val, filed });
  assert.deepEqual(parseSlv({ facts: { 'us-gaap': { InvestmentOwnedBalanceOtherMeasure: { units: { oz: [f('2026-09-30', 493578376, '2026-11-06'), f('2026-06-30', 479760527, '2026-11-06')], pure: [f('2026-06-30', 1, '2026-12-01'), f('2026-06-30', 470000000, '2026-08-06')] } } } } }), [{ d: '2026-06-30', v: 479.760527 }, { d: '2026-09-30', v: 493.578376 }]);
  assert.deepEqual(parseSlv({}), []);
});

const months = ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31', '2026-06-30'], flat = (v: number) => months.map((d) => ({ d, v }));
test('US balance: six months scaled to a year, against ordinary use; no verdict on fewer months', () => {
  const ref = silverReference(), b = usBalance(usFlows(flat(90), flat(330), flat(280)), ref)!;
  assert.deepEqual([b.mine, b.imports, b.exports, b.from, b.to], [1080, 3960, 3360, '2026-01-31', '2026-06-30']);
  assert.equal(b.use, Math.round((7950 + 6310 + 7070 + 6320) / 4)); // 2025's stockpiling is not ordinary use
  assert.equal(b.balance, 1080 + 1000 + 3960 - 3360 - b.use);
  assert.equal(usBalance(usFlows(flat(90), flat(330).slice(1), flat(280)), ref), null);
});
test('reference table: supply adds up to USGS consumption', () => {
  for (const y of silverReference().usa) near(y.mine + y.scrap + y.imports - y.exports, y.consumption, 60);
});

test('view: null before the first refresh; the page never gets retired sources or error text', () => {
  const db = openDb(':memory:'), ctx = { db } as unknown as Ctx;
  assert.equal(silverView(ctx), null);
  db.kvSet('silver:sources', { spot: { at: 'x', ok: true }, usgs: { at: 'x', ok: false, error: 'secret path' }, london: { at: 'x', ok: true }, comex: { at: 'x', ok: true } });
  db.raw.prepare('INSERT INTO silver_series (series, day, value) VALUES (?, ?, ?)').run('london', '2026-11-30', 899.973);
  const v = silverView(ctx)!;
  assert.equal(v.balance, null);
  assert.deepEqual(Object.keys(v.sources), ['spot', 'usgs']);
  assert.ok(!/899\.9|secret/.test(JSON.stringify(v)));
});

test('price history: finished weekdays only', () => {
  const r = (day: string, avg_price: string) => ({ day: `${day} 00:00:00`, avg_price });
  assert.deepEqual(parseHistory([r('2026-12-25', '42.5'), r('2026-12-26', '42.6'), r('2026-12-27', '42.6'), r('2026-12-28', '0'), r('2026-12-29', '41.9'), r('2026-12-30', '40.9')], '2026-12-30'), [{ d: '2026-12-25', v: 42.5 }, { d: '2026-12-29', v: 41.9 }]);
});

// A repeatable random walk: normal steps from a small seeded generator.
const walk = (n: number, sd: (i: number) => number) => {
  let s = 7, v = Math.log(30); const u = () => (s = (s * 16807) % 2147483647) / 2147483647;
  return Array.from({ length: n }, (_, i) => { v += sd(i) * Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u()); return { d: String(i), v: Math.exp(v) }; });
};
test('price outlook: no change in the middle, 8-in-10 range, wider after volatile weeks, no peeking', () => {
  const p = walk(4000, () => 0.01), o = priceOutlook(p, 22, 'x')!;
  near(o.mid, p.at(-1)!.v, 1e-9); assert.ok(o.lo < o.mid && o.hi > o.mid); assert.equal(o.tests, 120);
  assert.ok(o.held! > 0.7 && o.held! < 0.9, `held ${o.held}`);
  near(Math.log(o.hi / o.lo), 2 * 1.2816 * 0.01 * Math.sqrt(22), 0.03);
  const wild = priceOutlook(walk(4000, (i) => (i > 3900 ? 0.03 : 0.01)), 22, 'x')!;
  assert.ok(Math.log(wild.hi / wild.lo) > 1.5 * Math.log(o.hi / o.lo));
  assert.equal(priceOutlook(p.slice(0, 300), 22, 'x'), null);
});
test('flow and level outlooks: average or last value, never below zero, null when too short', () => {
  const p = [100, 120, 90, 110, 95, 105, 10, 200, 5, 60].map((v, i) => ({ d: String(i), v }));
  const f = flowOutlook(p, 'x')!;
  near(f.mid, (200 + 5 + 60) / 3, 1e-9); assert.equal(f.lo, 0); assert.equal(f.held, null);
  const l = levelOutlook(p, 1, 'x')!;
  assert.equal(l.mid, 60); near(l.hi - 60, 60 - l.lo, 1e-9);
  assert.equal(flowOutlook(p.slice(0, 7), 'x'), null);
});
