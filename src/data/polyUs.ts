/**
 * Links to Polymarket US (polymarket.us), the venue we trade on, for markets we see on polymarket.com.
 *
 * The two sites list different markets under different slugs (polymarket.com `nhl-sj-lak-2026-12-09` is
 * polymarket.us `nhl-sj-la-2026-12-09`), and not every market exists on both. So we keep an index of Polymarket
 * US events (public gateway API, no key, refreshed every 30 min; events stay in it 10 days after they leave the
 * active list so finished games still link) and match:
 *   1. the same event slug;
 *   2. games: same league and date, team codes equal or one a prefix of the other (lak ~ la), either order;
 *   3. other events: the title's words mostly found in a US event's title / market questions, every number included,
 *      and the proper names (cities, people, teams, tickers) the same on both sides: Shanghai never links to NYC.
 * No match: a polymarket.us search for the market's title.
 *
 * Pages: games are /sports/<league>/<slug>, everything else /event/<slug> (a wrong slug loads an empty page).
 */
import type { DB } from '../db.ts';
import { getJson } from '../lib/http.ts';

const GATEWAY = 'https://gateway.polymarket.us/v1';
const SITE = 'https://polymarket.us';
const KEY = 'polyus:index';
const KEEP_MS = 10 * 86_400_000;

/** One US event: slug, words of its title and market questions, and for games league / date / team codes. */
export interface UsEvent { s: string; w: string; p?: string; g?: string; d?: string; a?: string; b?: string; seen: number }
interface Index { at: string; events: UsEvent[] }

const GAME = /^([a-z0-9]+)-([a-z0-9]+)-([a-z0-9]+)-(\d{4}-\d{2}-\d{2})$/;
const STOP = new Set(['will', 'the', 'and', 'for', 'with', 'from', 'that', 'this', 'than', 'what', 'who', 'which', 'by', 'of', 'on', 'in', 'to', 'be', 'a', 'an', 'or', 'at', 'is', 'vs', 'before', 'after', 'end', 'any']);

/** Pure: lower-case words and numbers (commas and $ dropped: "$35,000" → "35000"), stop words removed. */
export function words(text: string): string[] {
  return (text.toLowerCase().replace(/(\d),(\d)/g, '$1$2').match(/[a-z0-9.]+/g) ?? []).map((w) => w.replace(/\.+$/, '')).filter((w) => w.length > 1 && !STOP.has(w));
}

const COMMON_CAPS = new Set(['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'yes', 'no', 'over', 'under', 'up', 'down', 'spread', 'total', 'map', 'winner', 'game', 'o/u', 'q1', 'q2', 'q3', 'q4']);
/** Pure: proper names in a title: capitalised words after the first, months / days / market words left out. */
export function properWords(text: string): string[] {
  const caps = (text.match(/[A-Za-z][A-Za-z0-9'’.&-]*/g) ?? []).slice(1).filter((w) => /^[A-Z]/.test(w));
  return [...new Set(caps.flatMap((w) => words(w.replace(/['’]s$/, ''))).filter((w) => !COMMON_CAPS.has(w)))];
}

/** Pure: a game slug's parts, or null. */
export function gameParts(slug: string): { g: string; a: string; b: string; d: string } | null {
  const m = GAME.exec(slug);
  return m ? { g: m[1], a: m[2], b: m[3], d: m[4] } : null;
}

const codeEq = (x: string, y: string) => x === y || x.startsWith(y) || y.startsWith(x);

/** Pure: the matching US event for a polymarket.com market, or null. */
export function matchUs(events: UsEvent[], eventSlug: string, title: string): UsEvent | null {
  const exact = events.find((e) => e.s === eventSlug);
  if (exact) return exact;
  const gp = gameParts(eventSlug);
  if (gp) {
    return events.find((e) => e.g === gp.g && e.d === gp.d && e.a && e.b
      && ((codeEq(e.a, gp.a) && codeEq(e.b, gp.b)) || (codeEq(e.a, gp.b) && codeEq(e.b, gp.a)))) ?? null;
  }
  const want = [...new Set(words(title))];
  if (want.length < 3) return null;
  const nums = want.filter((w) => /\d/.test(w));
  const names = properWords(title), wantSet = new Set(want);
  let best: UsEvent | null = null, bestScore = 0;
  for (const e of events) {
    if (e.g) continue;
    const have = new Set(e.w.split(' '));
    if (!nums.every((n) => have.has(n)) || !names.every((n) => have.has(n))) continue;
    if ((e.p ?? '').split(' ').filter(Boolean).some((n) => !wantSet.has(n))) continue; // a name only the US event has
    const score = want.filter((w) => have.has(w)).length / want.length;
    if (score > bestScore) { best = e; bestScore = score; }
  }
  return bestScore >= 0.75 ? best : null;
}

/** Pure: the page for a US event. */
export const usEventUrl = (e: UsEvent) => e.g ? `${SITE}/sports/${e.g}/${e.s}` : `${SITE}/event/${e.s}`;
/** Pure: a polymarket.us search for a market's title (game spreads / totals search on the teams). */
export const usSearchUrl = (title: string) => {
  // "Event name: A vs. B (detail)" searches on "A vs. B": the event name alone finds the series' other, older matches.
  const vs = title.match(/:\s*([^:()]+?\s+vs\.?\s+[^:()]+?)\s*(?:\(|$)/i);
  const q = vs ? vs[1] : title.replace(/^(Spread|Total|O\/U)[^:]*:\s*/i, '').replace(/\s*[:(].*$/, '').replace(/^Will\s+/i, '').replace(/\?$/, '');
  return `${SITE}/search?q=${encodeURIComponent(q.trim().slice(0, 80))}`;
};

// Per-process cache of the index, reloaded when the stored copy changes.
let loaded: { stamp: string; events: UsEvent[]; memo: Map<string, { url: string; exact: boolean }> } | null = null;
let checkedAt = 0;
function index(db: DB): typeof loaded {
  if (loaded && Date.now() - checkedAt < 60_000) return loaded;
  checkedAt = Date.now();
  const row = db.raw.prepare('SELECT updated_at FROM kv WHERE key = ?').get(KEY) as { updated_at: string } | undefined;
  if (!row) return loaded;
  if (loaded?.stamp !== row.updated_at) loaded = { stamp: row.updated_at, events: db.kvGet<Index>(KEY)?.events ?? [], memo: new Map() };
  return loaded;
}

/** polymarket.us link for a polymarket.com market (event slug + title). exact = a matching US event was found. */
export function usLink(db: DB, eventSlug: string | null | undefined, title: string | null | undefined): { url: string; exact: boolean } {
  const ix = index(db), t = title ?? '';
  const k = `${eventSlug}|${t}`;
  const hit = ix?.memo.get(k);
  if (hit) return hit;
  const e = ix && eventSlug ? matchUs(ix.events, eventSlug, t) : null;
  const out = e ? { url: usEventUrl(e), exact: true } : { url: usSearchUrl(t || eventSlug || ''), exact: false };
  ix?.memo.set(k, out);
  if (ix && ix.memo.size > 20_000) ix.memo.clear();
  return out;
}

/** The event slug in a polymarket.com event link (https://polymarket.com/event/<slug>[/<market>]). */
export const comEventSlug = (link: string | null | undefined) => /polymarket\.com\/event\/([^/?#]+)/.exec(link ?? '')?.[1] ?? null;

interface GatewayEvent { slug: string; title?: string; markets?: Array<{ question?: string }> }

/** Page through active Polymarket US events and store the index. ~10 free requests. */
export async function refreshUsIndex(db: DB): Promise<number> {
  const now = Date.now();
  const prev = new Map((db.kvGet<Index>(KEY)?.events ?? []).filter((e) => now - e.seen < KEEP_MS).map((e) => [e.s, e]));
  for (let offset = 0; offset < 20_000; offset += 500) {
    const page = (await getJson<{ events?: GatewayEvent[] }>(`${GATEWAY}/events?active=true&closed=false&limit=500&offset=${offset}`, { retries: 1 })).events ?? [];
    for (const ev of page) {
      const gp = gameParts(ev.slug);
      const text = [ev.title ?? '', ...(ev.markets ?? []).map((m) => m.question ?? '')].join(' ');
      prev.set(ev.slug, { s: ev.slug, w: [...new Set(words(text))].join(' ').slice(0, 600), p: properWords(ev.title ?? '').join(' '), ...(gp ?? {}), seen: now });
    }
    if (page.length < 500) break;
  }
  db.kvSet(KEY, { at: new Date().toISOString(), events: [...prev.values()] } satisfies Index);
  checkedAt = 0;
  return prev.size;
}

// ── Polymarket US prices ───────────────────────────────────────────────────────────────────────────────────────────
/** A US market as the gateway returns it (the fields we read). For the 'long' side quote.value is its best ask; the
 * other side's quote.value is 1 − the long side's best bid, i.e. the ask for buying that side. */
export interface UsMarket {
  slug: string; question?: string; marketType?: string; sportsMarketType?: string; line?: number | null; active?: boolean; closed?: boolean;
  marketSides?: Array<{ description?: string; long?: boolean; price?: string; quote?: { value?: string }; tradable?: boolean }>;
}
export type UsQuote = { status: 'ok'; ask: number; market: string; side: string } | { status: 'missing'; why: string } | { status: 'unchecked'; why: string };

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
/** Pure: does a team label ("TBL Lightning", "Lightning") name the same team as `name`? Last words compared. */
const sameTeam = (label: string, name: string) => {
  const a = norm(label), b = norm(name);
  if (!a || !b) return false;
  return a === b || a.endsWith(` ${b}`) || b.endsWith(` ${a}`) || a.split(' ').at(-1) === b.split(' ').at(-1);
};
const fullGame = (m: UsMarket) => !/period|half|quarter|inning|set_|map/.test(m.sportsMarketType ?? '') && !/-p\d-|-h\d-|-q\d-/.test(m.slug);
const askOf = (m: UsMarket, long: boolean): number | null => {
  const s = m.marketSides?.find((x) => !!x.long === long);
  const v = Number(s?.quote?.value);
  return s && s.tradable !== false && Number.isFinite(v) && v > 0 && v < 1 ? v : null;
};

/**
 * Pure: the polymarket.us ask for a polymarket.com market + outcome, from the US event's markets. Handles full-game
 * moneylines, totals (O/U line) and spreads; anything else (halves, periods, draws, props, combos) is 'unchecked'.
 */
export function usQuoteFor(markets: UsMarket[], title: string, outcome: string): UsQuote {
  const t = title.trim(), o = outcome.trim();
  if (/\bAND\b/.test(t) || /\b(1h|2h|1st|2nd|half|q[1-4]|quarter|period|inning|map \d|game \d|set \d|f5)\b/i.test(t) || /draw/i.test(t)) return { status: 'unchecked', why: 'market type not compared' };
  const live = markets.filter((m) => m.active !== false && !m.closed && fullGame(m));
  const ok = (m: UsMarket, long: boolean, side: string): UsQuote => {
    const ask = askOf(m, long);
    return ask === null ? { status: 'missing', why: `no ask for ${side} on polymarket.us` } : { status: 'ok', ask, market: m.slug, side };
  };
  const tot = /\bO\/U\s*(\d+(?:\.\d+)?)/i.exec(t);
  if (tot && /^(over|under)$/i.test(o)) {
    const line = Number(tot[1]);
    const m = live.find((x) => x.marketType === 'totals' && Number(x.line) === line);
    return m ? ok(m, /^over$/i.test(o), `${o} ${line}`) : { status: 'missing', why: `polymarket.us has no full-game ${line} total` };
  }
  const sp = /^spread:?\s*(.+?)\s*\(([+-]?\d+(?:\.\d+)?)\)/i.exec(t);
  if (sp) {
    const named = sp[1], L = Number(sp[2]), pickNamed = sameTeam(o, named);
    for (const m of live.filter((x) => x.marketType === 'spreads')) {
      const first = /will (?:the )?(.+?) cover/i.exec(m.question ?? '')?.[1] ?? '';
      const longLine = Number(m.marketSides?.find((s) => s.long)?.description);
      if (!first || !Number.isFinite(longLine)) continue;
      if (sameTeam(first, named) && longLine === L) return ok(m, pickNamed, `${o} ${pickNamed ? L : -L}`);
      if (!sameTeam(first, named) && longLine === -L) return ok(m, !pickNamed, `${o} ${pickNamed ? L : -L}`);
    }
    return { status: 'missing', why: `polymarket.us has no full-game ${named} ${L} spread` };
  }
  if (/\bvs\.?\b/i.test(t) && !/^(yes|no)$/i.test(o)) {
    const m = live.find((x) => x.marketType === 'moneyline');
    if (!m) return { status: 'missing', why: 'polymarket.us has no game-winner market' };
    const side = m.marketSides?.find((s) => sameTeam(s.description ?? '', o));
    return side ? ok(m, !!side.long, o) : { status: 'missing', why: `no ${o} side in the polymarket.us game-winner market` };
  }
  return { status: 'unchecked', why: 'market type not compared' };
}

/** Live polymarket.us ask for a polymarket.com market + outcome. */
export async function usQuote(db: DB, eventSlug: string, title: string, outcome: string): Promise<UsQuote> {
  const ix = index(db);
  if (!ix) return { status: 'unchecked', why: 'polymarket.us index not loaded yet' };
  const e = matchUs(ix.events, eventSlug, title);
  if (!e) return gameParts(eventSlug) ? { status: 'missing', why: 'game not listed on polymarket.us' } : { status: 'unchecked', why: 'no matching polymarket.us event' };
  const j = await getJson<{ event?: { markets?: UsMarket[] } }>(`${GATEWAY}/events/slug/${encodeURIComponent(e.s)}`, { retries: 1 }).catch(() => null);
  if (!j?.event?.markets) return { status: 'unchecked', why: 'polymarket.us did not answer' };
  return usQuoteFor(j.event.markets, title, outcome);
}
