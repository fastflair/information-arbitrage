/**
 * On-demand research for one ranked stock (dashboard "Research" button): recent headlines naming the company,
 * its recent SEC filings, and a short AI read of the business catalyst and the main risk. Cached 24 h in kv.
 * Without the LLM (no key, or the daily budget is spent) it still returns the headlines and filings.
 */
import type { Ctx } from '../context.ts';
import { getJson, getText } from '../lib/http.ts';
import { namesCompany } from '../data/relatedMarkets.ts';
import type { Highlight } from './highlights.ts';

export interface StockResearch { ticker: string; at: string; news: Array<{ title: string; date: string; link: string; source: string }>; filings: Array<{ form: string; date: string; url: string; what: string }>; catalyst: string | null; risk: string | null; watch: string | null; ai: boolean }

const KEY_FORMS = /^(8-K|10-Q|10-K|S-1|S-3|424B\d|6-K|20-F|SC 13D)/;
const unxml = (s: string) => s.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

export async function researchStock(ctx: Ctx, h: Highlight, force = false): Promise<StockResearch> {
  const key = `stock:research:${h.ticker}`;
  if (!force) { const hit = ctx.db.kvGet<StockResearch>(key, 24 * 3_600_000); if (hit) return hit; }
  const out: StockResearch = { ticker: h.ticker, at: new Date().toISOString(), news: [], filings: [], catalyst: null, risk: null, watch: null, ai: false };
  try {
    const rss = await getText(`https://news.google.com/rss/search?q=${encodeURIComponent(`"${h.company}" when:45d`)}&hl=en-US&gl=US&ceid=US:en`, { retries: 1 });
    for (const it of rss.matchAll(/<item>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<link>([\s\S]*?)<\/link>[\s\S]*?<pubDate>([\s\S]*?)<\/pubDate>(?:[\s\S]*?<source[^>]*>([\s\S]*?)<\/source>)?/g)) {
      const title = unxml(it[1]);
      if (!namesCompany(title, h.company, h.ticker)) continue;
      out.news.push({ title, date: new Date(it[3]).toISOString().slice(0, 10), link: it[2], source: unxml(it[4] ?? '') });
      if (out.news.length >= 8) break;
    }
  } catch { /* news unavailable */ }
  const cik = await ctx.sec.cikFor(h.ticker).catch(() => null);
  if (cik && ctx.sec.enabled) {
    try {
      const j = await getJson<any>(`https://data.sec.gov/submissions/CIK${String(cik).padStart(10, '0')}.json`, { userAgent: ctx.sec.userAgent, retries: 1 });
      const r = j?.filings?.recent ?? {};
      const since = new Date(Date.now() - 120 * 86_400_000).toISOString().slice(0, 10);
      for (let i = 0; i < (r.form?.length ?? 0) && out.filings.length < 8; i++) {
        if (!KEY_FORMS.test(r.form[i]) || r.filingDate[i] < since) continue;
        out.filings.push({ form: r.form[i], date: r.filingDate[i], what: r.primaryDocDescription?.[i] || r.items?.[i] || '', url: `https://www.sec.gov/Archives/edgar/data/${cik}/${String(r.accessionNumber[i]).replace(/-/g, '')}/${r.primaryDocument[i]}` });
      }
    } catch { /* EDGAR unavailable */ }
  }
  if (ctx.llm.available) {
    try {
      const r = await ctx.llm.json<{ catalyst?: string; risk?: string; watch?: string }>(
        'You help a trader decide which stock charts to study. Given an insider or congressional buy, the price setup and recent headlines and SEC filings, return JSON ' +
        '{"catalyst":"1–2 sentences: the concrete business event that could move the stock (a contract, product, guidance, financing), citing the headline or filing it comes from; say \\"no clear business catalyst in the headlines\\" if none","risk":"one sentence: the main thing that could go wrong, from the filings or headlines","watch":"one sentence: the next concrete event or number to watch"}. ' +
        'Use only the facts given. No price targets, no advice to buy or sell.',
        JSON.stringify({ ticker: h.ticker, company: h.company, sector: h.sector, whyHere: h.dossier.whyHere, priceSetup: h.dossier.whyCall, headlines: out.news.map((n) => `${n.date} ${n.title} (${n.source})`), filings: out.filings.map((f) => `${f.date} ${f.form} ${f.what}`) }),
        900, 'low');
      out.catalyst = r.catalyst ? String(r.catalyst).slice(0, 400) : null; out.risk = r.risk ? String(r.risk).slice(0, 300) : null; out.watch = r.watch ? String(r.watch).slice(0, 300) : null;
      out.ai = true;
    } catch (e) { ctx.log(`stock research ${h.ticker}: ${(e as Error).message}`); }
  }
  ctx.db.kvSet(key, out);
  return out;
}

/** Research cached for the state snapshot. */
export const cachedResearch = (ctx: Ctx, ticker: string) => ctx.db.kvGet<StockResearch>(`stock:research:${ticker}`, 24 * 3_600_000);
