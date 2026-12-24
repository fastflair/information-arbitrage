/**
 * TICKER CHECK for congressional trades: does the ticker on the filing belong to the company it names?
 * Catches OCR misreads (TRV read as TRY), typos by filers and stale tickers.
 *   1. SEC's company list (company_tickers.json: ticker, CIK, company name): ticker exists and the names agree → ok.
 *      A share-class variant of a matching company (GOOG for Alphabet, BRK.B for Berkshire) is also ok.
 *      A name match alone never changes a ticker (tested: 3 of 3 such "corrections" on real filings were wrong).
 *   2. Otherwise (ETFs, foreign shares, abbreviations): a web search for the company's ticker; tickers quoted in the
 *      results ("NYSE: TRV", "(TRV)") are counted, and one that SEC lists under a matching name, or the filing's own
 *      ticker when the results confirm it, wins. Answers are cached per asset name for 30 days.
 *   Nothing found → the filing's ticker is kept and marked unverified (never dropped).
 */
import type { DB } from '../db.ts';

export interface Company { ticker: string; cik: number; title: string }
export interface TickerCheck { ticker: string | null; status: 'ok' | 'corrected' | 'unverified'; via: 'sec' | 'web' | 'none'; note: string }

// Words that say nothing about which company it is: legal forms, share classes, security descriptions.
const NOISE = new Set(('inc incorporated corp corporation co company companies ltd limited plc llc lp l p sa s a nv n v ag se the and of '
  + 'common stock shares share class ordinary capital cl registry depositary depository ads adr ' +
  'sponsored unsponsored units unit interests interest representing a b c holdings holding group trust etf fund').split(' '));
const SIMPLE = (s: string) => s.toLowerCase().replace(/['’]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ');

/** Pure: the identifying words of a company or asset name ("3M Company Common Stock (MMM) [ST]" → ["3m"]). */
export function nameWords(s: string): string[] {
  const head = s.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').split(/\s+-\s+|\s+American Depositary|\s+ADR\b|\s+Common Stock/i)[0]; // "Company - Common Stock" → "Company"
  const w = SIMPLE(head).split(/\s+/).filter((x) => x && !NOISE.has(x));
  return w.length ? w : SIMPLE(head).split(/\s+/).filter(Boolean);
}
/** Pure: 0–1, how well two names agree: whole words only, in any order ("Charles Schwab" = "SCHWAB CHARLES CORP"), as the
 *  share of the shorter name's words found in the longer, and at least half of the longer's. Prefixes do not count:
 *  "United" is not "UnitedHealth", "Veris" is not "Verisure". */
export function nameScore(a: string, b: string): number {
  const x = new Set(nameWords(a)), y = new Set(nameWords(b));
  if (!x.size || !y.size) return 0;
  if (nameWords(a).join('') === nameWords(b).join('')) return 1; // "Exxon Mobil" = "ExxonMobil", "JP Morgan" = "JPMorgan"
  const hit = [...x].filter((w) => y.has(w)).length, [short, long] = x.size <= y.size ? [x.size, y.size] : [y.size, x.size];
  return hit / long >= 0.5 ? hit / short : 0;
}
const norm = (t: string) => t.trim().toUpperCase().replace(/[.\/]/g, '-');
const MATCH = 0.75;

const NOT_TICKERS = new Set(['NYSE', 'XNYS', 'XNAS', 'NASDAQ', 'AMEX', 'OTC', 'ETF', 'REIT', 'CEO', 'CFO', 'USD', 'US', 'USA', 'SEC', 'IPO', 'ADR', 'ADS', 'LLC', 'INC', 'AI', 'EPS', 'YAML', 'PDF', 'FAQ']);
/** Pure: tickers quoted in search results, most mentioned first ("(NYSE: TRV)", "NASDAQ:AAPL", "(TRV)"). */
export function tickersInText(texts: string[]): string[] {
  const n = new Map<string, number>();
  for (const t of texts) for (const m of t.matchAll(/\b(?:NYSE(?:\s*American|\s*Arca)?|NASDAQ|Nasdaq|NYSEARCA|AMEX|OTC(?:QX|QB)?|CBOE)\s*:\s*([A-Z]{1,5}(?:[.\-][A-Z])?)\b|\(([A-Z]{1,5}(?:[.\-][A-Z])?)\)/g)) {
    const k = norm(m[1] ?? m[2]); if (NOT_TICKERS.has(k)) continue; n.set(k, (n.get(k) ?? 0) + (m[1] ? 2 : 1)); // an exchange prefix counts double
  }
  return [...n.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
}

/** Pure: step 1 against SEC's list: 'ok' when the ticker (or a share class of it) is listed under a matching name; null = check on the web.
 *  SEC names alone never change a ticker: renamed (MSTR → Strategy), delisted (X) and differently spelled companies are common. */
export function checkWithSec(ticker: string | null, asset: string, companies: Company[]): TickerCheck | null {
  if (!ticker) return null;
  const u = norm(ticker), base = u.split('-')[0];
  const ok = companies.some((c) => { const t = norm(c.ticker); return (t === u || t.split('-')[0] === base || (base.length >= 3 && (t.startsWith(base) || base.startsWith(t)))) && nameScore(asset, c.title) >= MATCH; });
  return ok ? { ticker, status: 'ok', via: 'sec', note: '' } : null;
}

/** Pure: step 3 from search-result texts. */
export function checkWithSearch(ticker: string | null, asset: string, texts: string[], companies: Company[]): TickerCheck | null {
  const found = tickersInText(texts);
  if (!found.length) return null;
  const byT = new Map(companies.map((c) => [norm(c.ticker), c]));
  const named = found.find((t) => { const c = byT.get(t); return c && nameScore(asset, c.title) >= MATCH; });
  if (ticker && (found.slice(0, 3).includes(norm(ticker)) || named === norm(ticker))) return { ticker, status: 'ok', via: 'web', note: 'confirmed by web search' };
  if (named) return { ticker: named.replace('-', '.'), status: 'corrected', via: 'web', note: `${ticker ?? 'no ticker'} → ${named} (web search: ${byT.get(named)!.title})` };
  return null;
}

/** Checks one asset: SEC first, then (cached) web search. */
export async function checkTicker(db: DB, ticker: string | null, asset: string, companies: Company[],
  search: (q: string) => Promise<Array<{ title: string; snippet: string }>>): Promise<TickerCheck> {
  if (companies.length) { const r = checkWithSec(ticker, asset, companies); if (r) return r; }
  const key = `tickercheck:${nameWords(asset).join(' ')}|${ticker ?? ''}`;
  const hit = db.kvGet<TickerCheck>(key, 30 * 86_400_000);
  if (hit) return hit;
  const name = asset.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').split(/\s+-\s+/)[0].replace(/\s+/g, ' ').trim();
  const res = await search(`${name} stock ticker symbol`).catch(() => []);
  const r = checkWithSearch(ticker, asset, res.map((x) => `${x.title ?? ''} ${x.snippet ?? ''}`), companies)
    ?? { ticker, status: 'unverified' as const, via: 'none' as const, note: res.length ? 'web search did not confirm the ticker' : 'no web results' };
  if (res.length) db.kvSet(key, r); // retry later when the search itself failed
  return r;
}
