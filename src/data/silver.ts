/**
 * SILVER: price, US supply flows, fund holdings and futures positioning (display only: no alerts, no scores, not a
 * trading signal). It is shown on the public page, so only sources that allow that are used:
 *
 *   spot     gold-api.com: its terms permit commercial use. We keep one price a day to build our own history.
 *   USGS     monthly silver survey (mine production, imports, exports) and config/silver.json (yearly): US public domain
 *   SEC      ounces held by the largest silver fund, SLV, from its quarterly filings
 *   CFTC     Commitments of Traders, weekly: US public domain
 *   LBMA     London vaults, PRIVATE PAGE ONLY: LBMA states no terms for republishing this table
 *
 * Summarized by hand and linked in config/silver.json, but never copied or fetched (Dec 2026), because public or commercial use needs a licence: CME's stock files (automated access
 * is also forbidden), The Vault Report, Shanghai Futures Exchange, World Silver Survey / Metals Focus, Yahoo prices.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from '../config.ts';
import type { Ctx } from '../context.ts';
import type { DB } from '../db.ts';
import { getBytes, getJson, getText } from '../lib/http.ts';
import { unzip } from '../lib/zip.ts';

export const OZ_PER_KG = 32.1507465;
/** Metric tons to million troy ounces. */
export const tonsToMoz = (t: number) => (t * 1000 * OZ_PER_KG) / 1e6;
const DAY = 86_400_000, H = 3_600_000;
const USGS = 'https://www.usgs.gov/centers/national-minerals-information-center/silver-statistics-and-information';
const LBMA = 'https://www.lbma.org.uk/prices-and-data/london-vault-data';
const SLV = 'https://data.sec.gov/api/xbrl/companyfacts/CIK0001330568.json';
const COT = 'https://publicreporting.cftc.gov/resource/72hh-3qpy.json?cftc_contract_market_code=084691&$select=report_date_as_yyyy_mm_dd,open_interest_all,m_money_positions_long_all,m_money_positions_short_all,prod_merc_positions_short&$order=report_date_as_yyyy_mm_dd%20DESC&$limit=60';

export interface Point { d: string; v: number }
export const monthEnd = (ym: string) => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };

// ── parsers ────────────────────────────────────────────────────────────────────────────────────────────────────
type Row = Record<string, string>; // column letter → text
/** Every worksheet of an .xlsx as rows of cell text (enough for these two small workbooks). */
export function sheets(xlsx: Uint8Array): Row[][] {
  const files = unzip(xlsx), text = (n: string) => new TextDecoder().decode(files.get(n) ?? new Uint8Array());
  const strings = [...text('xl/sharedStrings.xml').matchAll(/<si>(.*?)<\/si>/gs)].map((m) => [...m[1].matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((t) => t[1]).join(''));
  return [...files.keys()].filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).map((n) =>
    [...text(n).matchAll(/<row [^>]*>(.*?)<\/row>/gs)].map((row) => Object.fromEntries([...row[1].matchAll(/<c r="([A-Z]+)\d+"([^>/]*)>.*?<v>([^<]*)<\/v><\/c>/gs)]
      .map((m) => [m[1], (/\bt="s"/.test(m[2]) ? strings[Number(m[3])] ?? '' : m[3]).trim()]))));
}

/** Month-end London silver (million oz). Column A is "YYYY-MM" text or an Excel date; C is silver in thousand oz. */
export function parseLbma(xlsx: Uint8Array): Point[] {
  const rows = sheets(xlsx)[0] ?? [], out: Point[] = [];
  if (!rows.some((r) => r.C === 'Silver')) throw new Error('LBMA workbook layout changed');
  for (const r of rows) {
    const ym = /^\d{4}-\d{2}$/.test(r.A ?? '') ? r.A : /^\d{5}$/.test(r.A ?? '') ? new Date((Number(r.A) - 25_569) * DAY).toISOString().slice(0, 7) : null;
    if (ym && Number(r.C) > 0) out.push({ d: monthEnd(ym), v: Number(r.C) / 1000 });
  }
  return out.sort((a, b) => a.d.localeCompare(b.d));
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export interface UsgsMonth { mine: Point[]; imports: Point[]; exports: Point[] }
/**
 * One USGS monthly silver workbook (`survey` = its month, YYYY-MM), in metric tons per month. Each table lists some earlier
 * months on one line each; in the trade tables the survey's own month is broken down by country and closes with "Total".
 * The files are edited by hand (one heads its 2026 months "2030"), so years are not read: months run in order up to the
 * survey month, and the year follows from that.
 */
export function parseUsgs(xlsx: Uint8Array, survey: string): UsgsMonth {
  const all = sheets(xlsx);
  const read = (title: RegExp): Point[] => {
    const rows = all.find((s) => title.test(s[0]?.A ?? '')), head = rows?.slice(0, 6) ?? [];
    const col = head.flatMap((r) => Object.entries(r)).find(([c, v]) => c !== 'A' && /^Total$/i.test(v))?.[0];
    if (!rows || !col) throw new Error(`USGS workbook layout changed (${title.source})`);
    if (!head.some((r) => /kilograms/i.test(Object.values(r).join(' ')))) throw new Error('USGS workbook: unit is not kilograms');
    const found: Array<{ m: number; kg: number }> = [];
    let open = -1; // the month whose countries are being listed
    for (const r of rows) {
      const a = r.A ?? '', m = MONTHS.indexOf(a.replace(/[\s\d,:]+$/, '')), v = r[col], kg = Number(v);
      if (m >= 0 && v === undefined) { open = m; continue; }
      const month = m >= 0 ? m : /^Total$/i.test(a) ? open : -1;
      if (month >= 0 && v !== undefined && Number.isFinite(kg)) { found.push({ m: month + 1, kg }); open = -1; }
    }
    const out: Point[] = [];
    let [y, limit] = survey.split('-').map(Number); // walk back from the survey month
    for (const x of found.reverse()) {
      if (x.m > limit) y--;
      out.push({ d: monthEnd(`${y}-${String(x.m).padStart(2, '0')}`), v: x.kg / 1000 });
      limit = x.m - 1;
    }
    if (!out.length) throw new Error(`USGS workbook: no months (${title.source})`);
    return out.reverse();
  };
  return { mine: read(/^Table \d+\. Mine production/i), imports: read(/^Table \d+\. U\.S\. imports of silver\./i), exports: read(/^Table \d+\. U\.S\. exports of silver\./i) };
}
export const surveyMonth = (url: string) => { const m = /mis-(\d{4})(\d{2})/.exec(url)!; return `${m[1]}-${m[2]}`; };
/** Links to the monthly workbooks from `since` (YYYY-MM) on, oldest first. File names vary: -silve, -silver, -silve_0. */
export function usgsLinks(html: string, since: string): string[] {
  return [...new Set([...html.matchAll(/href="(https:\/\/[^"]*\/mis-\d{6}-silver?(?:_\d+)?\.xlsx)"/g)].map((m) => m[1]))].filter((u) => surveyMonth(u) >= since).sort((a, b) => surveyMonth(a).localeCompare(surveyMonth(b)));
}

interface Fact { end: string; val: number; filed: string }
/** Million ounces held by SLV at each quarter end; a later filing replaces an earlier one. */
export function parseSlv(j: { facts?: Record<string, Record<string, { units: Record<string, Fact[]> }>> }): Point[] {
  const best = new Map<string, Fact>();
  for (const rows of Object.values(j.facts?.['us-gaap']?.InvestmentOwnedBalanceOtherMeasure?.units ?? {}))
    for (const f of rows) if (f.val > 1e8 && f.val < 2e9 && f.filed >= (best.get(f.end)?.filed ?? '')) best.set(f.end, f);
  return [...best.values()].map((f) => ({ d: f.end, v: f.val / 1e6 })).sort((a, b) => a.d.localeCompare(b.d));
}

// ── storage ────────────────────────────────────────────────────────────────────────────────────────────────────
function put(db: DB, series: string, points: Point[]) {
  const ins = db.raw.prepare('INSERT INTO silver_series (series, day, value) VALUES (?, ?, ?) ON CONFLICT(series, day) DO UPDATE SET value = excluded.value');
  for (const p of points) if (Number.isFinite(p.v)) ins.run(series, p.d, p.v);
}
const get = (db: DB, series: string): Point[] => db.raw.prepare('SELECT day d, value v FROM silver_series WHERE series = ? ORDER BY day').all(series) as unknown as Point[];

// ── refresh ────────────────────────────────────────────────────────────────────────────────────────────────────
const SOURCES: Array<{ key: string; everyMs: number; run: (ctx: Ctx) => Promise<void> }> = [
  { key: 'spot', everyMs: 5 * 60_000, run: async ({ db }) => {
    const j = await getJson<{ price?: number; updatedAt?: string }>('https://api.gold-api.com/price/XAG', { retries: 1 });
    const price = Number(j.price), at = j.updatedAt ?? new Date().toISOString();
    if (!(price > 0)) throw new Error('no price');
    db.kvSet('silver:spot', { price, at });
    put(db, 'spot', [{ d: at.slice(0, 10), v: price }]); // the day's last reading stays
  } },
  { key: 'usgs', everyMs: 24 * H, run: async ({ db, log }) => {
    const done = new Set(db.kvGet<string[]>('silver:usgs') ?? []);
    const links = usgsLinks(await getText(USGS, { retries: 1 }), '2025-01');
    if (!links.length) throw new Error('no monthly workbooks found');
    // Oldest first, so revised months end up as last published. Each month is in about three files, so one that cannot be
    // read is only noted, unless it is the newest.
    for (const u of links) if (!done.has(u)) {
      const survey = surveyMonth(u);
      try {
        const m = parseUsgs(await getBytes(u, { retries: 1 }), survey);
        put(db, 'us_mine', m.mine); put(db, 'us_imports', m.imports); put(db, 'us_exports', m.exports);
      } catch (e) {
        if (u === links.at(-1) || !/^USGS workbook/.test((e as Error).message)) throw e;
        log(`silver: skipped the USGS file for ${survey}: ${(e as Error).message}`);
      }
      done.add(u); db.kvSet('silver:usgs', [...done]);
    }
  } },
  { key: 'slv', everyMs: 24 * H, run: async ({ db, secrets }) => {
    if (!secrets.secUserAgent) throw new Error('SEC_USER_AGENT is not set');
    const points = parseSlv(await getJson(SLV, { retries: 1, userAgent: secrets.secUserAgent }));
    if (!points.length) throw new Error('no ounces in the SLV filings');
    put(db, 'slv_oz', points);
  } },
  { key: 'futures', everyMs: 12 * H, run: async ({ db }) => {
    const rows = await getJson<Array<Record<string, string>>>(COT, { retries: 1 });
    if (!rows.length) throw new Error('no CFTC rows');
    const s = (f: (r: Record<string, string>) => number) => rows.map((r) => ({ d: r.report_date_as_yyyy_mm_dd.slice(0, 10), v: f(r) }));
    put(db, 'oi', s((r) => Number(r.open_interest_all)));
    put(db, 'mm_net', s((r) => Number(r.m_money_positions_long_all) - Number(r.m_money_positions_short_all)));
    put(db, 'producer_short', s((r) => Number(r.prod_merc_positions_short)));
  } },
  { key: 'london', everyMs: 24 * H, run: async ({ db }) => {
    const link = /href="(https:\/\/cdn\.lbma\.org\.uk\/downloads\/[^"]*Vault-Holdings[^"]*\.xlsx)"/i.exec(await getText(LBMA, { retries: 1 }))?.[1];
    if (!link) throw new Error('vault workbook link not found');
    put(db, 'london', parseLbma(await getBytes(link, { retries: 1 })));
  } },
];

interface SourceStatus { at: string; ok: boolean; error?: string }
type Statuses = Record<string, SourceStatus>;
/** Refresh the sources that are due (a failed one is retried after an hour at most). One failing never stops the others. */
export async function refreshSilver(ctx: Ctx, force = false): Promise<Statuses> {
  // Series kept by the first version, from sources that need a licence (see the header).
  ctx.db.raw.exec("DELETE FROM silver_series WHERE series IN ('comex_reg', 'comex_total', 'slv_shares', 'shanghai', 'price')");
  const read = (): Statuses => { const all = ctx.db.kvGet<Statuses>('silver:sources') ?? {}; return Object.fromEntries(SOURCES.filter((s) => all[s.key]).map((s) => [s.key, all[s.key]])); };
  await Promise.all(SOURCES.map(async (s) => {
    const last = read()[s.key];
    if (!force && last && Date.now() - Date.parse(last.at) < (last.ok ? s.everyMs : Math.min(s.everyMs, H))) return;
    let st: SourceStatus;
    try { await s.run(ctx); st = { at: new Date().toISOString(), ok: true }; }
    catch (e) { st = { at: new Date().toISOString(), ok: false, error: (e as Error).message.slice(0, 160) }; if (last?.ok !== false) ctx.log(`silver: ${s.key} failed: ${st.error}`); }
    ctx.db.kvSet('silver:sources', { ...read(), [s.key]: st }); // no await between read and write
  }));
  return read();
}

// ── model ──────────────────────────────────────────────────────────────────────────────────────────────────────
interface UsYear { year: number; mine: number; scrap: number; imports: number; exports: number; consumption: number; comexYearEnd: number }
interface Reference { usa: UsYear[]; netImportReliancePct: number; worldMine: { year: number; total: number; rows: Array<[string, number]> }; factors: unknown[]; reports: Array<{ title: string; asOf: string; lean: string; text: string; links: Array<[string, string]> }> }
let reference: Reference | null = null;
export const silverReference = (): Reference => (reference ??= JSON.parse(readFileSync(resolve(ROOT, 'config/silver.json'), 'utf8')) as Reference);

export interface UsFlow { d: string; mine: number; imports: number; exports: number }
/** Months for which mine output, imports and exports are all known (tons). */
export function usFlows(mine: Point[], imports: Point[], exports: Point[]): UsFlow[] {
  const im = new Map(imports.map((p) => [p.d, p.v])), ex = new Map(exports.map((p) => [p.d, p.v]));
  return mine.filter((p) => im.has(p.d) && ex.has(p.d)).map((p) => ({ d: p.d, mine: p.v, imports: im.get(p.d)!, exports: ex.get(p.d)! }));
}
/**
 * Yearly pace of US supply against ordinary use, in tons. Pace = the last `months` months scaled to 12, plus recycling.
 * Ordinary use = average USGS apparent consumption before 2025, the year metal was stockpiled in the US.
 */
export function usBalance(flows: UsFlow[], ref: Reference, months = 6) {
  const last = flows.slice(-months);
  if (last.length < months) return null;
  const pace = (k: 'mine' | 'imports' | 'exports') => Math.round((last.reduce((a, f) => a + f[k], 0) / months) * 12);
  const normal = ref.usa.filter((y) => y.year < 2025), use = Math.round(normal.reduce((a, y) => a + y.consumption, 0) / normal.length);
  const scrap = ref.usa.at(-1)!.scrap, mine = pace('mine'), imports = pace('imports'), exports = pace('exports');
  return { from: last[0].d, to: last.at(-1)!.d, months, mine, scrap, imports, exports, use, balance: mine + scrap + imports - exports - use };
}

/** Everything the dashboard panel draws, or null before the first refresh. The public page gets no LBMA figures. */
export function silverView(ctx: Ctx, isPublic = false) {
  const { db } = ctx, all = db.kvGet<Statuses>('silver:sources');
  if (!all) return null;
  const keys = SOURCES.map((s) => s.key).filter((k) => all[k] && !(isPublic && k === 'london'));
  const ref = silverReference(), S = (k: string) => get(db, k), last = (p: Point[]) => p.at(-1) ?? null, pct = (p: Point[]) => (p.length > 1 ? Math.round((p.at(-1)!.v / p.at(-2)!.v - 1) * 1000) / 10 : null);
  const slv = S('slv_oz').filter((p) => p.d >= '2016'), london = isPublic ? [] : S('london'), flows = usFlows(S('us_mine'), S('us_imports'), S('us_exports'));
  return {
    sources: Object.fromEntries(keys.map((k) => [k, { at: all[k].at, ok: all[k].ok, ...(isPublic ? {} : { error: all[k].error }) }])),
    spot: db.kvGet<{ price: number; at: string }>('silver:spot'), spotDays: S('spot'),
    flows, balance: usBalance(flows, ref),
    slv: { latest: last(slv), changePct: pct(slv), series: slv },
    futures: { openInterest: last(S('oi')), managedNet: S('mm_net'), producerShort: last(S('producer_short')) },
    london: london.length ? { latest: last(london), changePct: pct(london), series: london } : null,
    reference: ref,
  };
}
