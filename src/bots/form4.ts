/**
 * Bot 1 — FORM 4 WATCH. Polls EDGAR's live Form 4 feed and keeps ONLY open-market cash purchases
 * (transaction code P, shares acquired) by officers/directors over the dollar threshold. Grants (A),
 * option exercises (M), gifts, sales and anything flagged as a Rule 10b5-1 plan are dropped.
 */
import type { Ctx } from '../context.ts';
import type { Signal } from '../types.ts';
import { blocks, text, truthy, value } from '../lib/xml.ts';
import { getText } from '../lib/http.ts';
import { notePickSale, openPickTickers } from './picks.ts';

const FEED = (start: number) => `https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type=4&company=&dateb=&owner=include&start=${start}&count=100&output=atom`;

export interface FeedEntry { accession: string; indexUrl: string; updated: string }

export function parseFeed(atom: string): FeedEntry[] {
  const out = new Map<string, FeedEntry>();
  for (const e of blocks(atom, 'entry')) {
    const id = text(e, 'id');
    const accession = /accession-number=([\d-]+)/.exec(id)?.[1];
    const indexUrl = /<link[^>]*href="([^"]+)"/.exec(e)?.[1];
    const form = /<category[^>]*term="([^"]+)"/.exec(e)?.[1] ?? '4';
    if (!accession || !indexUrl || (form !== '4' && form !== '4/A')) continue;
    out.set(accession, { accession, indexUrl, updated: text(e, 'updated') });
  }
  return [...out.values()];
}

export type Role = 'ceo' | 'cfo' | 'president' | 'coo' | 'chair' | 'officer' | 'director' | 'tenpct';

export function rolesOf(rel: { isDirector: boolean; isOfficer: boolean; isTenPercentOwner: boolean; officerTitle: string }): Role[] {
  const t = rel.officerTitle.toLowerCase();
  const r: Role[] = [];
  if (/chief executive|\bceo\b/.test(t)) r.push('ceo');
  if (/chief financial|\bcfo\b/.test(t)) r.push('cfo');
  if (/\bpresident\b/.test(t) && !/vice/.test(t)) r.push('president');
  if (/chief operating|\bcoo\b/.test(t)) r.push('coo');
  if (/chair/.test(t)) r.push('chair');
  if (rel.isOfficer && !r.length) r.push('officer');
  if (rel.isDirector) r.push('director');
  if (rel.isTenPercentOwner) r.push('tenpct');
  return r;
}

export interface Form4Purchase {
  issuerCik: string; issuerName: string; ticker: string; owners: Array<{ name: string; cik: string; roles: Role[]; title: string }>;
  periodOfReport: string; firstDate: string; shares: number; usd: number; avgPrice: number; sharesAfter: number; plan10b5_1: boolean;
  transactions: Array<{ date: string; shares: number; price: number; direct: string }>;
}

/** Open-market purchases in one ownership document (null when there are none). */
export function parseForm4(xml: string): Form4Purchase | null {
  const doc = blocks(xml, 'ownershipDocument')[0] ?? xml;
  const issuer = blocks(doc, 'issuer')[0] ?? '';
  const owners = blocks(doc, 'reportingOwner').map((o) => {
    const rel = blocks(o, 'reportingOwnerRelationship')[0] ?? '';
    const flags = { isDirector: truthy(text(rel, 'isDirector')), isOfficer: truthy(text(rel, 'isOfficer')), isTenPercentOwner: truthy(text(rel, 'isTenPercentOwner')), officerTitle: text(rel, 'officerTitle') };
    return { name: text(o, 'rptOwnerName'), cik: text(o, 'rptOwnerCik'), roles: rolesOf(flags), title: flags.officerTitle };
  });
  const footnotes = blocks(doc, 'footnotes').join(' ');
  const plan10b5_1 = truthy(text(doc, 'aff10b5One')) || /10b5-1/i.test(footnotes);

  const txs = blocks(blocks(doc, 'nonDerivativeTable')[0] ?? '', 'nonDerivativeTransaction')
    .filter((t) => text(blocks(t, 'transactionCoding')[0] ?? '', 'transactionCode') === 'P' && value(t, 'transactionAcquiredDisposedCode') === 'A')
    .map((t) => ({
      date: value(t, 'transactionDate'),
      shares: Number(value(t, 'transactionShares')) || 0,
      price: Number(value(t, 'transactionPricePerShare')) || 0,
      after: Number(value(t, 'sharesOwnedFollowingTransaction')) || 0,
      direct: value(t, 'directOrIndirectOwnership'),
    }));
  if (!txs.length) return null;
  const shares = txs.reduce((s, t) => s + t.shares, 0);
  const usd = txs.reduce((s, t) => s + t.shares * t.price, 0);
  return {
    issuerCik: text(issuer, 'issuerCik'), issuerName: text(issuer, 'issuerName'), ticker: text(issuer, 'issuerTradingSymbol').toUpperCase(),
    owners, periodOfReport: text(doc, 'periodOfReport'), firstDate: txs.map((t) => t.date).sort()[0], shares, usd,
    avgPrice: shares ? usd / shares : 0, sharesAfter: Math.max(...txs.map((t) => t.after)), plan10b5_1,
    transactions: txs.map(({ date, shares, price, direct }) => ({ date, shares, price, direct })),
  };
}

/** Open-market sales (code S) in one ownership document, for the stocks held as picks (null when there are none). */
export function parseForm4Sales(xml: string): { ticker: string; who: string; date: string; usd: number; plan: boolean } | null {
  const doc = blocks(xml, 'ownershipDocument')[0] ?? xml;
  const txs = blocks(blocks(doc, 'nonDerivativeTable')[0] ?? '', 'nonDerivativeTransaction')
    .filter((t) => text(blocks(t, 'transactionCoding')[0] ?? '', 'transactionCode') === 'S' && value(t, 'transactionAcquiredDisposedCode') === 'D');
  if (!txs.length) return null;
  const usd = txs.reduce((a, t) => a + (Number(value(t, 'transactionShares')) || 0) * (Number(value(t, 'transactionPricePerShare')) || 0), 0);
  const plan = truthy(text(doc, 'aff10b5One')) || /10b5-1/i.test(blocks(doc, 'footnotes').join(' '));
  return { ticker: text(blocks(doc, 'issuer')[0] ?? '', 'issuerTradingSymbol').toUpperCase(), who: blocks(doc, 'reportingOwner').map((o) => text(o, 'rptOwnerName')).join(' & '),
    date: txs.map((t) => value(t, 'transactionDate')).sort()[0], usd, plan };
}

/** Why a purchase is kept or dropped (empty = keep). */
export function form4Rejects(p: Form4Purchase, opts: { minUsd: number; roles: string[]; includeTenPercentOwners: boolean }): string[] {
  const r: string[] = [];
  if (p.plan10b5_1) r.push('10b5-1 plan');
  if (p.usd < opts.minUsd) r.push(`under $${opts.minUsd.toLocaleString()}`);
  const roles = p.owners.flatMap((o) => o.roles);
  const qualifies = roles.some((x) => opts.roles.includes(x)) || (opts.includeTenPercentOwners && roles.includes('tenpct'));
  if (!qualifies) r.push('not an officer/director');
  if (!p.ticker || p.ticker === 'NONE' || p.ticker === 'N/A') r.push('no ticker');
  return r;
}

export function form4Signal(p: Form4Purchase, accession: string, indexUrl: string, filed: string, sector: string | null): Signal {
  const roleTitle = (o: Form4Purchase['owners'][number]) => o.title || (o.roles.includes('director') ? 'Director' : o.roles.includes('tenpct') ? '10% owner' : 'Insider');
  return {
    id: `form4:${accession}`, source: 'form4', detectedAt: new Date().toISOString(), eventDate: p.firstDate, filedDate: filed.slice(0, 10),
    actor: p.owners.map((o) => o.name).join(' & '), role: p.owners.map(roleTitle).join(' / '), ticker: p.ticker, marketId: null,
    subject: p.issuerName, side: 'buy', usdMin: Math.round(p.usd), usdMax: Math.round(p.usd), price: Math.round(p.avgPrice * 100) / 100, sector, link: indexUrl,
    data: {
      accession, issuerCik: p.issuerCik, roles: [...new Set(p.owners.flatMap((o) => o.roles))], ownerCiks: p.owners.map((o) => o.cik),
      shares: p.shares, sharesAfter: p.sharesAfter, holdingsIncreasePct: p.sharesAfter > p.shares ? Math.round((p.shares / (p.sharesAfter - p.shares)) * 1000) / 10 : null,
      newPosition: p.sharesAfter > 0 && p.sharesAfter <= p.shares,
      transactions: p.transactions,
    },
  };
}

const PAGE = 100, MAX_ROWS = 4000, SWEEP_MS = 6 * 3_600_000; // 4000 rows is about two to three days of filings
let lastSweep = 0;

/**
 * Unseen filings, newest first. Reads pages until one reaches filings already seen. A page is 100 raw rows but far fewer
 * filings (each is listed per issuer and owner, among other form types), so only the raw count tells the last page.
 * `sweep` reads the whole feed regardless, to pick up filings an outage or a failed download left behind.
 */
export async function fetchFresh(get: (start: number) => Promise<string>, isSeen: (accession: string) => boolean, o: { maxRows: number; sweep: boolean; log: (m: string) => void }): Promise<{ fresh: FeedEntry[]; complete: boolean }> {
  const fresh = new Map<string, FeedEntry>();
  for (let start = 0; start < o.maxRows; start += PAGE) {
    let atom: string;
    try { atom = await get(start); } catch (e) {
      if (!start) throw e;
      o.log(`form4: feed page ${start / PAGE + 1} failed: ${(e as Error).message}`);
      return { fresh: [...fresh.values()], complete: false };
    }
    const entries = parseFeed(atom), unseen = entries.filter((e) => !isSeen(e.accession));
    for (const e of unseen) if (!fresh.has(e.accession)) fresh.set(e.accession, e);
    if (blocks(atom, 'entry').length < PAGE || (!o.sweep && unseen.length < entries.length)) break;
  }
  return { fresh: [...fresh.values()], complete: true };
}

/**
 * One poll. A kept purchase is not marked seen here: runBot does that once the signal is stored, so a poll that dies
 * in between is retried instead of losing the buy. The first poll after a start, and one every 6 hours, is a sweep.
 */
export async function runForm4(ctx: Ctx): Promise<Signal[]> {
  const { cfg, db, sec, log } = ctx;
  if (!sec.enabled) { log('form4: SEC_USER_AGENT is not set — skipped (SEC blocks undeclared tools).'); return []; }
  const firstRun = db.seenCount('form4') === 0;
  const sweep = !firstRun && Date.now() - lastSweep > SWEEP_MS;
  const { fresh, complete } = await fetchFresh((start) => getText(FEED(start), { userAgent: sec.userAgent }), (a) => db.isSeen('form4', a), { maxRows: firstRun ? PAGE : MAX_ROWS, sweep, log });
  if (!complete) lastSweep = 0; // the pages not read are picked up by a sweep on the next poll
  else if (sweep) lastSweep = Date.now();
  const out: Signal[] = [];
  let kept = 0, dropped = 0;
  const held = openPickTickers(ctx);
  for (const e of fresh.reverse()) {
    if (db.isSeen('form4', e.accession)) continue; // handled meanwhile by another poll
    try {
      const txt = await getText(e.indexUrl.replace(/-index\.html?$/, '.txt'), { userAgent: sec.userAgent });
      const xml = /<XML>([\s\S]*?)<\/XML>/i.exec(txt)?.[1] ?? '';
      const p = xml ? parseForm4(xml) : null;
      db.bump('form4:scanned');
      const why = p ? form4Rejects(p, cfg.form4) : ['no open-market buy (grant/exercise/sale/gift)'];
      if (!why.length) {
        out.push(form4Signal(p!, e.accession, e.indexUrl, e.updated, await sec.sectorForCik(p!.issuerCik)));
        db.bump('form4:kept');
        kept++;
        continue;
      }
      dropped++; db.bump(`form4:drop:${why[0]}`);
      const sale = held.size && xml ? parseForm4Sales(xml) : null;
      if (sale && held.has(sale.ticker)) await notePickSale(ctx, sale.ticker, { date: sale.date, who: sale.who, usd: sale.usd, plan: sale.plan, link: e.indexUrl });
      db.markSeen('form4', e.accession);
    } catch (err) {
      log(`form4: ${e.accession} failed: ${(err as Error).message}`); // not marked seen → retried next poll
    }
  }
  log(`form4: ${fresh.length} new filings, ${kept} open-market buys kept, ${dropped} dropped as noise`);
  return out;
}
