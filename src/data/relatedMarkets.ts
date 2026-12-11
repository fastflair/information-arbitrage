/**
 * Stock-trade review: for one insider/Congress buy, find Polymarket markets that bear on it and show what they
 * (and the watched whales) did between the trade date and today. DISPLAY-ONLY: nothing here changes a score.
 *
 * Two kinds of link:
 *   company  - an open market naming the company (rare: most congressional buys are mid-caps nobody bets on)
 *   policy   - open markets for the policy events that move the stock's sector and the member's committee sectors
 *              (config `related.sectorQueries`, editable)
 * Sources: Gamma public-search (markets), Polymarket v2 prices-history (odds at the trade, the disclosure and now), local whale_trades (watched wallets,
 * kept 30 days), Yahoo daily closes for the stock. All free; results cached 30 minutes per signal.
 */
import type { Ctx } from '../context.ts';
import type { Scored } from '../types.ts';
import { getJson } from '../lib/http.ts';
import { usLink } from './polyUs.ts';
import { noiseMarket } from '../bots/whales.ts';
import { dailyHistory } from './prices.ts';
import { priceHistory } from './polyPrices.ts';

const GAMMA = 'https://gamma-api.polymarket.com';
const DAY = 86_400;

/** Pure: "Datadog, Inc. - Class A Common Stock (DDOG) [ST]" -> "Datadog". */
export function companyName(subject: string): string {
  let n = subject.replace(/^\$?[A-Z.]+\s+—\s+/, '').split(/\s+-\s+|\s+\(/)[0];
  n = n.replace(/,?\s+(Inc\.?|Incorporated|Corporation|Corp\.?|Co\.?|Company|Ltd\.?|Limited|plc|PLC|N\.V\.|S\.A\.|SE|AG|Holdings?|Group|Class [A-Z]|Common Stock|& Company|& Co\.?)\b.*$/i, '');
  return n.replace(/[.,]+$/, '').trim();
}

/** Pure: does an event title name the company? Whole-name, word-bounded (so "Liberty Media" never matches "World Liberty"). */
export function namesCompany(title: string, name: string, ticker: string): boolean {
  if (name.length < 3) return false;
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z])${esc(name)}([^A-Za-z]|$)`, 'i').test(title) || new RegExp(`\\(${esc(ticker)}\\)`).test(title);
}

/** Pure: every query word starts a title word ("chip export" ~ "Chips export controls"); words of 3 letters or fewer must match exactly. */
export function titleMatches(title: string, query: string): boolean {
  const words = title.toLowerCase().split(/[^a-z0-9$]+/).filter(Boolean);
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((q) => words.some((w) => (q.length <= 3 ? w === q : w.startsWith(q)))); // short words (ACA, FDA, Fed) must match whole
}

/** Pure: interleave lists so each gets a turn (round-robin), dropping duplicates by key. */
export function interleave<T>(lists: T[][], key: (t: T) => string, max: number): T[] {
  const out: T[] = [], seen = new Set<string>();
  for (let i = 0; out.length < max && lists.some((l) => i < l.length); i++) {
    for (const l of lists) { const t = l[i]; if (t && !seen.has(key(t)) && out.length < max) { seen.add(key(t)); out.push(t); } }
  }
  return out;
}

/** Pure: probability on or before a unix time from a daily history; null if the market did not exist yet. */
export function priceAt(history: Array<{ t: number; p: number }>, ts: number): number | null {
  let p: number | null = null;
  for (const h of history) { if (h.t <= ts + DAY) p = h.p; else break; }
  return p;
}

interface GammaMarket { question: string; conditionId: string; clobTokenIds: string; outcomes: string; outcomePrices: string; closed: boolean; volumeNum?: number; groupItemTitle?: string; endDate?: string }
interface GammaEvent { title: string; slug: string; closed: boolean; volume?: number; volume1mo?: number; endDate?: string; startDate?: string; createdAt?: string; tags?: Array<{ slug?: string }>; markets?: GammaMarket[] }

export interface RelatedMarket {
  link: 'company' | 'policy'; why: string; event: string; question: string; slug: string; url: string; conditionId: string; outcome: string;
  oddsAtTrade: number | null; oddsAtDisclosure: number | null; oddsNow: number | null; listedAfterTrade: boolean; endDate: string | null;
  whales: { yesNet: number; noNet: number; wallets: number; since: string } | null;
}

const search = async (q: string): Promise<GammaEvent[]> =>
  (await getJson<{ events?: GammaEvent[] }>(`${GAMMA}/public-search?q=${encodeURIComponent(q)}&limit_per_type=6&events_status=active`, { retries: 1 }).catch(() => ({ events: [] }))).events ?? [];

const cache = new Map<string, { at: number; value: unknown }>();

export async function reviewSignal(ctx: Ctx, s: Scored) {
  const hit = cache.get(s.id);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.value;
  const { cfg, db } = ctx;
  const o = cfg.related;
  const ticker = s.ticker!;
  const tradeDate = s.source === 'dip' ? String(s.data.originalTradeDate ?? s.eventDate) : s.eventDate;
  const tradeTs = Math.floor(Date.parse(tradeDate.slice(0, 10) + 'T00:00:00Z') / 1000);
  const discTs = Math.floor(Date.parse((s.filedDate || s.detectedAt).slice(0, 10) + 'T00:00:00Z') / 1000);

  // Stock: closes since the trade, entry / disclosure / now.
  const bars = await dailyHistory(ticker, tradeDate.slice(0, 10));
  const after = bars.filter((b) => b.date >= tradeDate.slice(0, 10));
  const at = (d: string) => after.find((b) => b.date >= d.slice(0, 10))?.close ?? null;
  const entry = after[0]?.close ?? null, atDisc = at(s.filedDate || s.detectedAt), last = after.at(-1)?.close ?? null;
  const pctFrom = (a: number | null, b: number | null) => (a && b ? Math.round((b / a - 1) * 1000) / 10 : null);

  // Sectors: the stock's (looked up now if it was unknown) plus the member's committee sectors.
  let sector = s.sector;
  if (!sector || sector === 'unknown') sector = (await ctx.sec.sectorForTicker(ticker).catch(() => null)) ?? null;
  const committeeSectors = (s.data.committeeSectors as string[] | undefined) ?? [];
  const sectors = [...new Set([sector, ...committeeSectors].filter((x): x is string => !!x && x !== 'unknown'))];

  // Candidate events. Company markets first (max 3 events); then policy events per sector, the stock's own sector
  // and committee/sector overlaps first, taken round-robin so no single sector crowds the others out.
  // Within a query: the title must contain the query words, and events that already existed on the trade date
  // (so odds then vs now can be compared) come before newer ones, then by volume.
  const name = companyName(s.subject);
  const usable = (e: GammaEvent) => !e.closed && !noiseMarket({ slug: e.slug, eventSlug: e.slug, title: e.title }, cfg.whales.excludeSlugPrefixes) && !(e.tags ?? []).some((t) => t.slug === 'sports');
  const existedAtTrade = (e: GammaEvent) => Date.parse(e.startDate || e.createdAt || '') <= tradeTs * 1000;
  const rank = (a: GammaEvent, b: GammaEvent) => Number(existedAtTrade(b)) - Number(existedAtTrade(a)) || (b.volume1mo ?? b.volume ?? 0) - (a.volume1mo ?? a.volume ?? 0);
  type Pick = { link: 'company' | 'policy'; why: string; e: GammaEvent };
  const company: Pick[] = (await search(name)).filter((e) => usable(e) && namesCompany(e.title, name, ticker)).sort(rank).slice(0, 3)
    .map((e) => ({ link: 'company' as const, why: `names ${name}`, e }));
  const order = [...sectors].sort((a, b) => Number(b === sector) + Number(committeeSectors.includes(b)) - Number(a === sector) - Number(committeeSectors.includes(a)));
  const perSector: Pick[][] = [];
  for (const sec of order) {
    const why = sec === sector && committeeSectors.includes(sec) ? `${sec}: the stock's sector and the member's committee` : sec === sector ? `stock's sector: ${sec}` : `member's committee oversees ${sec}`;
    const list: Pick[] = [];
    for (const q of o.sectorQueries[sec] ?? []) {
      for (const e of (await search(q)).filter((e) => usable(e) && titleMatches(e.title, q)).sort(rank).slice(0, o.eventsPerQuery)) list.push({ link: 'policy', why: `${why} · “${q}”`, e });
    }
    perSector.push(list);
  }
  const picked = interleave([company, ...perSector], (p) => p.e.slug, o.maxMarkets);

  // One open, still-uncertain market per event (the most traded); daily odds; watched-wallet flow since the trade.
  const whaleSince = Math.max(tradeTs, Math.floor(Date.now() / 1000) - 30 * DAY);
  const archiveStart = (db.raw.prepare('SELECT MIN(ts) t FROM whale_trades').get() as { t: number | null }).t;
  const markets: RelatedMarket[] = [];
  for (const { link, why, e } of picked) {
    const best = (e.markets ?? []).filter((m) => !m.closed).map((m) => ({ m, yes: Number(JSON.parse(m.outcomePrices || '[]')[0]) }))
      .filter((x) => x.yes > 0.02 && x.yes < 0.98).sort((a, b) => (b.m.volumeNum ?? 0) - (a.m.volumeNum ?? 0))[0];
    if (!best) continue;
    const { m, yes } = best;
    const tokens: string[] = JSON.parse(m.clobTokenIds || '[]'), outcomes: string[] = JSON.parse(m.outcomes || '[]');
    if (!tokens[0]) continue;
    // Only three moments are needed (the trade, the disclosure, now), so fetch a short hourly window around each.
    const nowS = Math.floor(Date.now() / 1000), around = (ts: number) => priceHistory(tokens[0], Math.min(ts, nowS) - 2 * 86_400, Math.min(ts + 86_400, nowS));
    const hist = [...new Map([...(await around(tradeTs)), ...(await around(discTs)), ...(await around(nowS))].map((x) => [x.t, x])).values()].sort((a, b) => a.t - b.t);
    const oddsAtTrade = priceAt(hist, tradeTs);
    const flows = db.raw.prepare("SELECT token_id, SUM(CASE WHEN side = 'BUY' THEN size * price ELSE -size * price END) net, COUNT(*) n FROM whale_trades WHERE condition_id = ? AND ts >= ? GROUP BY token_id")
      .all(m.conditionId, whaleSince) as Array<{ token_id: string; net: number; n: number }>;
    const net = (tok: string) => Math.round(flows.find((f) => f.token_id === tok)?.net ?? 0);
    markets.push({
      link, why, event: e.title, question: m.question, slug: e.slug, url: usLink(db, e.slug, m.question || e.title).url, conditionId: m.conditionId, outcome: outcomes[0] ?? 'Yes',
      oddsAtTrade, oddsAtDisclosure: priceAt(hist, discTs), oddsNow: hist.at(-1)?.p ?? yes, listedAfterTrade: oddsAtTrade === null, endDate: (m.endDate ?? e.endDate ?? '').slice(0, 10) || null,
      whales: flows.length ? { yesNet: net(tokens[0]), noNet: net(tokens[1] ?? ''), wallets: flows.reduce((a, f) => a + f.n, 0), since: new Date(whaleSince * 1000).toISOString().slice(0, 10) } : null,
    });
  }

  const value = {
    id: s.id, source: s.source, ticker, company: name, actor: s.actor, role: s.role, amount: s.data.amount ?? null, usdMin: s.usdMin, usdMax: s.usdMax,
    tradeDate: tradeDate.slice(0, 10), disclosed: (s.filedDate || s.detectedAt).slice(0, 10), lagDays: s.data.lagDays ?? null, link: s.link, score: s.score,
    sector, committeeSectors, committees: s.data.committees ?? [],
    stock: { entry, atDisclosure: atDisc, last, sinceTradePct: pctFrom(entry, last), sinceDisclosurePct: pctFrom(atDisc, last), tradeToDisclosurePct: pctFrom(entry, atDisc),
      series: after.slice(-260).map((b) => ({ d: b.date, c: Math.round(b.close * 100) / 100 })) },
    markets,
    whaleArchiveSince: archiveStart ? new Date(archiveStart * 1000).toISOString().slice(0, 10) : null,
  };
  cache.set(s.id, { at: Date.now(), value });
  if (cache.size > 300) cache.delete(cache.keys().next().value!);
  return value;
}
