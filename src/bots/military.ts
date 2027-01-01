/**
 * MILITARY WATCH: new Polymarket accounts betting on military action (strikes, invasions, captures, ceasefires).
 *
 * Before the US strike on Cuba (28 Dec 2026) 61 new accounts bet about $17K in total, many within an hour of being
 * created and never again; the clearest one put in $1,127 seventy minutes before the announcement. The ordinary
 * new-wallet rule (≥ $10K from one wallet) sees none of that, so this watch works on small bets and looks at two things:
 *   bet    — one new account whose own bet stands out (a tip-off to look at the bet itself)
 *   intel  — several new accounts on the same side of the same theater within a day or so (a warning about the event)
 * Only one-sided bets count: an account that bought both directions in a theater is hedging and is left out, and a theater
 * where new accounts are split between escalation and calm gives no warning for either side.
 * Everything is public data; an account's age is the `createdAt` of its public profile. New does not mean informed:
 * these markets also draw new users whenever they are in the news.
 */
import type { Ctx } from '../context.ts';
import type { Signal } from '../types.ts';
import { getJson } from '../lib/http.ts';
import { DATA_API, noiseMarket, polyUrl, type WhaleTrade } from './whales.ts';

export const MILITARY_DEFAULTS = {
  enabled: true,
  /** An account is new when its bet comes within this many hours of its creation. */
  maxAgeHours: 24,
  minUsd: 100, minPrice: 0.02, maxPrice: 0.6,
  /** Bet alert: one new account with at least this much on one outcome; more where new accounts are an everyday sight. */
  betMinUsd: 1000, betMinUsdBusy: 5000, busyPerDay: 3, betMaxAgeHours: 6, betMaxPrice: 0.35,
  /** Intelligence alert: new accounts and dollars on one side of a theater in the window, and at least `intelSurge` × the normal number. */
  intelWindowHours: 24, intelMinWallets: 5, intelMinUsd: 1500, intelSurge: 3, intelCooldownHours: 24,
  /** One-sided: the side needs at least this many times the new accounts AND the dollars of the opposite side in the window. */
  intelOneSided: 3,
  /** "Normal" = the average day over this many days before the window (needs `baselineMinDays` of history; never below 0.5 a day). */
  baselineDays: 14, baselineMinDays: 3,
};
export type MilitaryOpts = typeof MILITARY_DEFAULTS;
export const militaryOpts = (ctx: Ctx): MilitaryOpts => ({ ...MILITARY_DEFAULTS, ...(ctx.cfg.whales.military ?? {}) });

// ── Which markets ──────────────────────────────────────────────────────────────────────────────────────────────────
/** Pattern → theater. Leaders and armed groups stand for the place they belong to. */
const PLACES: Array<[RegExp, string]> = ([
  ['cuban?|havana|d[ií]az-canel|castro', 'Cuba'], ['iran(?:ian)?|tehran|khamenei|hormuz|kharg', 'Iran'], ['venezuelan?|caracas|maduro|delcy', 'Venezuela'],
  ['gaza|hamas|rafah|west bank', 'Gaza'], ['lebanon|beirut|hezbollah', 'Lebanon'], ['yemen|houthis?|sanaa', 'Yemen'], ['syrian?|damascus', 'Syria'], ['iraqi?|baghdad', 'Iraq'],
  ['israeli?|tel aviv', 'Israel'], ['taiwan(?:ese)?', 'Taiwan'], ['north korean?|dprk|kim jong[ -]un', 'North Korea'], ['south korean?', 'South Korea'], ['ukrain(?:e|ian)|kyiv|crimean?', 'Ukraine'],
  ['russian?|putin|moscow', 'Russia'], ['china|chinese', 'China'], ['pakistani?', 'Pakistan'], ['indian?', 'India'], ['afghanistan|taliban', 'Afghanistan'],
  ['saudi arabian?|saudi|riyadh|king khalid', 'Saudi Arabia'], ['qatar', 'Qatar'], ['uae|emirates', 'UAE'], ['kuwait', 'Kuwait'], ['bahrain', 'Bahrain'], ['oman', 'Oman'], ['gulf state', 'Gulf states'], ['jordan', 'Jordan'], ['egypt', 'Egypt'],
  ['turkey|t[uü]rkiye', 'Turkey'], ['mexic(?:o|an)', 'Mexico'], ['colombian?', 'Colombia'], ['ecuador', 'Ecuador'], ['nicaragua', 'Nicaragua'], ['haiti', 'Haiti'], ['guyana', 'Guyana'], ['panama', 'Panama'], ['latin american?', 'Latin America'],
  ['greenland', 'Greenland'], ['nigerian?', 'Nigeria'], ['somalia', 'Somalia'], ['south sudan|sudan', 'Sudan'], ['ethiopia', 'Ethiopia'], ['eritrea', 'Eritrea'], ['libya', 'Libya'], ['mali', 'Mali'], ['congo|drc', 'Congo'], ['rwanda', 'Rwanda'],
  ['armenia', 'Armenia'], ['azerbaijan', 'Azerbaijan'], ['nato', 'NATO'], ['poland', 'Poland'], ['estonia|latvia|lithuania|baltics?', 'Baltics'], ['moldova|transnistria', 'Moldova'], ['belarus', 'Belarus'], ['kosovo', 'Kosovo'], ['serbia', 'Serbia'],
  ['philippines?', 'Philippines'], ['japan', 'Japan'], ['cambodia', 'Cambodia'], ['thailand', 'Thailand'], ['myanmar', 'Myanmar'],
] as Array<[string, string]>).map(([p, name]) => [new RegExp(`(?<![\\p{L}\\d])(?:${p})(?![\\p{L}\\d])`, 'giu'), name]);

const ACTION = /\b(?:air ?strikes?|strikes?|struck|attacks?|invades?|invasion|military (?:action|operations?|offensive|clash|intervention)|bombs?|bombing|missiles?|declares? war|war (?:on|with)|ground (?:troops|operation|offensive|invasion)|boots on the ground|troops|forces enter|blockade|airspace|nuclear (?:weapon|strike|detonation)|mobili[sz]ation|seizes?|special forces)\b/i;
const REMOVAL = /\b(?:captured?|in (?:us|u\.s\.) custody|killed|assassinated|coup|regime (?:fall|change)|ousted)\b/i;
/** Leaders whose removal was, or would most likely be, a military operation: "Maduro out by …". */
const LEADER_OUT = /\b(?:maduro|delcy rodr[ií]guez|khamenei|d[ií]az-canel|ra[uú]l castro|kim jong[ -]un)\b.*\bout\b/i;
const CALM = /\b(?:cease-?fire|truce|peace (?:deal|agreement|treaty)|end of military operations|end of (?:the |an? )?(?:\w+ )?blockade)\b/i;
/** Not about the fighting itself: labour and game "strikes", votes, sanctions lists, and markets about other markets' odds. */
const NOT_MILITARY = /counter-?strike|\bodds\b|\b(?:union|uaw|workers?|writers|actors|rail|nurses|teachers|port) .*strike|strike (?:price|deal|out)|military companies|war powers|resolution|condemns?|how many|cyber ?attack|heart attack|\b(?:say|accuses?|blames?|publicly state)\b|(?:next|first) leader out|strike \d+ |democrats|republicans|\bvs\.?\s/i;

export interface MilitaryMarket { theater: string; /** What a Yes bet expects. */ yes: 'escalation' | 'calm' }

/** Pure: is this a market on military action, where, and which way does Yes point? */
export function militaryMarket(title: string): MilitaryMarket | null {
  if (!title || NOT_MILITARY.test(title)) return null;
  const calm = CALM.test(title), action = ACTION.test(title) || REMOVAL.test(title) || LEADER_OUT.test(title);
  if (!calm && !action) return null;
  // The target is the place named last: "Israel … against Lebanon", "US or Israel strike Iran", "China invade Taiwan".
  let theater = '', at = -1;
  for (const [re, name] of PLACES) for (const m of title.matchAll(re)) if (m.index > at) { at = m.index; theater = name; }
  if (!theater) return null;
  if (/\brussian? (?:re)?captures?\b/i.test(title)) theater = 'Ukraine'; // towns are named, the country is not
  const negated = /\bnot\b.*\b(?:strike|attack|invade)/i.test(title), broken = /\b(?:cease-?fire|truce|deal|agreement) (?:is |to )?(?:breaks?|broken|ends?|collapses?|violated)\b/i.test(title);
  return { theater, yes: calm ? (broken ? 'escalation' : 'calm') : negated ? 'calm' : 'escalation' };
}

/** Pure: what buying this outcome expects, or null for outcomes other than Yes / No. */
export function betDirection(m: MilitaryMarket, outcome: string): 'escalation' | 'calm' | null {
  const o = outcome.toLowerCase();
  return o === 'yes' ? m.yes : o === 'no' ? (m.yes === 'calm' ? 'escalation' : 'calm') : null;
}

// ── Detection (pure) ───────────────────────────────────────────────────────────────────────────────────────────────
/** One new account's position on one outcome. `ageHours` is its age at its first buy here. */
export interface MilitaryBet {
  wallet: string; tokenId: string; conditionId: string; title: string; outcome: string; slug: string; eventSlug: string;
  theater: string; direction: 'escalation' | 'calm'; usd: number; shares: number; firstTs: number; lastTs: number; ageHours: number;
  /** The account also bought the opposite direction in this theater, at any price: a hedge, never counted. */
  hedged?: boolean;
}
export const betPrice = (b: Pick<MilitaryBet, 'usd' | 'shares'>) => b.usd / b.shares;

const inside = (b: MilitaryBet, theater: string, direction: string, o: MilitaryOpts) => b.theater === theater && b.direction === direction && !b.hedged && b.ageHours <= o.maxAgeHours;

/**
 * Pure: new accounts per day on this side of this theater before the window, or null without enough history.
 * This is what separates Cuba (0.5 a day, then 7) from Iran in January 2026 (21 a day for weeks, and no strike).
 */
export function normalPerDay(bets: MilitaryBet[], theater: string, direction: string, nowSec: number, historySince: number, o: MilitaryOpts): number | null {
  const end = nowSec - o.intelWindowHours * 3600, start = Math.max(historySince, end - o.baselineDays * 86_400), days = (end - start) / 86_400;
  if (days < o.baselineMinDays) return null;
  return Math.max(0.5, new Set(bets.filter((b) => inside(b, theater, direction, o) && b.firstTs > start && b.firstTs <= end).map((b) => b.wallet)).size / days);
}

/** Pure: does one account's bet stand out by itself? */
export const isStandout = (b: MilitaryBet, normal: number | null, o: MilitaryOpts) =>
  !b.hedged && b.usd >= (normal !== null && normal <= o.busyPerDay ? o.betMinUsd : o.betMinUsdBusy) && b.ageHours <= o.betMaxAgeHours && betPrice(b) <= o.betMaxPrice;

export interface Cluster { theater: string; direction: 'escalation' | 'calm'; bets: MilitaryBet[]; wallets: number; usd: number; normal: number }
/** Pure: the new accounts that arrived on one side of one theater in the window ending at `nowSec`, if that is a surge and the other side is quiet. */
export function findCluster(bets: MilitaryBet[], theater: string, direction: string, nowSec: number, historySince: number, o: MilitaryOpts): Cluster | null {
  const normal = normalPerDay(bets, theater, direction, nowSec, historySince, o);
  if (normal === null) return null;
  const side = (dir: string) => {
    const inWin = bets.filter((b) => inside(b, theater, dir, o) && b.firstTs > nowSec - o.intelWindowHours * 3600 && b.firstTs <= nowSec);
    return { inWin, wallets: new Set(inWin.map((b) => b.wallet)).size, usd: inWin.reduce((a, b) => a + b.usd, 0) };
  };
  const { inWin, wallets, usd } = side(direction), other = side(direction === 'calm' ? 'escalation' : 'calm');
  if (wallets < o.intelMinWallets || usd < o.intelMinUsd || wallets < o.intelSurge * normal * (o.intelWindowHours / 24)) return null;
  if (wallets < o.intelOneSided * other.wallets || usd < o.intelOneSided * other.usd) return null;
  return { theater, direction: direction as Cluster['direction'], bets: inWin.sort((a, b) => b.usd - a.usd), wallets, usd, normal };
}

// ── Live tracker ───────────────────────────────────────────────────────────────────────────────────────────────────
const GAMMA = 'https://gamma-api.polymarket.com';
const HOUR = 3600;
/** Bets older than this when first seen (start-up scan, stream outage) are recorded and counted but not pushed by themselves. */
const LATE_SEC = 3 * HOUR;

/** When an account was created (unix seconds): its public profile, else the first activity of a wallet with little history. null = not new or unknown. */
async function accountCreated(wallet: string): Promise<number | null> {
  try {
    const at = Date.parse((await getJson<{ createdAt?: string }>(`${GAMMA}/public-profile?address=${wallet}`, { retries: 2 })).createdAt ?? '');
    if (at) return at / 1000;
  } catch (e) { if (!/HTTP 404/.test((e as Error).message)) throw e; }
  const j = await getJson<{ data: Array<{ timestamp: number }>; pagination?: { has_more: boolean } }>(`${DATA_API}/activity?user=${wallet}&limit=16`, { retries: 1 });
  return j.pagination?.has_more || !j.data?.length ? null : Math.min(...j.data.map((x) => Number(x.timestamp)));
}

const rowToBet = (r: Record<string, any>): MilitaryBet => ({
  wallet: r.wallet, tokenId: r.token_id, conditionId: r.condition_id, title: r.title, outcome: r.outcome, slug: r.slug, eventSlug: r.event_slug,
  theater: r.theater, direction: r.direction, usd: r.usd, shares: r.shares, firstTs: r.first_ts, lastTs: r.last_ts, ageHours: r.age_hours, hedged: !!r.hedged,
});
/** New-account bets recorded since `sinceSec`, newest first. */
export const militaryBets = (ctx: Ctx, sinceSec: number): MilitaryBet[] =>
  (ctx.db.raw.prepare('SELECT * FROM military_bets WHERE last_ts >= ? ORDER BY last_ts DESC').all(sinceSec) as Array<Record<string, any>>).map(rowToBet);

const ageText = (h: number) => (h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : `${h < 10 ? h.toFixed(1) : Math.round(h)} h`);

function baseSignal(id: string, b: MilitaryBet, usd: number, price: number, data: Record<string, unknown>): Signal {
  const at = new Date(b.lastTs * 1000).toISOString();
  return {
    id, source: 'whale', detectedAt: new Date().toISOString(), eventDate: at, filedDate: at, actor: '', role: '', ticker: null, marketId: b.conditionId,
    subject: `${b.title} — ${b.outcome}`, side: 'buy', usdMin: Math.round(usd), usdMax: Math.round(usd), price: Math.round(price * 1000) / 1000, sector: null, link: polyUrl(b.eventSlug, b.slug),
    data: { tokenId: b.tokenId, outcome: b.outcome, slug: b.slug, theater: b.theater, direction: b.direction, ...data },
  };
}
export function betSignal(b: MilitaryBet, late: boolean): Signal {
  return {
    ...baseSignal(`mil-b:${b.wallet}:${b.tokenId}`, b, b.usd, betPrice(b), { kind: 'military-bet', ageHours: b.ageHours, wallets: [{ wallet: b.wallet, name: b.wallet.slice(0, 10), usd: Math.round(b.usd) }], ...(late ? { muted: 'found late: the bet was hours old when first seen' } : {}) }),
    actor: `New account ${b.wallet.slice(0, 10)}`, role: `created ${ageText(b.ageHours)} before the bet`,
  };
}
export function intelSignal(c: Cluster, o: MilitaryOpts): Signal {
  // Shown on the market the new accounts put the most money in; the others are counted in the text.
  const per = new Map<string, { b: MilitaryBet; usd: number; shares: number }>();
  for (const b of c.bets) { const x = per.get(b.tokenId) ?? { b, usd: 0, shares: 0 }; x.usd += b.usd; x.shares += b.shares; if (b.lastTs > x.b.lastTs) x.b = b; per.set(b.tokenId, x); }
  const main = [...per.values()].sort((a, b) => b.usd - a.usd)[0], last = Math.max(...c.bets.map((b) => b.lastTs));
  const s = baseSignal(`mil-i:${c.theater}:${c.direction}:${last}`, main.b, c.usd, main.usd / main.shares, {
    kind: 'military-intel', windowHours: o.intelWindowHours, normalPerDay: Math.round(c.normal * 10) / 10, markets: per.size, quickBets: new Set(c.bets.filter((b) => b.ageHours <= 1).map((b) => b.wallet)).size,
    lastHours: new Set(c.bets.filter((b) => b.lastTs > last - 6 * HOUR).map((b) => b.wallet)).size,
    wallets: [...new Map(c.bets.map((b) => [b.wallet, { wallet: b.wallet, name: b.wallet.slice(0, 10), usd: Math.round(b.usd) }])).values()].slice(0, 25),
  });
  return { ...s, eventDate: new Date(last * 1000).toISOString(), actor: `${c.wallets} new accounts`, role: `${c.theater}, ${c.direction}` };
}

export interface MilitaryWatch { onTrade: (t: WhaleTrade) => void; scan: (hours?: number) => Promise<{ markets: number; trades: number; bets: number }>; stop: () => void }

/** Follow trades (stream and hourly scan), keep the bets of new accounts, and pass on signals. */
export function createMilitaryWatch(ctx: Ctx, onSignals: (s: Signal[]) => Promise<unknown>, opt: { dryRun?: boolean } = {}): MilitaryWatch {
  const { db, log } = ctx, o = militaryOpts(ctx);
  const markets = new Map<string, MilitaryMarket | null>();                    // title → classification
  const created = new Map<string, number | null>();                            // wallet → account creation
  const sums = new Map<string, { t: WhaleTrade; m: MilitaryMarket; dir: 'escalation' | 'calm'; usd: number; shares: number; firstTs: number; lastTs: number }>();
  const sides = new Map<string, { dirs: Set<string>; lastTs: number }>();      // wallet|theater → directions bought, at any price and size
  const seen = new Map<string, number>();                                      // trade → time (the stream and the scan overlap)
  const queued = new Set<string>();
  let queue: Promise<unknown> = Promise.resolve(), scanning = false;
  const DAY = 86_400, SINCE = 'military:since', SCANNED = 'military:scanned';                        // history start / last completed scan (unix seconds)
  const historySince = () => db.kvGet<number>(SINCE) ?? Date.now() / 1000;
  const history = (now: number) => militaryBets(ctx, now - o.intelWindowHours * HOUR - o.baselineDays * DAY);

  const prune = setInterval(() => {
    if (scanning) return; // positions still waiting for their account check
    const old = Date.now() / 1000 - (o.intelWindowHours + 2) * HOUR;
    for (const [k, v] of sums) if (v.lastTs < old) sums.delete(k);
    for (const [k, v] of sides) if (v.lastTs < old) sides.delete(k);
    for (const [k, ts] of seen) if (ts < old) seen.delete(k);
    if (markets.size > 100_000) markets.clear();
    if (created.size > 50_000) created.clear();
  }, 10 * 60_000);
  prune.unref();

  /** Market (null = not military) and direction of a trade. */
  function classify(t: WhaleTrade): { m: MilitaryMarket; dir: 'escalation' | 'calm' } | null {
    let m = markets.get(t.title);
    if (m === undefined) { m = noiseMarket(t, ctx.cfg.whales.excludeSlugPrefixes) ? null : militaryMarket(t.title); markets.set(t.title, m); }
    const dir = m && betDirection(m, t.outcome);
    return m && dir ? { m, dir } : null;
  }

  /** Remember which way a wallet bought; a bet already on record for the opposite direction becomes a hedge. */
  function noteSide(wallet: string, theater: string, dir: string, ts: number): void {
    const k = `${wallet}|${theater}`, s = sides.get(k) ?? { dirs: new Set<string>(), lastTs: ts };
    s.lastTs = Math.max(s.lastTs, ts); sides.set(k, s);
    if (s.dirs.has(dir)) return;
    s.dirs.add(dir);
    if (db.raw.prepare('SELECT 1 FROM military_bets WHERE wallet = ? AND theater = ? AND direction <> ? LIMIT 1').get(wallet, theater, dir)) {
      s.dirs.add(dir === 'calm' ? 'escalation' : 'calm');
      db.raw.prepare('UPDATE military_bets SET hedged = 1 WHERE wallet = ? AND theater = ?').run(wallet, theater);
    }
  }

  /** A new account's earlier buys, so an opposite bet made before this process started (or missed by the stream) is known. */
  async function readSides(wallet: string): Promise<void> {
    const j = await getJson<{ data: any[] }>(`${DATA_API}/trades?user=${wallet}&limit=1000`, { retries: 2 });
    for (const r of j.data ?? []) {
      if (r.side !== 'BUY') continue;
      const c = classify({ tx: r.transaction_hash, tokenId: r.token_id, wallet, conditionId: r.condition_id, outcome: r.outcome, side: r.side, size: Number(r.size), price: Number(r.price), ts: Number(r.timestamp), title: r.title, slug: r.slug, eventSlug: r.event_slug ?? '' });
      if (c) noteSide(wallet, c.m.theater, c.dir, Number(r.timestamp));
    }
  }

  /** Add a trade to its wallet's position; true when the position needs an account-age check. */
  function add(t: WhaleTrade): string | null {
    if (!o.enabled || t.side !== 'BUY') return null;
    const c = classify(t);
    if (!c) return null;
    const { m, dir } = c;
    noteSide(t.wallet, m.theater, dir, t.ts); // before the price limits: the other leg of a hedge is often the expensive one
    if (t.price < o.minPrice || t.price > o.maxPrice) return null;
    const id = `${t.tx}:${t.tokenId}:${t.wallet}:${t.size.toFixed(2)}:${t.price.toFixed(3)}`;
    if (seen.has(id)) return null;
    seen.set(id, t.ts);
    const key = `${t.wallet}:${t.tokenId}`, s = sums.get(key) ?? { t, m, dir, usd: 0, shares: 0, firstTs: t.ts, lastTs: t.ts };
    s.usd += t.size * t.price; s.shares += t.size; s.firstTs = Math.min(s.firstTs, t.ts); s.lastTs = Math.max(s.lastTs, t.ts);
    sums.set(key, s);
    return s.usd >= o.minUsd && created.get(t.wallet) !== null ? key : null;
  }

  async function check(key: string): Promise<void> {
    queued.delete(key);
    const s = sums.get(key);
    if (!s) return;
    const w = s.t.wallet;
    if (!created.has(w)) {
      try {
        const at = await accountCreated(w);
        if (at !== null && (s.firstTs - at) / HOUR <= o.maxAgeHours) await readSides(w);
        created.set(w, at);
      } catch { return; } // asked again at its next buy; a scan retries once
    }
    const c = created.get(w);
    if (c === null || c === undefined) return;
    const ageHours = Math.max(0, (s.firstTs - c) / HOUR);
    if (ageHours > o.maxAgeHours) { created.set(w, null); return; }
    const b: MilitaryBet = { wallet: w, tokenId: s.t.tokenId, conditionId: s.t.conditionId, title: s.t.title, outcome: s.t.outcome, slug: s.t.slug, eventSlug: s.t.eventSlug, theater: s.m.theater, direction: s.dir, usd: s.usd, shares: s.shares, firstTs: s.firstTs, lastTs: s.lastTs, ageHours, hedged: (sides.get(`${w}|${s.m.theater}`)?.dirs.size ?? 0) > 1 };
    // MAX: after a restart the sums start again from the last scan, so a stored total never shrinks.
    db.raw.prepare(`INSERT INTO military_bets (wallet, token_id, condition_id, title, outcome, slug, event_slug, theater, direction, usd, shares, first_ts, last_ts, age_hours, hedged) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (wallet, token_id) DO UPDATE SET shares = CASE WHEN excluded.usd > usd THEN excluded.shares ELSE shares END, usd = MAX(usd, excluded.usd), first_ts = MIN(first_ts, excluded.first_ts), last_ts = MAX(last_ts, excluded.last_ts), age_hours = MIN(age_hours, excluded.age_hours), hedged = MAX(hedged, excluded.hedged)`)
      .run(b.wallet, b.tokenId, b.conditionId, b.title, b.outcome, b.slug, b.eventSlug, b.theater, b.direction, b.usd, b.shares, b.firstTs, b.lastTs, b.ageHours, b.hedged ? 1 : 0);
    if (opt.dryRun || db.getSignal(`mil-b:${b.wallet}:${b.tokenId}`)) return;
    if (isStandout(b, normalPerDay(history(b.firstTs), b.theater, b.direction, b.firstTs, historySince(), o), o)) await onSignals([betSignal(b, Date.now() / 1000 - b.lastTs > LATE_SEC)]);
  }

  /** Warn once per theater and side; again within the cooldown only when the number of new accounts has doubled. */
  async function checkClusters(theaters?: Set<string>): Promise<void> {
    if (opt.dryRun) return; // must not use up the running monitor's cooldown
    const now = Math.floor(Date.now() / 1000), bets = history(now), out: Signal[] = [];
    for (const k of new Set(bets.map((b) => `${b.theater}|${b.direction}`))) {
      const [theater, direction] = k.split('|');
      if (theaters && !theaters.has(theater)) continue;
      const c = findCluster(bets, theater, direction, now, historySince(), o);
      if (!c) continue;
      const last = db.kvGet<{ wallets: number }>(`military:warned:${k}`, o.intelCooldownHours * 3_600_000);
      if (last && c.wallets < 2 * last.wallets) continue;
      db.kvSet(`military:warned:${k}`, { wallets: c.wallets });
      out.push(intelSignal(c, o));
    }
    if (out.length) await onSignals(out);
  }

  const enqueue = (job: () => Promise<unknown>) => { queue = queue.then(job).catch((e) => log(`military: ${(e as Error).message}`)); return queue; };

  return {
    onTrade(t) {
      const key = add(t);
      if (!key || queued.has(key)) return;
      queued.add(key);
      // Fills of one order arrive together: wait a moment so the bet is judged on its whole size.
      setTimeout(() => void enqueue(async () => { const th = sums.get(key)?.m.theater; await check(key); if (th) await checkClusters(new Set([th])); }), 3000).unref();
    },
    /**
     * Read recent trades in every open military market. The first run reads the whole baseline period (a few minutes,
     * mostly account look-ups); later runs only what is new since the last scan, which covers stream outages.
     */
    async scan(hours) {
      const startedAt = Date.now() / 1000, full = startedAt - (o.baselineDays + 1) * DAY;
      const since = hours ? startedAt - hours * HOUR : Math.max(full, (db.kvGet<number>(SCANNED) ?? 0) - HOUR), ids = await openMilitaryMarkets(), keys = new Set<string>();
      let trades = 0, failed = 0;
      scanning = true;
      try {
      for (const id of ids) {
        let cursor = '';
        for (let page = 0; page < 80; page++) {
          const j = await getJson<{ data: any[]; pagination?: { has_more: boolean; next_cursor?: string } }>(`${DATA_API}/trades?condition_id=${id}&limit=${page ? 1000 : 200}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { retries: 1 }).catch(() => null);
          if (!j) { failed++; break; }
          const rows = j.data ?? [];
          for (const r of rows) {
            if (r.timestamp < since) continue;
            trades++;
            const k = add({ tx: r.transaction_hash, tokenId: r.token_id, wallet: String(r.proxy_wallet).toLowerCase(), conditionId: r.condition_id, outcome: r.outcome, side: r.side, size: Number(r.size), price: Number(r.price), ts: Number(r.timestamp), title: r.title, slug: r.slug, eventSlug: r.event_slug ?? '' });
            if (k) keys.add(k);
          }
          cursor = j.pagination?.next_cursor ?? '';
          if (!j.pagination?.has_more || !cursor || !rows.length || rows.at(-1).timestamp < since) break;
        }
      }
      for (const k of keys) await enqueue(() => check(k));
      for (const k of keys) if (sums.has(k) && !created.has(sums.get(k)!.t.wallet)) await enqueue(() => check(k)); // look-ups that failed, once more
      if (ids.length && !failed && !hours && !opt.dryRun) {
        // Continuous history starts here: kept while scans follow each other, restarted after a gap longer than the baseline.
        if (!db.kvGet<number>(SINCE) || (db.kvGet<number>(SCANNED) ?? 0) < since) db.kvSet(SINCE, Math.round(since));
        db.kvSet(SCANNED, Math.round(startedAt));
      }
      await enqueue(() => checkClusters());
      } finally { scanning = false; }
      const bets = militaryBets(ctx, since).length;
      log(`military: scan of ${ids.length} open markets, since ${new Date(since * 1000).toISOString().slice(0, 16)}: ${trades} trades, ${bets} new-account bets on record${failed ? `; ${failed} markets could not be read, retried next scan` : ''}`);
      return { markets: ids.length, trades, bets };
    },
    stop: () => clearInterval(prune),
  };
}

/** Condition ids of open markets on military action, from Polymarket's geopolitics and military tags. */
async function openMilitaryMarkets(): Promise<string[]> {
  const out = new Set<string>();
  for (const tag of ['geopolitics', 'military-action', 'military-strikes', 'world']) {
    for (let offset = 0; offset < 600; offset += 100) {
      const j = await getJson<Array<{ markets?: Array<{ conditionId: string; question: string; closed?: boolean; volume24hr?: number }> }>>(`${GAMMA}/events?tag_slug=${tag}&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`, { retries: 1 }).catch(() => []);
      for (const m of j.flatMap((e) => e.markets ?? [])) if (!m.closed && (m.volume24hr ?? 0) > 0 && militaryMarket(m.question)) out.add(m.conditionId);
      if (j.length < 100) break;
    }
  }
  return [...out];
}
