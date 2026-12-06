/**
 * FDA EARLY SIGNAL — newly public 510(k) / De Novo clearances for listed companies, before the market notices.
 *
 * Source: FDA's own 510(k) download (accessdata.fda.gov pmnlstmn.zip: decisions of the last ~2 months, republished
 * weekly; fresher than openFDA and includes De Novo). We check its Last-Modified hourly and download only when it
 * changes, so "first seen" is within about an hour of FDA publishing the record. The very first download is a
 * BASELINE: everything in it is already public, so nothing from it becomes a signal (no look-ahead).
 *
 * For each NEW record from a listed company:
 *   company match   SEC company list; config fda.applicantMap = verified (parent/subsidiary); exact legal name;
 *                   otherwise a first-word match that is flagged "verify" and scored lower
 *   significance    gpt-6-luna: new product / new indication / modification / line extension, 0–10, brand name
 *   prior records   same applicant + product code in the last 3 years (repeat clearances are usually iterations)
 *   disclosure      SEC full-text search (8-K, filings) and Google News RSS for FDA-clearance wording after decision
 *   price / volume  move since the day before the decision, volume spike, 20-day dollar volume (Alpaca or Yahoo)
 *   size / cash     market cap and cash runway from SEC XBRL company facts (dilution risk if runway < 12 months)
 * Then a signal (source 'fda') is scored like any other and paper-traded (see fdaPaper.ts). UNVALIDATED strategy.
 */
import type { Ctx } from '../context.ts';
import type { Signal } from '../types.ts';
import { getBytes, getJson, getText, httpFetch } from '../lib/http.ts';
import { unzip } from '../lib/zip.ts';
import { dailyHistory, type Bar } from '../data/prices.ts';
import { openPaperTrades, updatePaperTrades } from './fdaPaper.ts';

const PMN_URL = 'https://www.accessdata.fda.gov/premarket/ftparea/pmnlstmn.zip';
const DAY = 86_400_000;

export interface FdaRecord {
  k: string; applicant: string; device: string; decisionDate: string; received: string; decision: string;
  type: string; productCode: string; panel: string; country: string; thirdParty: boolean;
}

const usDateToIso = (d: string) => { const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(d.trim()); return m ? `${m[3]}-${m[1]}-${m[2]}` : ''; };

/** Pure: parse the pipe-delimited PMN file (latin-1). */
export function parsePmn(text: string): FdaRecord[] {
  const lines = text.split(/\r?\n/).filter(Boolean);
  const head = lines.shift()?.split('|') ?? [];
  const col = (name: string) => head.indexOf(name);
  const c = { k: col('KNUMBER'), a: col('APPLICANT'), dev: col('DEVICENAME'), dd: col('DECISIONDATE'), dr: col('DATERECEIVED'), dec: col('DECISION'), t: col('TYPE'), pc: col('PRODUCTCODE'), p: col('REVIEWADVISECOMM'), cc: col('COUNTRY_CODE'), tp: col('THIRDPARTY') };
  return lines.map((l) => l.split('|')).filter((f) => f[c.k]).map((f) => ({
    k: f[c.k].trim(), applicant: f[c.a].trim(), device: f[c.dev].replace(/[\x80-\x9f]/g, '').trim(), decisionDate: usDateToIso(f[c.dd]), received: usDateToIso(f[c.dr]),
    decision: f[c.dec].trim(), type: f[c.t].trim() || (f[c.k].startsWith('DEN') ? 'De Novo' : ''), productCode: f[c.pc].trim(), panel: f[c.p].trim(), country: f[c.cc].trim(), thirdParty: f[c.tp] === 'Y',
  }));
}

// ── company matching ─────────────────────────────────────────────────────────────────────────────
const SUFFIX = /\b(inc|incorporated|corp|corporation|co|company|llc|l\.l\.c|ltd|limited|plc|sa|s\.a|ag|se|nv|n\.v|bv|gmbh|kg|holdings?|group|the|usa|us|intl|international)\b/g;
export const normalizeCo = (n: string) => n.toLowerCase().replace(/[®™©]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').replace(SUFFIX, ' ').replace(/\s+/g, ' ').trim();
const GENERIC = new Set(['medical', 'health', 'healthcare', 'bio', 'biomedical', 'surgical', 'systems', 'system', 'technologies', 'technology', 'devices', 'device', 'diagnostics', 'life', 'sciences', 'science', 'global', 'american', 'united', 'national', 'general', 'advanced', 'precision', 'innovative', 'dental', 'orthopedics', 'imaging', 'labs', 'laboratories', 'pharma', 'therapeutics', 'instruments', 'products', 'solutions', 'new', 'first', 'one', 'care', 'vision', 'spine']);

/** Place names that start many unrelated company names (mostly Chinese manufacturers). */
const PLACES = new Set(['jiangsu', 'zhejiang', 'guangdong', 'sichuan', 'shandong', 'hubei', 'hunan', 'henan', 'fujian', 'anhui', 'hebei', 'liaoning', 'shaanxi', 'jiangxi', 'yunnan', 'hangzhou', 'shenzhen', 'shanghai', 'beijing', 'guangzhou', 'suzhou', 'ningbo', 'foshan', 'wuhan', 'changzhou', 'xiamen', 'tianjin', 'qingdao', 'nanjing', 'chengdu', 'dongguan', 'zhuhai', 'wuxi', 'changsha', 'hefei', 'jinan', 'shenyang', 'dalian', 'taizhou', 'wenzhou', 'zhengzhou', 'xian', 'kunshan', 'yangzhou', 'nantong', 'taiwan', 'taipei', 'korea', 'seoul', 'tokyo', 'osaka', 'india', 'mumbai', 'europe', 'european', 'nordic', 'pacific', 'atlantic', 'western', 'eastern', 'northern', 'southern', 'quality', 'marine', 'premier', 'standard', 'royal']);
export interface Listed { ticker: string; cik: number; title: string }
export interface Match extends Listed { confidence: 'verified' | 'exact' | 'name' }

/** Normalized-name index over the SEC list (built once per list; matching 500 applicants stays fast). */
const indexCache = new WeakMap<Listed[], { byNorm: Map<string, Listed>; byFirst: Map<string, Listed[]> }>();
function listedIndex(listed: Listed[]) {
  let ix = indexCache.get(listed);
  if (!ix) {
    ix = { byNorm: new Map(), byFirst: new Map() };
    for (const l of listed) {
      const n = normalizeCo(l.title);
      if (!ix.byNorm.has(n)) ix.byNorm.set(n, l);
      const f = n.split(' ')[0];
      ix.byFirst.set(f, [...(ix.byFirst.get(f) ?? []), l]);
    }
    indexCache.set(listed, ix);
  }
  return ix;
}

/** Pure: applicant → listed company. Config map wins; then exact normalized legal name; then a distinctive first word. */
export function matchApplicant(applicant: string, listed: Listed[], map: Record<string, string>): Match | null {
  const norm = normalizeCo(applicant);
  for (const [k, t] of Object.entries(map)) {
    if (normalizeCo(k) === norm || norm.startsWith(normalizeCo(k) + ' ')) { const l = listed.find((x) => x.ticker === t.toUpperCase()); return l ? { ...l, confidence: 'verified' } : { ticker: t.toUpperCase(), cik: 0, title: k, confidence: 'verified' }; }
  }
  const ix = listedIndex(listed);
  const exact = ix.byNorm.get(norm);
  if (exact) return { ...exact, confidence: 'exact' };
  const words = norm.split(' '), first = words[0];
  if (!first || first.length < 5 || GENERIC.has(first) || PLACES.has(first)) return null;
  const cands = ix.byFirst.get(first) ?? [];
  if (cands.length !== 1) return null; // ambiguous first word: no match
  // When both names go on with a distinctive second word, it must agree too ("Quality Electrodynamics" is not "Quality Industrial").
  const second = (ws: string[]) => ws.slice(1).find((w) => !GENERIC.has(w) && w.length > 2);
  const a = second(words), b = second(normalizeCo(cands[0].title).split(' '));
  return a && b && a !== b ? null : { ...cands[0], confidence: 'name' };
}

/** SEC industry codes for medical devices and diagnostics; a name-only match must be one of these. */
export const DEVICE_SIC = new Set(['3841', '3842', '3843', '3844', '3845', '3851', '3826', '2835', '2836', '5047', '8071']);
/** A name-only match counts only if SEC files the company under a device/diagnostics industry code. */
export async function confirmMatch(ctx: Ctx, m: Match | null): Promise<Match | null> {
  if (!m || m.confidence !== 'name') return m;
  const sic = m.cik ? await ctx.sec.sicFor(m.cik) : null;
  return sic && DEVICE_SIC.has(String(sic.sic)) ? m : null;
}

async function listedCompanies(ctx: Ctx): Promise<Listed[]> {
  const cached = ctx.db.kvGet<Listed[]>('sec:listed', 7 * DAY);
  if (cached) return cached;
  const raw = await getJson<Record<string, { cik_str: number; ticker: string; title: string }>>('https://www.sec.gov/files/company_tickers.json', { userAgent: ctx.secrets.secUserAgent });
  const seen = new Set<number>(), out: Listed[] = [];
  for (const r of Object.values(raw)) if (!seen.has(r.cik_str)) { seen.add(r.cik_str); out.push({ ticker: r.ticker.toUpperCase(), cik: r.cik_str, title: r.title }); } // first ticker per CIK = primary class
  ctx.db.kvSet('sec:listed', out);
  return out;
}

// ── enrichment ───────────────────────────────────────────────────────────────────────────────────
async function productInfo(ctx: Ctx, code: string): Promise<{ name: string; specialty: string; deviceClass: string } | null> {
  const key = `fda:pc:${code}`;
  const hit = ctx.db.kvGet<{ name: string; specialty: string; deviceClass: string }>(key, 90 * DAY);
  if (hit) return hit;
  try {
    const j = await getJson<any>(`https://api.fda.gov/device/classification.json?search=product_code:${encodeURIComponent(code)}&limit=1`, { retries: 1 });
    const r = j?.results?.[0];
    const v = r ? { name: r.device_name ?? '', specialty: r.medical_specialty_description ?? '', deviceClass: r.device_class ?? '' } : null;
    if (v) ctx.db.kvSet(key, v);
    return v;
  } catch { return null; }
}

async function priorClearances(applicant: string, productCode: string, before: string): Promise<number> {
  const from = new Date(Date.parse(before) - 3 * 365 * DAY).toISOString().slice(0, 10).replace(/-/g, '');
  const to = new Date(Date.parse(before) - DAY).toISOString().slice(0, 10).replace(/-/g, '');
  const firstWord = normalizeCo(applicant).split(' ')[0];
  try {
    const j = await getJson<any>(`https://api.fda.gov/device/510k.json?search=product_code:${encodeURIComponent(productCode)}+AND+applicant:${encodeURIComponent(firstWord)}+AND+decision_date:[${from}+TO+${to}]&limit=1`, { retries: 1 });
    return j?.meta?.results?.total ?? 0;
  } catch { return 0; } // openFDA answers 404 for "no matches"
}

export interface CompanyFacts { shares: number | null; cash: number | null; annualOpCashFlow: number | null; asOf: string | null }
async function companyFacts(ctx: Ctx, cik: number): Promise<CompanyFacts> {
  const key = `sec:facts:${cik}`;
  const hit = ctx.db.kvGet<CompanyFacts>(key, 7 * DAY);
  if (hit) return hit;
  const out: CompanyFacts = { shares: null, cash: null, annualOpCashFlow: null, asOf: null };
  try {
    const j = await getJson<any>(`https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10, '0')}.json`, { userAgent: ctx.secrets.secUserAgent, retries: 1 });
    const latest = (units: any[] | undefined, pred: (u: any) => boolean = () => true) => (units ?? []).filter(pred).sort((a, b) => String(a.end).localeCompare(String(b.end))).at(-1);
    const sh = latest(j?.facts?.dei?.EntityCommonStockSharesOutstanding?.units?.shares);
    const cash = latest(j?.facts?.['us-gaap']?.CashAndCashEquivalentsAtCarryingValue?.units?.USD) ?? latest(j?.facts?.['us-gaap']?.CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents?.units?.USD);
    const ocf = latest(j?.facts?.['us-gaap']?.NetCashProvidedByUsedInOperatingActivities?.units?.USD, (u) => u.fp === 'FY' && /10-K/.test(u.form ?? ''));
    Object.assign(out, { shares: sh?.val ?? null, cash: cash?.val ?? null, annualOpCashFlow: ocf?.val ?? null, asOf: cash?.end ?? null });
  } catch { /* foreign filers (20-F/IFRS) or no XBRL: unknown */ }
  ctx.db.kvSet(key, out);
  return out;
}

/** Pure: months of cash at the last fiscal year's operating burn (null = not burning or unknown). */
export const runwayMonths = (f: CompanyFacts) => (f.cash !== null && f.annualOpCashFlow !== null && f.annualOpCashFlow < 0 ? Math.round((f.cash / (-f.annualOpCashFlow / 12)) * 10) / 10 : null);

export interface Reaction { closeBefore: number | null; last: number | null; movePct: number | null; benchMovePct: number | null; excessPct: number | null; thresholdPct: number | null; volumeSpike: number | null; advUsd: number | null }
/**
 * Pure: price/volume reaction since the decision. The move counts as abnormal beyond 1 sigma sqrt(n), kept within [minPct, 4 x minPct]:
 * excess over the benchmark (medical-device ETF) vs the stock's own daily volatility over the 20 days before.
 */
export function reaction(bars: Bar[], decisionDate: string, bench: Bar[] = [], minPct = 2): Reaction {
  const before = bars.filter((b) => b.date < decisionDate), after = bars.filter((b) => b.date >= decisionDate);
  const base = before.slice(-21), last = bars.at(-1)?.close ?? null, closeBefore = before.at(-1)?.close ?? null;
  const vols = base.slice(-20), avgVol = vols.length ? vols.reduce((a, b) => a + (b.volume ?? 0), 0) / vols.length : 0;
  const maxVolAfter = Math.max(0, ...after.map((b) => b.volume ?? 0));
  const rets = base.slice(1).map((b, i) => Math.log(b.close / base[i].close));
  const mean = rets.reduce((a, b) => a + b, 0) / (rets.length || 1);
  const sigma = rets.length > 5 ? Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1)) : null;
  const movePct = closeBefore && last ? Math.round((last / closeBefore - 1) * 1000) / 10 : null;
  const bBefore = bench.filter((b) => b.date < decisionDate).at(-1)?.close, bLast = bench.at(-1)?.close;
  const benchMovePct = bBefore && bLast ? Math.round((bLast / bBefore - 1) * 1000) / 10 : null;
  const excessPct = movePct === null ? null : Math.round((movePct - (benchMovePct ?? 0)) * 10) / 10;
  const thresholdPct = sigma === null ? minPct : Math.round(Math.min(4 * minPct, Math.max(minPct, 100 * sigma * Math.sqrt(Math.max(1, after.length)))) * 10) / 10; // 1 sigma sqrt(n), within [min, 4x min]
  return {
    closeBefore, last, movePct, benchMovePct, excessPct, thresholdPct,
    volumeSpike: avgVol > 0 && after.length ? Math.round((maxVolAfter / avgVol) * 10) / 10 : null,
    advUsd: vols.length && vols.some((b) => b.volume) ? Math.round(vols.reduce((a, b) => a + (b.volume ?? 0) * b.close, 0) / vols.length) : null,
  };
}

export interface Disclosure { found: boolean; edgar: Array<{ form: string; date: string; url: string }>; news: Array<{ title: string; date: string; link: string }> }
/** Pure: a headline names the company (first distinctive word) or the product brand. */
export function namesIssuer(title: string, company: string, brand: string): boolean {
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const words = [normalizeCo(company).split(' ')[0], (brand || '').split(' ')[0]].filter((w) => w && w.length >= 4 && !GENERIC.has(w.toLowerCase()));
  return words.some((w) => new RegExp(`\\b${esc(w)}`, 'i').test(title));
}
const CLEARANCE_WORDS = /\b(fda|510\s*\(?k\)?|de novo|clearance|cleared|clears|authori[sz]ation|authori[sz]ed)\b/i;

/** Was this clearance already announced? 8-K/filings naming the brand since the decision, or clearance news. */
async function disclosure(ctx: Ctx, rec: FdaRecord, m: Match, brand: string): Promise<Disclosure> {
  const since = new Date(Date.parse(rec.decisionDate) - 2 * DAY).toISOString().slice(0, 10);
  const out: Disclosure = { found: false, edgar: [], news: [] };
  if (ctx.secrets.secUserAgent && m.cik && brand) {
    try {
      const j = await getJson<any>(`https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(`"${brand}"`)}&ciks=${String(m.cik).padStart(10, '0')}&dateRange=custom&startdt=${since}&enddt=${new Date().toISOString().slice(0, 10)}`, { userAgent: ctx.secrets.secUserAgent, retries: 1 });
      for (const h of (j?.hits?.hits ?? []).slice(0, 5)) {
        const [adsh, file] = String(h._id).split(':');
        out.edgar.push({ form: h._source?.form ?? '', date: h._source?.file_date ?? '', url: `https://www.sec.gov/Archives/edgar/data/${m.cik}/${adsh.replace(/-/g, '')}/${file}` });
      }
    } catch { /* full-text search down: rely on news */ }
  }
  try {
    const name = m.title.replace(/,?\s+(Inc\.?|Corp\.?|Corporation|Holdings?,?.*|Ltd\.?|plc)$/i, '').trim();
    const rss = await getText(`https://news.google.com/rss/search?q=${encodeURIComponent(`"${name}" FDA when:30d`)}&hl=en-US&gl=US&ceid=US:en`, { retries: 1 });
    for (const it of rss.matchAll(/<item>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<link>([\s\S]*?)<\/link>[\s\S]*?<pubDate>([\s\S]*?)<\/pubDate>/g)) {
      const title = it[1].replace(/<!\[CDATA\[|\]\]>/g, ''), date = new Date(it[3]).toISOString().slice(0, 10);
      if (date >= since && CLEARANCE_WORDS.test(title) && namesIssuer(title, name, brand)) out.news.push({ title, date, link: it[2] });
    }
  } catch { /* news unavailable */ }
  out.found = out.edgar.some((e) => /^(8-K|6-K|425)/.test(e.form)) || out.news.length > 0;
  return out;
}

export interface Significance { score: number; kind: 'new product' | 'new indication' | 'modification' | 'line extension' | 'accessory' | 'other'; brand: string; reason: string }
async function significance(ctx: Ctx, rec: FdaRecord, m: Match, product: { name: string; specialty: string; deviceClass: string } | null, prior: number): Promise<Significance> {
  const fallback: Significance = { score: rec.type === 'De Novo' ? 6 : rec.type === 'Special' ? 1 : prior > 0 ? 2 : 4, kind: rec.type === 'Special' ? 'modification' : rec.type === 'De Novo' ? 'new product' : 'other', brand: rec.device.split(/[(,]| System| Device/)[0].split(' ').slice(0, 3).join(' ').trim(), reason: 'rule-based (LLM unavailable)' };
  if (!ctx.llm.available) return fallback;
  try {
    const r = await ctx.llm.json<Partial<Significance>>(
      'You judge the COMMERCIAL significance of a US FDA medical-device clearance for the listed company that owns the applicant. ' +
      'Return JSON {"score":0-10,"kind":"new product|new indication|modification|line extension|accessory|other","brand":"short product brand as a press release would name it","reason":"one sentence"}. ' +
      '10 = an entirely new revenue-generating product or market for a small company; 0 = routine. Special 510(k)s modify the company\'s own cleared device and are usually routine; ' +
      'De Novo = a novel device type. Repeat clearances in the same product code are usually iterations. Weigh the clearance against the company\'s size: a big company barely notices one clearance.',
      JSON.stringify({ applicant: rec.applicant, listedCompany: `${m.title} (${m.ticker})`, device: rec.device, clearanceType: rec.type, decision: rec.decision, productCode: rec.productCode, productCodeName: product?.name, specialty: product?.specialty, deviceClass: product?.deviceClass, priorClearancesSameCode3y: prior }),
      800, 'low');
    return { score: Math.max(0, Math.min(10, Number(r.score ?? fallback.score))), kind: (r.kind as Significance['kind']) ?? fallback.kind, brand: String(r.brand || fallback.brand).slice(0, 60), reason: String(r.reason ?? '').slice(0, 240) };
  } catch { return fallback; }
}

/** Pure: which forward-test bucket an event falls in (the plan's three categories, plus "moved without news"). */
export function fdaCategory(disclosed: boolean, r: Pick<Reaction, 'excessPct' | 'thresholdPct' | 'volumeSpike'>, o: { maxVolumeSpike: number }): 'quiet' | 'announced-flat' | 'announced-breakout' | 'moved-no-news' {
  const moved = (r.excessPct !== null && r.thresholdPct !== null && Math.abs(r.excessPct) > r.thresholdPct) || (r.volumeSpike !== null && r.volumeSpike > o.maxVolumeSpike);
  return disclosed ? (moved ? 'announced-breakout' : 'announced-flat') : moved ? 'moved-no-news' : 'quiet';
}

/** Everything about one clearance for a listed company, as an unscored signal (null = applicant not listed). */
export async function analyzeRecord(ctx: Ctx, rec: FdaRecord, listed: Listed[], now = new Date().toISOString()): Promise<Signal | null> {
  const o = ctx.cfg.fda;
  const m = await confirmMatch(ctx, matchApplicant(rec.applicant, listed, o.applicantMap));
  if (!m) return null;
  const ageDays = Math.round((Date.parse(now) - Date.parse(rec.decisionDate)) / DAY);
  const product = await productInfo(ctx, rec.productCode);
  const prior = await priorClearances(rec.applicant, rec.productCode, rec.decisionDate);
  const sig = await significance(ctx, rec, m, product, prior);
  const bars = await dailyHistory(m.ticker, new Date(Date.parse(rec.decisionDate) - 45 * DAY).toISOString().slice(0, 10));
  const bench = await dailyHistory(o.paper.benchmark, new Date(Date.parse(rec.decisionDate) - 45 * DAY).toISOString().slice(0, 10));
  const re = reaction(bars, rec.decisionDate, bench, o.maxMovePct);
  const facts = m.cik ? await companyFacts(ctx, m.cik) : { shares: null, cash: null, annualOpCashFlow: null, asOf: null };
  const marketCap = facts.shares && re.last ? Math.round(facts.shares * re.last) : null;
  const runway = runwayMonths(facts);
  const disc = await disclosure(ctx, rec, m, sig.brand);
  const category = fdaCategory(disc.found, re, o);
  return {
    id: `fda:${rec.k}`, source: 'fda', detectedAt: now, eventDate: rec.decisionDate, filedDate: now.slice(0, 10),
    actor: `${m.title} (${m.ticker})`, role: `${rec.type || '510(k)'} ${rec.k.startsWith('DEN') ? 'De Novo' : '510(k)'} · ${product?.specialty || rec.panel}`,
    ticker: m.ticker, marketId: null, subject: rec.device, side: 'buy', usdMin: 0, usdMax: 0, price: re.last, sector: 'healthcare',
    link: rec.k.startsWith('DEN') ? `https://www.accessdata.fda.gov/scripts/cdrh/cfdocs/cfpmn/denovo.cfm?id=${rec.k}` : `https://www.accessdata.fda.gov/scripts/cdrh/cfdocs/cfpmn/pmn.cfm?ID=${rec.k}`,
    data: {
      k: rec.k, applicant: rec.applicant, clearanceType: rec.type, productCode: rec.productCode, productName: product?.name ?? null, specialty: product?.specialty ?? null,
      decisionDate: rec.decisionDate, received: rec.received, firstSeen: now, ageDays, match: m.confidence, cik: m.cik,
      significance: sig.score, kind: sig.kind, brand: sig.brand, significanceReason: sig.reason, priorSameCode: prior,
      disclosed: disc.found, edgar: disc.edgar, news: disc.news, ...re, marketCap, cash: facts.cash, runwayMonths: runway, category,
      limits: { smallCapUsd: o.smallCapUsd, minAdvUsd: o.minAdvUsd, minRunwayMonths: o.minRunwayMonths },
    },
  };
}

/** The current FDA file (for `fda check`). */
export async function loadFdaFile(): Promise<FdaRecord[]> {
  const files = unzip(await getBytes(PMN_URL, { userAgent: 'Mozilla/5.0' }));
  const txt = [...files.entries()].find(([n]) => n.toLowerCase().endsWith('.txt'))?.[1];
  return txt ? parsePmn(new TextDecoder('latin1').decode(txt)) : [];
}
export { listedCompanies };

// ── the bot ──────────────────────────────────────────────────────────────────────────────────────
export async function runFda(ctx: Ctx): Promise<Signal[]> {
  const { cfg, db, log } = ctx;
  const o = cfg.fda;
  await updatePaperTrades(ctx).catch((e) => log(`fda: paper update failed: ${(e as Error).message}`));

  const head = await httpFetch(PMN_URL, { method: 'HEAD', userAgent: 'Mozilla/5.0', retries: 1 });
  const lastMod = head.headers.get('last-modified') ?? '';
  if (lastMod && db.kvGet<string>('fda:lastModified') === lastMod) { log('fda: FDA file unchanged since last check'); return []; }
  const files = unzip(await getBytes(PMN_URL, { userAgent: 'Mozilla/5.0' }));
  const txt = [...files.entries()].find(([n]) => n.toLowerCase().endsWith('.txt'))?.[1];
  if (!txt) throw new Error('FDA zip had no .txt');
  const records = parsePmn(new TextDecoder('latin1').decode(txt)).filter((r) => r.decision.startsWith('SE') || r.decision === 'DENG');
  const now = new Date().toISOString();
  const baseline = !db.kvGet<boolean>('fda:baselined');
  const insert = db.raw.prepare('INSERT OR IGNORE INTO fda_seen (k, first_seen, decision_date, applicant, device, type, product_code, baseline) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const fresh = records.filter((r) => insert.run(r.k, now, r.decisionDate, r.applicant, r.device, r.type, r.productCode, baseline ? 1 : 0).changes > 0);
  db.kvSet('fda:lastModified', lastMod);
  db.bump('fda:records', fresh.length);
  if (baseline) {
    db.kvSet('fda:baselined', true);
    log(`fda: baseline of ${fresh.length} already-public clearances stored; only records published after now become signals`);
    return [];
  }
  const listed = await listedCompanies(ctx);
  const out: Signal[] = [];
  for (const rec of fresh) {
    const sig = await analyzeRecord(ctx, rec, listed, now).catch((e) => { log(`fda: ${rec.k} failed: ${(e as Error).message}`); return null; });
    if (!sig) { db.bump('fda:drop:not listed'); continue; }
    db.bump('fda:kept');
    out.push(sig);
  }
  log(`fda: ${records.length} records in FDA file, ${fresh.length} newly published, ${out.length} from listed companies`);
  openPaperTrades(ctx, out);
  return out;
}
