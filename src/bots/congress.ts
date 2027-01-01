/**
 * Bot 2 — CONGRESS RADAR. New Periodic Transaction Reports from the House Clerk (index zip + PDFs) and, only if you
 * enable it and accept its terms yourself, the Senate eFD (HTML).
 *
 * House PDFs are a fixed form: their text (pdftotext; OCR for scans) is read by a rule-based parser (parsePtrText),
 * milliseconds even for a 300-page filing. The LLM reads a filing only when the parser cannot (an unknown layout).
 * Every kept trade's ticker is checked against the company it names (src/data/tickerCheck.ts: SEC list, then web search).
 *
 * LEGAL: 5 U.S.C. § 13107(c) makes it unlawful to use these reports for any commercial purpose other than by
 * news and communications media for dissemination to the general public. Keep this data for personal research;
 * the CAPPZ paid service excludes it unless `cappz.includeCongress` is set (get legal advice first).
 */
import type { Ctx } from '../context.ts';
import type { Signal } from '../types.ts';
import { daysBetween, isoDaysAgo } from '../context.ts';
import { blocks, text } from '../lib/xml.ts';
import { unzip } from '../lib/zip.ts';
import { getBytes, httpFetch } from '../lib/http.ts';
import { OCR_MARK, pdfPart, readableText, type Llm } from '../lib/llm.ts';
import { findMember, loadMembers, type Member } from '../data/committees.ts';
import { committeeSectors } from '../data/sectors.ts';
import { checkTicker, type TickerCheck } from '../data/tickerCheck.ts';
import { webSearch } from './research.ts';

// ─── Shared parsing ──────────────────────────────────────────────

/** "$15,001 - $50,000" → [15001, 50000]; "Over $50,000,000" → [50000001, 50000001]. */
export function parseAmountRange(s: string): [number, number] {
  const nums = (s.match(/\$?\s*[\d,]+(?:\.\d+)?/g) ?? []).map((x) => Number(x.replace(/[$,\s]/g, ''))).filter((n) => Number.isFinite(n) && n > 0);
  if (!nums.length) return [0, 0];
  if (/over|more than|>/i.test(s) && nums.length === 1) return [nums[0] + 1, nums[0] + 1];
  return [Math.min(...nums), Math.max(...nums)];
}

/** MM/DD/YYYY → YYYY-MM-DD (passes ISO through). */
export function usDate(s: string): string {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s.trim());
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : s.trim().slice(0, 10);
}

export interface PtrTransaction { owner: string; asset: string; ticker: string | null; assetType: string; type: string; date: string; notified: string; amount: string }

/** Purchases (and sales if asked) of listed securities only. */
export function keepPtrTx(t: PtrTransaction, includeSales: boolean, minUsd: number): boolean {
  const kind = t.type.trim().toUpperCase();
  const isBuy = kind === 'P' || kind.startsWith('PURCHASE');
  const isSell = kind.startsWith('S');
  if (!(isBuy || (includeSales && isSell))) return false;
  if (!t.ticker || !/^[A-Z][A-Z0-9.\-]{0,6}$/.test(t.ticker.trim().toUpperCase())) return false;
  if (t.assetType && !/^(ST|OP|stock|option)/i.test(t.assetType.trim())) return false;
  return parseAmountRange(t.amount)[1] >= minUsd;
}

// ─── House PTR text parser ───────────────────────────────────────

const PTR_DATE = String.raw`(\d{1,2}/\d{1,2}/\d{4})`;
// One transaction row as pdftotext -layout prints it: [owner] asset… type txDate notifiedDate [amount…]
const PTR_ROW = new RegExp(String.raw`^\s*(?:(SP|JT|DC)\s+)?(.*?)\s+(P|S \(partial\)|S|E)\s+${PTR_DATE}\s+${PTR_DATE}\s*(.*)$`);
const PTR_DATES = new RegExp(String.raw`${PTR_DATE}\s+${PTR_DATE}`);
const PTR_HEADER = /^\s*ID\s+Owner\s+Asset/;
const PTR_STOP = /^\s*(F\s+S\s*:|S\s+O\s*:|D\s*:|C\s*:|\*\s*For the complete list|Filing ID #)/;

/**
 * Pure: the transactions of a House PTR from its text (pdftotext -layout, or OCR). A row's asset name and amount may
 * wrap onto the next lines, also across a page break (the column header repeats). `unparsed` counts lines with two
 * dates that are not a row: anything above 0 means an unknown layout, and the caller lets the LLM read it instead.
 */
export function parsePtrText(text: string): { transactions: PtrTransaction[]; unparsed: number } {
  const lines = text.replace(/\f/g, '').split(/\r?\n/), out: PtrTransaction[] = [];
  let unparsed = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = PTR_ROW.exec(lines[i]);
    if (!m) { if (PTR_DATES.test(lines[i])) unparsed++; continue; }
    let asset = m[2].trim(), amount = m[6].trim();
    for (let j = i + 1, n = 0; j < lines.length && n < 4; j++, n++) {
      const l = lines[j];
      if (PTR_HEADER.test(l)) { while (j + 1 < lines.length && !/\$200\?\s*$/.test(lines[j])) j++; continue; } // page break inside the row
      if (!l.trim() || PTR_STOP.test(l) || PTR_ROW.test(l)) break;
      const a = /(\$[\d,]+.*|Over \$.*)$/.exec(l.trim());
      if (a) { amount = `${amount} ${a[1]}`.trim(); const rest = l.trim().slice(0, l.trim().length - a[1].length).trim(); if (rest) asset += ' ' + rest; }
      else asset += ' ' + l.trim();
    }
    asset = asset.replace(/\s+/g, ' ');
    out.push({
      owner: m[1] ?? '', asset: asset.replace(/\s*\[[A-Z]{2,3}\]\s*/, ' ').trim(), ticker: [...asset.matchAll(/\(([A-Z][A-Z0-9.\-]{0,7})\)/g)].at(-1)?.[1] ?? null,
      assetType: /\[([A-Z]{2,3})\]/.exec(asset)?.[1] ?? '', type: m[3], date: usDate(m[4]), notified: usDate(m[5]), amount: amount.replace(/\s*-\s*/, ' - ').replace(/\s+/g, ' '),
    });
  }
  return { transactions: out, unparsed };
}

/**
 * Checks the ticker of every trade that would be kept (one with no ticker too, e.g. lost to OCR) against the company it
 * names; corrected tickers replace the filed ones. Returns the checks by row index for the signals' data.
 */
export async function checkPtrTickers(ctx: Ctx, txs: PtrTransaction[], usable: (t: PtrTransaction) => boolean = () => true): Promise<Map<number, TickerCheck & { filed: string | null }>> {
  const out = new Map<number, TickerCheck & { filed: string | null }>();
  const companies = await ctx.sec.companies?.().catch(() => []) ?? [];
  if (!companies.length) return out; // no SEC list (SEC_USER_AGENT unset): searching every row would be too slow
  const { includeSales, minUsd } = ctx.cfg.congress;
  for (const [i, t] of txs.entries()) {
    if (!usable(t) || !keepPtrTx({ ...t, ticker: t.ticker ?? 'X' }, includeSales, minUsd)) continue;
    const r = await checkTicker(ctx.db, t.ticker, t.asset, companies, (q) => webSearch(q, 8, 'a'));
    out.set(i, { ...r, filed: t.ticker });
    if (r.status === 'corrected') { ctx.log(`congress: ticker ${r.note} for "${t.asset.slice(0, 60)}"`); t.ticker = r.ticker; }
  }
  return out;
}

function ptrSignal(chamber: 'house' | 'senate', docId: string, idx: number, t: PtrTransaction, filed: string, filer: string, member: Member | null, link: string, check?: TickerCheck & { filed: string | null }): Signal {
  const [lo, hi] = parseAmountRange(t.amount);
  const kind = t.type.trim().toUpperCase();
  return {
    id: `${chamber}:${docId}:${idx}`, source: chamber, detectedAt: new Date().toISOString(), eventDate: t.date, filedDate: filed,
    actor: filer, role: member?.committeeNames.slice(0, 2).map((n) => n.replace(/^(House|Senate|Joint) (Permanent Select |Select )?Committee on (the )?/, '')).join('; ') || (chamber === 'house' ? 'U.S. Representative' : 'U.S. Senator'),
    ticker: t.ticker!.trim().toUpperCase(), marketId: null, subject: t.asset, side: kind === 'P' || kind.startsWith('PURCHASE') ? 'buy' : 'sell',
    usdMin: lo, usdMax: hi, price: null, sector: null, link,
    data: { docId, ...(check ? { tickerCheck: check.status, tickerNote: check.note || undefined, filedTicker: check.status === 'corrected' ? check.filed : undefined } : {}), owner: t.owner, assetType: t.assetType, amount: t.amount, lagDays: t.date ? daysBetween(t.date, filed) : null, bioguide: member?.bioguide ?? null, committees: member?.committees ?? [], committeeSectors: member ? committeeSectors(member.committees) : [] },
  };
}

// ─── House ───────────────────────────────────────────────────────

export interface HouseFiling { docId: string; first: string; last: string; prefix: string; suffix: string; state: string; filingDate: string; year: string }

export function parseHouseIndex(xml: string): HouseFiling[] {
  return blocks(xml, 'Member')
    .filter((m) => text(m, 'FilingType') === 'P')
    .map((m) => ({
      docId: text(m, 'DocID'), first: text(m, 'First'), last: text(m, 'Last'), prefix: text(m, 'Prefix'), suffix: text(m, 'Suffix'),
      state: text(m, 'StateDst').slice(0, 2), filingDate: usDate(text(m, 'FilingDate')), year: text(m, 'Year'),
    }));
}

export const PTR_PROMPT = `You read US House Periodic Transaction Reports (PTRs). Extract every transaction row exactly as written.
Return JSON: {"filer": string, "transactions": [{"owner": string, "asset": string, "ticker": string|null, "assetType": string,
"type": "P"|"S"|"S (partial)"|"E", "date": "YYYY-MM-DD", "notified": "YYYY-MM-DD", "amount": string}]}.
ticker: the symbol in parentheses in the asset name, else null. assetType: the [XX] code (ST stock, OP option, GS govt security...).
amount: the range text, e.g. "$15,001 - $50,000". If the document is scanned/handwritten and unreadable, return {"transactions": []}.`;

export async function houseIndex(year: number): Promise<HouseFiling[]> {
  const files = unzip(await getBytes(`https://disclosures-clerk.house.gov/public_disc/financial-pdfs/${year}FD.zip`));
  const xmlName = [...files.keys()].find((k) => k.toLowerCase().endsWith('.xml'));
  if (!xmlName) throw new Error('House FD zip has no XML index.');
  return parseHouseIndex(new TextDecoder().decode(files.get(xmlName)!));
}

/**
 * The PTR's transactions. The form's text (pdftotext, or OCR for a scan) goes through parsePtrText first. Only when the
 * parser finds no rows or meets lines it cannot read does the LLM read it: a local model gets the text a few pages at a
 * time (long PTRs list 100s of trades and one reply would run out of room), OpenAI gets the PDF itself.
 */
export async function readPtrPdf(llm: Llm, name: string, pdf: Uint8Array): Promise<{ transactions?: PtrTransaction[]; via?: 'parser' | 'llm'; ocr?: boolean }> {
  const raw = readableText(pdf), ocr = raw.startsWith(OCR_MARK), text = raw.replace(OCR_MARK, '');
  if (text) { const p = parsePtrText(text); if (p.transactions.length && !p.unparsed) return { transactions: p.transactions, via: 'parser', ocr }; }
  if (!llm.available) throw new Error('the parser could not read this PTR and no LLM is configured');
  if (!llm.local || !text) return { ...(await llm.json<{ transactions?: PtrTransaction[] }>(PTR_PROMPT, [pdfPart(name, pdf)], 16_000, 'low')), via: 'llm' };
  const pages = text.split('\f').filter((p) => p.trim()), chunks: string[][] = [];
  for (const p of pages) { const last = chunks.at(-1); if (last && last.join('\n').length + p.length < 9_000) last.push(p); else chunks.push([p]); }
  const out: PtrTransaction[] = [];
  let n = 0;
  for (const c of chunks) {
    const from = n + 1; n += c.length;
    const head = `Document ${name}, pages ${from}–${n} of ${pages.length} (text extracted from the PDF${ocr ? ' by OCR: expect some misread characters' : ', layout kept'}). Extract only the transaction rows on these pages.${from > 1 ? ' The filer header is on page 1: use the filer name if it appears, otherwise leave it out.' : ''}`;
    const r = await llm.json<{ transactions?: PtrTransaction[] }>(PTR_PROMPT, `${head}\n\n${c.join('\n')}`, 16_000, 'low');
    out.push(...(r.transactions ?? []));
  }
  return { transactions: out, via: 'llm', ocr };
}

/** Read one PTR PDF with the LLM; null when the PDF does not exist (paper filing). Marks it read either way. */
export async function readHousePtr(ctx: Ctx, f: HouseFiling, members: Member[]): Promise<Signal[] | null> {
  const { cfg, db, llm } = ctx;
  const url = `https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/${f.year}/${f.docId}.pdf`;
  const res = await httpFetch(url);
  if (res.status === 404) { db.markSeen('house', f.docId); db.markSeen('house-read', f.docId); return null; }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const pdf = new Uint8Array(await res.arrayBuffer());
  const parsed = await readPtrPdf(llm, `${f.docId}.pdf`, pdf);
  if (parsed.via === 'llm') ctx.log(`house: ${f.docId} read by the LLM (the parser could not)`);
  // A scanned paper form marks its amount with an X in one of eleven columns, which OCR does not keep: the amounts read
  // from one are guesses. Such a form rarely names a ticker, so keep only rows whose ticker is written on it, rather than
  // filling one in from the asset name and alerting on a made-up amount. And no trade can postdate its own filing.
  const usable = (t: PtrTransaction) => (!parsed.ocr || !!t.ticker?.trim()) && !(t.date && t.date > f.filingDate);
  const checks = await checkPtrTickers(ctx, parsed.transactions ?? [], usable);
  const member = findMember(members, { first: f.first, last: f.last, state: f.state, chamber: 'rep' });
  const filer = [f.prefix, f.first, f.last, f.suffix].filter(Boolean).join(' ').replace(/^Hon\.\s*/, 'Rep. ');
  const out: Signal[] = [];
  (parsed.transactions ?? []).forEach((t, i) => {
    if (usable(t) && keepPtrTx(t, cfg.congress.includeSales, cfg.congress.minUsd)) out.push(ptrSignal('house', f.docId, i, t, f.filingDate, filer, member, url, checks.get(i)));
  });
  db.bump('house:ptrs'); db.bump('house:transactions', (parsed.transactions ?? []).length); db.bump('house:kept', out.length);
  db.markSeen('house', f.docId);
  db.markSeen('house-read', f.docId);
  return out;
}

/**
 * The filings to check on a live poll. The Clerk keeps one file per year and puts the new one up some days into January,
 * while the last reports of December can still be added to the old one. So all of January (and as long as the cutoff lies
 * in last year) both files are read, and in January only, a new year's file that does not exist yet is not an error.
 */
export async function liveHouseFilings(cutoff: string, now = new Date(), index = houseIndex): Promise<HouseFiling[]> {
  const year = now.getUTCFullYear(), january = now.getUTCMonth() === 0;
  const last = january || cutoff < `${year}-01-01` ? await index(year - 1) : [];
  try { return [...last, ...(await index(year))]; }
  catch (e) { if (january && /^HTTP 404 /.test((e as Error).message)) return last; throw e; }
}

async function runHouse(ctx: Ctx): Promise<Signal[]> {
  const { cfg, db, log } = ctx;
  const cutoff = isoDaysAgo(cfg.congress.house.backfillDays).slice(0, 10);
  const filings = await liveHouseFilings(cutoff);
  const fresh = filings.filter((f) => !db.isSeen('house', f.docId) && f.filingDate >= cutoff);
  for (const f of filings) if (f.filingDate < cutoff) db.markSeen('house', f.docId); // too old for live alerts (use `backfill` for history)
  const members = await loadMembers(db).catch(() => [] as Member[]);
  const out: Signal[] = [];
  let read = 0;
  for (const f of fresh) {
    try {
      const sigs = await readHousePtr(ctx, f, members);
      if (sigs) { out.push(...sigs); read++; }
    } catch (e) {
      log(`house: ${f.docId} failed: ${(e as Error).message}`);
      if (/budget/.test((e as Error).message)) break;
    }
  }
  log(`house: ${read}/${fresh.length} new PTRs read, ${out.length} qualifying trades`);
  return out;
}

// ─── Senate (opt-in) ─────────────────────────────────────────────

const EFD = 'https://efdsearch.senate.gov';

/** Rows of the PTR transaction table: # | Date | Owner | Ticker | Asset | Type | Transaction | Amount | Comment. */
export function parseSenatePtr(html: string): PtrTransaction[] {
  const body = /<tbody>([\s\S]*?)<\/tbody>/i.exec(html)?.[1] ?? '';
  return [...body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((r) => {
    const c = [...r[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1].replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim());
    const type = c[6] ?? '';
    return {
      owner: c[2] ?? '', ticker: c[3] && c[3] !== '--' ? c[3] : null, asset: c[4] ?? '', assetType: /stock/i.test(c[5] ?? '') ? 'ST' : /option/i.test(c[5] ?? '') ? 'OP' : (c[5] ?? ''),
      type: /purchase/i.test(type) ? 'P' : /sale/i.test(type) ? 'S' : type, date: usDate(c[1] ?? ''), notified: '', amount: c[7] ?? '',
    };
  }).filter((t) => t.date);
}

async function senateSession(): Promise<{ cookie: string; csrf: string }> {
  const jar = new Map<string, string>();
  const take = (res: Response) => { for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); } };
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const home = await httpFetch(`${EFD}/search/home/`, { userAgent: 'Mozilla/5.0' });
  take(home);
  const token = /name="csrfmiddlewaretoken" value="([^"]+)"/.exec(await home.text())?.[1];
  if (!token) throw new Error('Senate eFD: no form token.');
  const agree = await httpFetch(`${EFD}/search/home/`, {
    method: 'POST', redirect: 'manual', userAgent: 'Mozilla/5.0',
    headers: { cookie: cookie(), referer: `${EFD}/search/home/`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ prohibition_agreement: '1', csrfmiddlewaretoken: token }).toString(),
  });
  take(agree);
  return { cookie: cookie(), csrf: jar.get('csrftoken') ?? token };
}

async function runSenate(ctx: Ctx): Promise<Signal[]> {
  const { cfg, db, log } = ctx;
  if (!cfg.congress.senate.acceptedTerms) { log('senate: enabled but congress.senate.acceptedTerms is false — read the eFD terms at efdsearch.senate.gov, then set it yourself.'); return []; }
  const s = await senateSession();
  const since = new Date(Date.now() - cfg.congress.senate.backfillDays * 86_400_000);
  const start = `${String(since.getUTCMonth() + 1).padStart(2, '0')}/${String(since.getUTCDate()).padStart(2, '0')}/${since.getUTCFullYear()} 00:00:00`;
  const res = await httpFetch(`${EFD}/search/report/data/`, {
    method: 'POST', userAgent: 'Mozilla/5.0',
    headers: { cookie: s.cookie, 'x-csrftoken': s.csrf, referer: `${EFD}/search/`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ start: '0', length: '100', report_types: '[11]', filer_types: '[]', submitted_start_date: start, submitted_end_date: '', candidate_state: '', senator_state: '', office_id: '', first_name: '', last_name: '', csrfmiddlewaretoken: s.csrf, 'order[0][column]': '4', 'order[0][dir]': 'desc' }).toString(),
  });
  if (!res.ok) throw new Error(`Senate eFD search HTTP ${res.status}`);
  const rows: string[][] = (await res.json()).data ?? [];
  const members = await loadMembers(db).catch(() => [] as Member[]);
  const out: Signal[] = [];
  let read = 0;
  for (const [first, last, , linkHtml, filed] of rows) {
    const path = /href="([^"]+)"/.exec(linkHtml)?.[1];
    if (!path || !path.includes('/ptr/')) continue; // paper filings are scanned images
    const id = path.split('/').filter(Boolean).at(-1)!;
    if (db.isSeen('senate', id)) continue;
    try {
      const page = await httpFetch(`${EFD}${path}`, { userAgent: 'Mozilla/5.0', headers: { cookie: s.cookie } });
      const txs = parseSenatePtr(await page.text());
      const member = findMember(members, { first, last, chamber: 'sen' });
      const filedIso = usDate(filed);
      const checks = await checkPtrTickers(ctx, txs);
      txs.forEach((t, i) => { if (keepPtrTx(t, cfg.congress.includeSales, cfg.congress.minUsd)) out.push(ptrSignal('senate', id, i, t, filedIso, `Sen. ${first} ${last}`, member, `${EFD}${path}`, checks.get(i))); });
      db.markSeen('senate', id);
      read++;
    } catch (e) { log(`senate: ${id} failed: ${(e as Error).message}`); }
  }
  log(`senate: ${read} new PTRs read, ${out.length} qualifying trades`);
  return out;
}

export async function runCongress(ctx: Ctx, which: 'house' | 'senate'): Promise<Signal[]> {
  return which === 'house' ? runHouse(ctx) : runSenate(ctx);
}
