/**
 * Bot 3 — WHALE TRACKER. A watchlist of the most profitable Polymarket wallets across several leaderboard periods
 * (market-maker-like wallets removed), their trades from the free real-time stream (whaleStream.ts) with polling
 * as a backup, and three signals:
 *   consensus  — >= minWallets distinct watched wallets BUY the same outcome within the window
 *   conviction — one watched wallet puts >= convictionMinUsd into one outcome within the window
 *   fresh      — a brand-new wallet makes a large bet (see whaleStream.ts)
 * Wallets buying more than one outcome of the same market are hedging or making markets and are ignored.
 * Read-only: public data, no keys.
 */
import type { Ctx } from '../context.ts';
import type { DB } from '../db.ts';
import type { Signal } from '../types.ts';
import { getJson } from '../lib/http.ts';
import { fetchSettledStats, SETTLED_DEFAULTS } from './settledSkill.ts';
import type { ClvStore } from './clv.ts';

export const DATA_API = 'https://data-api.polymarket.com/v2';
/** Path after polymarket.com/event/ that opens the exact market: event/market, or just the event when they match. */
export const polyPath = (eventSlug?: string | null, slug?: string | null) => !eventSlug ? (slug ?? '') : slug && slug !== eventSlug ? `${eventSlug}/${slug}` : eventSlug;
export const polyUrl = (eventSlug?: string | null, slug?: string | null) => `https://polymarket.com/event/${polyPath(eventSlug, slug)}`;

export interface WhaleTrade {
  tx: string; tokenId: string; wallet: string; conditionId: string; outcome: string; side: 'BUY' | 'SELL';
  size: number; price: number; ts: number; title: string; slug: string; eventSlug: string;
}
export type WalletTag = 'pnl' | 'gainer' | 'sharp' | 'proven' | 'pinned';
export interface PriceBand { band: string; n: number; wins: number; paid?: number; expected: number }
/**
 * Price-adjusted skill over the last `sample` resolved bets. Each entry price is that bet's no-skill chance of winning, so
 *   expected payout E = Σp           variance V = Σp(1−p)        (a 95¢ bet barely varies; a 50¢ bet is a coin flip)
 *   actual payout   A = Σ paid/share (1 resolved win, 0 loss, sale price if sold early)
 *   edge           (A − E) / n       z = (A − E) / √V            edgeLow = edge − 1.28·√V / n  (one-sided 90% floor)
 * z ≥ 2 means luck alone gives a record this good less than ~2.5% of the time. Bands need ≥ 10 bets to say anything.
 */
export interface SharpStats { closed: number; winRate: number; avgEntry: number; edge: number; expectedWinRate?: number; z?: number; edgeLow?: number; bands?: PriceBand[] }
export interface Watched { wallet: string; rank: number; name: string; pnl: number; volume: number; tags: WalletTag[]; stats: SharpStats | null; recentTrades?: number | null }
interface Candidate { wallet: string; name: string; period: string; rank: number; pnl: number; volume: number }

type Opts = Ctx['cfg']['whales'];

/** Leaderboard entries that look like market makers: huge volume for the profit. */
export const isMarketMakerLike = (pnl: number, volume: number, maxRatio: number) => pnl <= 0 || volume / pnl > maxRatio;

export interface PositionRow { status: string; avg_price: number; total_pnl: number; total_cost_usdc: number; current_price: number; total_size?: number; end_date?: string | null; last_event_at?: number | string | null }

/** Pure: what each share actually paid, 0–1: entry price + profit per share. A resolved win is 1, a loss 0, an early sale its sale price. */
export const payoutPerShare = (p: PositionRow, won: boolean) => (p.total_size && p.total_size > 0 ? Math.min(1, Math.max(0, p.avg_price + p.total_pnl / p.total_size)) : won ? 1 : 0);

/** Outcome of a position: won / lost / still open. Lost bets resolve to ~0 and usually stay "OPEN" (nothing to redeem). */
export function positionOutcome(p: PositionRow, nowIso: string): 'won' | 'lost' | null {
  if (p.status === 'CLOSED') return p.total_pnl > 0 ? 'won' : 'lost';
  const ended = !!p.end_date && p.end_date.slice(0, 10) <= nowIso.slice(0, 10); // end_date is YYYY-MM-DD
  if (p.current_price <= 0.01 && ended) return 'lost';
  if (p.current_price >= 0.99 && ended) return 'won';
  return null;
}

/**
 * Skill from a wallet's most recent RESOLVED positions (closed + open-but-resolved; using closed only hides every
 * losing bet). Raw win rate flatters people who buy at 0.95, so edge = win rate − average entry price
 * (how much more often they win than the prices they paid implied). Dust positions (< $1) are ignored.
 * (No ROI: closed positions do not keep a reliable cost basis in the public API.)
 */
export function sharpStats(rows: PositionRow[], nowIso = new Date().toISOString(), sample = 100): SharpStats {
  const resolved = rows.map((p) => ({ p, o: positionOutcome(p, nowIso) })).filter((x) => x.o && Math.max(x.p.total_cost_usdc, Math.abs(x.p.total_pnl)) >= 1) // closed rows report cost 0
    .sort((a, b) => Number(b.p.last_event_at ?? 0) - Number(a.p.last_event_at ?? 0)).slice(0, sample);
  return skillStats(resolved.map((x) => ({ price: x.p.avg_price, won: x.o === 'won', payout: payoutPerShare(x.p, x.o === 'won') })));
}

/** Pure: price-adjusted skill from (entry price, won?) pairs. See SharpStats. */
export function skillStats(bets: Array<{ price: number; won: boolean; payout?: number }>): SharpStats {
  const n = bets.length;
  if (!n) return { closed: 0, winRate: 0, avgEntry: 0, edge: 0, expectedWinRate: 0, z: 0, edgeLow: 0, bands: [] };
  const p = (b: { price: number }) => Math.min(0.99, Math.max(0.01, b.price));
  const wins = bets.filter((b) => b.won).length;
  // Skill is measured on payouts, not win/loss labels: a 6¢ longshot sold at 12¢ is worth 0.12, not a full win.
  // The no-skill variance p(1−p) is the resolved-bet case, the widest, so z is conservative for early sales.
  const pay = (b: { won: boolean; payout?: number }) => b.payout ?? (b.won ? 1 : 0);
  const A = bets.reduce((a, b) => a + pay(b), 0);
  const E = bets.reduce((a, b) => a + p(b), 0), V = bets.reduce((a, b) => a + p(b) * (1 - p(b)), 0);
  const edge = (A - E) / n;
  const r = (x: number) => Math.round(x * 1000) / 1000 + 0; // + 0 turns -0 into 0
  const bandOf = (x: number) => (x < 0.3 ? 'longshots (<30¢)' : x <= 0.7 ? 'mid (30–70¢)' : 'favourites (>70¢)');
  const bands = ['longshots (<30¢)', 'mid (30–70¢)', 'favourites (>70¢)'].map((band) => {
    const bs = bets.filter((b) => bandOf(p(b)) === band);
    return { band, n: bs.length, wins: bs.filter((b) => b.won).length, paid: Math.round(bs.reduce((a, b) => a + pay(b), 0) * 10) / 10, expected: Math.round(bs.reduce((a, b) => a + p(b), 0) * 10) / 10 };
  });
  return {
    closed: n, winRate: r(wins / n), avgEntry: r(E / n), expectedWinRate: r(E / n), edge: r(edge),
    z: Math.round(((A - E) / Math.sqrt(Math.max(V, 1e-9))) * 100) / 100 + 0, edgeLow: r(edge - (1.28 * Math.sqrt(V)) / n), bands,
  };
}

/** Merge the three groups (+ pinned, − blocked) into one watchlist. Pure, so it is unit-tested. */
export function selectWatchlist(cands: Candidate[], stats: Map<string, SharpStats>, o: Opts, inactive: Set<string> = new Set(), proven: Candidate[] = []): Watched[] {
  const blocked = new Set(o.blockedWallets.map((w) => w.toLowerCase()));
  const ok = cands.filter((c) => !blocked.has(c.wallet) && !inactive.has(c.wallet) && !isMarketMakerLike(c.pnl, c.volume, o.maxVolumeToPnl));
  const out = new Map<string, Watched>();
  const put = (c: Candidate, rank: number, tag: WalletTag) => {
    const w = out.get(c.wallet) ?? { wallet: c.wallet, rank, name: c.name, pnl: c.pnl, volume: c.volume, tags: [], stats: stats.get(c.wallet) ?? null };
    w.rank = Math.min(w.rank, rank);
    if (!w.tags.includes(tag)) w.tags.push(tag);
    out.set(c.wallet, w);
  };
  // 1. Top profit: best leaderboard rank across all periods.
  const bestRank = new Map<string, Candidate>();
  for (const c of ok) if (!bestRank.has(c.wallet) || c.rank < bestRank.get(c.wallet)!.rank) bestRank.set(c.wallet, c);
  [...bestRank.values()].sort((a, b) => a.rank - b.rank).slice(0, o.topPnl).forEach((c, i) => put(c, i + 1, 'pnl'));
  // 2. Top % gainers: profit per dollar traded on the short boards (hot hands, not just big bankrolls).
  const gainers = ok.filter((c) => o.gainerPeriods.includes(c.period) && c.pnl >= o.minGainerPnl).sort((a, b) => b.pnl / b.volume - a.pnl / a.volume);
  const seenG = new Set<string>();
  let gi = 0;
  for (const c of gainers) { if (seenG.has(c.wallet)) continue; seenG.add(c.wallet); if (++gi > o.topGainers) break; put(c, gi, 'gainer'); }
  // 3. Sharp: proven edge on recent closed positions.
  // Skill, not raw win rate: price-adjusted edge, a skill score (z) that rules out luck, ranked by the conservative edge floor.
  const sharp = [...bestRank.values()].filter((c) => { const s = stats.get(c.wallet); return s && (!('method' in s) || (s as { qualified?: boolean }).qualified === true) && s.closed >= o.sharp.minClosed && s.edge >= o.sharp.minEdge && (s.z ?? 0) >= (o.sharp.minZ ?? 2) && s.winRate >= (o.sharp.minWinRate ?? 0) && s.avgEntry <= o.sharp.maxAvgEntry; })
    .sort((a, b) => (stats.get(b.wallet)!.edgeLow ?? stats.get(b.wallet)!.edge) - (stats.get(a.wallet)!.edgeLow ?? stats.get(a.wallet)!.edge));
  sharp.slice(0, o.sharp.maxWallets).forEach((c, i) => put(c, i + 1, 'sharp'));
  // 4. Proven: passes the copy-CLV gate of Best trades. Kept even after it leaves the leaderboards, which follow recent profit, not skill.
  proven.filter((c) => !blocked.has(c.wallet) && !inactive.has(c.wallet)).forEach((c, i) => put(bestRank.get(c.wallet) ?? c, i + 1, 'proven'));
  // 5. Pinned: always watched (rank 0 = hand-picked).
  for (const p of o.pinnedWallets) {
    const k = p.wallet.toLowerCase();
    if (blocked.has(k)) continue;
    const c = bestRank.get(k) ?? { wallet: k, name: p.name || k.slice(0, 8), period: 'pinned', rank: 0, pnl: 0, volume: 0 };
    put({ ...c, name: p.name || c.name }, 0, 'pinned');
  }
  return [...out.values()].sort((a, b) => a.rank - b.rank);
}

/** Pure: separate transactions (fills of one order count once) at or after `sinceSec`. */
export function countRecentTrades(trades: Array<{ transaction_hash?: string; timestamp: number }>, sinceSec: number): number {
  return new Set(trades.filter((t) => t.timestamp >= sinceSec).map((t, i) => t.transaction_hash || `i${i}`)).size;
}

/** Trades in the last `days` (cached 6 h per wallet). One Data API request; the newest 100 fills are plenty to tell 0, 1 or 2+. */
async function recentTradeCount(ctx: Ctx, wallet: string, days: number): Promise<number | null> {
  const key = `whales:recent:${wallet}:${days}`;
  const hit = ctx.db.kvGet<number>(key, 6 * 3_600_000);
  if (hit !== null) return hit;
  try {
    const j = await getJson<{ data: Array<{ transaction_hash?: string; timestamp: number }> }>(`${DATA_API}/trades?user=${wallet}&limit=100`, { retries: 1 });
    const n = countRecentTrades(j.data ?? [], Math.floor(Date.now() / 1000) - days * 86_400);
    ctx.db.kvSet(key, n);
    return n;
  } catch { return null; } // unknown: keep the wallet rather than drop it on an API hiccup
}

async function leaderboard(period: string, size: number): Promise<Candidate[]> {
  const out: Candidate[] = [];
  let cursor = '';
  while (out.length < size) {
    const j = await getJson<{ data: Array<{ rank: number; user_id: string; pnl: number; volume: number; user_name: string }>; pagination?: { has_more: boolean; next_cursor?: string } }>(
      `${DATA_API}/leaderboard?timePeriod=${period}&orderBy=PNL&limit=${Math.min(100, size - out.length)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    out.push(...j.data.map((w) => ({ wallet: w.user_id.toLowerCase(), name: w.user_name, period, rank: w.rank, pnl: w.pnl, volume: w.volume })));
    if (!j.pagination?.has_more || !j.pagination.next_cursor || !j.data.length) break;
    cursor = j.pagination.next_cursor;
  }
  return out;
}


/** Rebuild the watchlist (every watchlistRefreshHours, or on `whales refresh`). Free: ~10 leaderboard pages + one request per sharp candidate. */
/** Pure: wallets whose copy CLV passes the Best-trades gate, strongest evidence first. */
export function provenWallets(clv: ClvStore | null, gate: { minClvT: number; minClvMarkets: number }): string[] {
  return Object.entries(clv?.wallets ?? {}).filter(([, c]) => c.t !== null && c.t >= gate.minClvT && c.markets >= gate.minClvMarkets && c.pts > 0)
    .sort((a, b) => b[1].t! - a[1].t!).map(([w]) => w);
}

export async function refreshWatchlist(ctx: Ctx, force = false): Promise<number> {
  const { cfg, db, log } = ctx;
  const o = cfg.whales;
  if (!force && db.kvGet<string>('whales:watchlist:at', o.watchlistRefreshHours * 3_600_000)) return (db.raw.prepare('SELECT COUNT(*) n FROM watchlist').get() as { n: number }).n;
  const cands = (await Promise.all(o.leaderboardPeriods.map((p) => leaderboard(p, o.candidatesPerPeriod)))).flat();
  const stats = new Map<string, SharpStats>();
  if (o.sharp.enabled) {
    const pool = [...new Map(cands.filter((c) => !isMarketMakerLike(c.pnl, c.volume, o.maxVolumeToPnl)).sort((a, b) => a.rank - b.rank).map((c) => [c.wallet, c])).keys()].slice(0, o.sharp.maxChecked);
    // Settled skill (see settledSkill.ts): every large one-sided bet settled by its market's result, walk-forward checked.
    const so = { ...SETTLED_DEFAULTS, minZ: o.sharp.minZ ?? 2, minBets: Math.max(o.sharp.minClosed, SETTLED_DEFAULTS.minBets) };
    for (const w of pool) { try { stats.set(w, await fetchSettledStats(ctx, w, so)); } catch { /* skip wallet */ } }
  }
  // Proven wallets stay on the list after they leave the leaderboards; the gate also needs their settled skill.
  const known = new Map(loadWatchlist(db).map((w) => [w.wallet, w])), gate = { minClvT: 2.5, minClvMarkets: 30, ...((o as { best?: { minClvT?: number; minClvMarkets?: number } }).best ?? {}) };
  const proven: Candidate[] = provenWallets(db.kvGet<ClvStore>('clv:wallets'), gate).map((wallet, i) => { const w = known.get(wallet); return { wallet, name: w?.name ?? wallet.slice(0, 10), period: 'proven', rank: i + 1, pnl: w?.pnl ?? 0, volume: w?.volume ?? 0 }; });
  for (const c of proven) if (!stats.has(c.wallet)) { try { stats.set(c.wallet, await fetchSettledStats(ctx, c.wallet, { ...SETTLED_DEFAULTS, minZ: o.sharp.minZ ?? 2, minBets: Math.max(o.sharp.minClosed, SETTLED_DEFAULTS.minBets) })); } catch { /* skip wallet */ } }
  // Activity rule: at least `minRecentTrades` trades in the last `recentTradeDays`, else the wallet is excluded and its
  // slot refills from the leaderboards (re-select until every chosen wallet is active; pinned wallets are exempt).
  const inactive = new Set<string>(), recent = new Map<string, number | null>();
  let list = selectWatchlist(cands, stats, o, inactive, proven);
  if ((o.minRecentTrades ?? 0) > 0) {
    for (let round = 0; round < 8; round++) {
      let dropped = 0;
      for (const w of list) {
        if (recent.has(w.wallet) || w.tags.includes('pinned')) continue;
        const n = await recentTradeCount(ctx, w.wallet, o.recentTradeDays ?? 30);
        recent.set(w.wallet, n);
        if (n !== null && n < o.minRecentTrades) { inactive.add(w.wallet); dropped++; }
      }
      if (!dropped) break;
      list = selectWatchlist(cands, stats, o, inactive, proven);
    }
    for (const w of list) w.recentTrades = recent.get(w.wallet) ?? null;
  }
  const now = new Date().toISOString();
  const before = new Set(loadWatchlist(db).map((w) => w.wallet));
  const added = list.filter((w) => !before.has(w.wallet)).length, removed = [...before].filter((w) => !list.some((x) => x.wallet === w)).length;
  db.raw.exec('DELETE FROM watchlist');
  const ins = db.raw.prepare('INSERT INTO watchlist (wallet, rank, pnl, volume, name, updated_at, tags, stats, recent_trades) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const w of list) ins.run(w.wallet, w.rank, w.pnl, w.volume, w.name, now, JSON.stringify(w.tags), JSON.stringify(w.stats), w.recentTrades ?? null);
  db.kvSet('whales:watchlist:at', now);
  const count = (t: WalletTag) => list.filter((w) => w.tags.includes(t)).length;
  log(`whales: watchlist ${list.length} wallets (pnl ${count('pnl')}, gainers ${count('gainer')}, sharp ${count('sharp')}, proven ${count('proven')}, pinned ${count('pinned')}; ${stats.size} checked for edge; ${inactive.size} excluded for < ${o.minRecentTrades ?? 0} trades in ${o.recentTradeDays ?? 30} days; +${added} / -${removed} since last refresh)`);
  return list.length;
}

export function loadWatchlist(db: DB): Watched[] {
  return (db.raw.prepare('SELECT wallet, rank, name, pnl, volume, tags, stats, recent_trades FROM watchlist ORDER BY rank').all() as Array<Record<string, any>>)
    .map((r) => ({ wallet: r.wallet, rank: r.rank, name: r.name, pnl: r.pnl, volume: r.volume, tags: JSON.parse(r.tags ?? '[]'), stats: JSON.parse(r.stats ?? 'null'), recentTrades: r.recent_trades ?? null }));
}

export function storeTrade(db: DB, t: WhaleTrade): boolean {
  return db.raw.prepare('INSERT OR IGNORE INTO whale_trades (tx, token_id, wallet, condition_id, outcome, side, size, price, ts, title, slug, event_slug) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(t.tx, t.tokenId, t.wallet, t.conditionId, t.outcome, t.side, t.size, t.price, t.ts, t.title, t.slug, t.eventSlug).changes > 0;
}

/** BUYs in the window and price band, minus wallets that bought more than one outcome of the same market (hedgers). */
function directionalBuys(trades: WhaleTrade[], o: Pick<Opts, 'windowMinutes' | 'minPrice' | 'maxPrice'>, nowSec: number): WhaleTrade[] {
  const since = nowSec - o.windowMinutes * 60;
  const inWindow = trades.filter((t) => t.side === 'BUY' && t.ts >= since && t.ts <= nowSec);
  const sides = new Map<string, Set<string>>();
  for (const t of inWindow) { const k = `${t.wallet}|${t.conditionId}`; sides.set(k, (sides.get(k) ?? new Set()).add(t.tokenId)); }
  return inWindow.filter((t) => t.price >= o.minPrice && t.price <= o.maxPrice && (sides.get(`${t.wallet}|${t.conditionId}`)?.size ?? 0) <= 1);
}

interface WalletPosition { wallet: string; usd: number; shares: number; avgPrice: number }
export interface TokenGroup { tokenId: string; conditionId: string; outcome: string; title: string; slug: string; eventSlug: string; wallets: WalletPosition[]; usd: number; avgPrice: number; firstTs: number }

function groupByToken(buys: WhaleTrade[]): Map<string, { trades: WhaleTrade[]; per: Map<string, { usd: number; shares: number }> }> {
  const m = new Map<string, { trades: WhaleTrade[]; per: Map<string, { usd: number; shares: number }> }>();
  for (const t of buys) {
    const g = m.get(t.tokenId) ?? { trades: [] as WhaleTrade[], per: new Map<string, { usd: number; shares: number }>() };
    g.trades.push(t);
    const p = g.per.get(t.wallet) ?? { usd: 0, shares: 0 };
    p.usd += t.size * t.price; p.shares += t.size; g.per.set(t.wallet, p);
    m.set(t.tokenId, g);
  }
  return m;
}

function toGroup(tokenId: string, trades: WhaleTrade[], wallets: WalletPosition[]): TokenGroup {
  const usd = wallets.reduce((s, w) => s + w.usd, 0), shares = wallets.reduce((s, w) => s + w.shares, 0);
  const t0 = trades[0];
  return { tokenId, conditionId: t0.conditionId, outcome: t0.outcome, title: t0.title, slug: t0.slug, eventSlug: t0.eventSlug, wallets: wallets.sort((a, b) => b.usd - a.usd), usd, avgPrice: usd / shares, firstTs: Math.min(...trades.map((t) => t.ts)) };
}

/** Groups of >= minWallets distinct wallets buying the same outcome token inside the window ending at `nowSec`. */
export function findConsensus(trades: WhaleTrade[], o: Pick<Opts, 'windowMinutes' | 'minWallets' | 'minUsdPerWallet' | 'minPrice' | 'maxPrice'>, nowSec: number): TokenGroup[] {
  const out: TokenGroup[] = [];
  for (const [tokenId, g] of groupByToken(directionalBuys(trades, o, nowSec))) {
    const wallets = [...g.per].filter(([, p]) => p.usd >= o.minUsdPerWallet).map(([wallet, p]) => ({ wallet, usd: Math.round(p.usd), shares: p.shares, avgPrice: p.usd / p.shares }));
    if (wallets.length >= o.minWallets) out.push(toGroup(tokenId, g.trades, wallets));
  }
  return out;
}

/** Single watched wallets putting >= convictionMinUsd into one outcome inside the window. */
export function findConviction(trades: WhaleTrade[], o: Pick<Opts, 'windowMinutes' | 'convictionMinUsd' | 'minPrice' | 'maxPrice'>, nowSec: number): TokenGroup[] {
  const out: TokenGroup[] = [];
  for (const [tokenId, g] of groupByToken(directionalBuys(trades, o, nowSec))) {
    for (const [wallet, p] of g.per) {
      if (p.usd >= o.convictionMinUsd) out.push(toGroup(tokenId, g.trades.filter((t) => t.wallet === wallet), [{ wallet, usd: Math.round(p.usd), shares: p.shares, avgPrice: p.usd / p.shares }]));
    }
  }
  return out;
}

// Game markets: league-team-team-date slugs (nfl-det-atl-2026-12-06, nor-sar-bra-2026-12-06) and game-style titles.
const GAME_SLUG = /^[a-z0-9]{2,6}-[a-z0-9]{2,6}-[a-z0-9]{2,6}-\d{4}-\d{2}-\d{2}/;
const GAME_TITLE = /\bvs\.?\s|^spread:|\bo\/u\s*\d/i;
const SHORT_TERM = /up-or-down|updown|highest-temperature|lowest-temperature/;

/** Pure: why a market is noise for whale ALERTS (sports games, minute-by-minute crypto, weather), or null. */
export function noiseMarket(m: { slug: string; eventSlug: string; title: string }, prefixes: string[]): string | null {
  const slugs = [m.eventSlug, m.slug].map((x) => (x ?? '').toLowerCase());
  if (slugs.some((x) => SHORT_TERM.test(x))) return 'short-term crypto/weather market';
  if (slugs.some((x) => prefixes.some((p) => x.startsWith(p)))) return SHORT_TERM.test(prefixes.find((p) => slugs.some((x) => x.startsWith(p))) ?? '') ? 'short-term crypto/weather market' : 'sports market';
  if (slugs.some((x) => GAME_SLUG.test(x)) || GAME_TITLE.test(m.title ?? '')) return 'sports market';
  return null;
}

/** Watched wallets that bought a DIFFERENT outcome of the same market recently (the whales disagree). */
export function contestedBy(db: DB, g: TokenGroup, watch: Set<string>, sinceSec: number, minUsd: number): string[] {
  const rows = db.raw.prepare("SELECT wallet, SUM(size * price) usd FROM whale_trades WHERE condition_id = ? AND token_id <> ? AND side = 'BUY' AND ts >= ? GROUP BY wallet")
    .all(g.conditionId, g.tokenId, sinceSec) as Array<{ wallet: string; usd: number }>;
  return rows.filter((r) => watch.has(r.wallet) && r.usd >= minUsd).map((r) => r.wallet);
}

/** Reason a whale group must not alert (stored and shown regardless), or undefined. */
function muteReason(ctx: Ctx, g: TokenGroup, watch: Set<string>, nowSec: number): string | undefined {
  const o = ctx.cfg.whales;
  const noise = o.alertSportsAndCrypto ? null : noiseMarket(g, o.excludeSlugPrefixes);
  if (noise) return noise;
  const other = contestedBy(ctx.db, g, watch, nowSec - o.contestedLookbackHours * 3600, o.minUsdPerWallet);
  if (other.length) return `contested: ${other.length} watched wallet${other.length > 1 ? 's' : ''} bought the other side within ${o.contestedLookbackHours}h`;
  return undefined;
}

const recentlyFired = (db: DB, idPrefix: string, hours: number) =>
  !!db.raw.prepare("SELECT 1 FROM signals WHERE source = 'whale' AND id LIKE ? AND detected_at >= ?").get(`${idPrefix}%`, new Date(Date.now() - hours * 3_600_000).toISOString());

const describe = (l: ReturnType<Label>) => [l.tags?.includes('sharp') && l.edge !== null && l.edge !== undefined ? `edge +${Math.round(l.edge * 100)}pts${l.z != null ? `, skill z ${l.z}` : ''}` : '', l.tags?.includes('gainer') ? 'top gainer' : '', l.tags?.includes('pnl') ? `profit #${l.rank}` : '', l.tags?.includes('pinned') ? 'pinned' : ''].filter(Boolean).join(', ') || 'watched';
export type Label = (w: string) => { name: string; rank: number | null; tags?: string[]; edge?: number | null; z?: number | null };
export function whaleSignal(kind: 'consensus' | 'conviction' | 'fresh', id: string, g: TokenGroup, label: Label, extra: Record<string, unknown> = {}): Signal {
  const names = g.wallets.map((x) => label(x.wallet).name);
  const at = new Date(g.firstTs * 1000).toISOString();
  return {
    id, source: 'whale', detectedAt: new Date().toISOString(), eventDate: at, filedDate: at,
    actor: kind === 'consensus' ? `${g.wallets.length} top wallets` : kind === 'conviction' ? `Top wallet ${names[0]}` : `New wallet ${names[0]}`,
    role: kind === 'consensus' ? names.slice(0, 4).join(', ') : kind === 'conviction' ? describe(label(g.wallets[0].wallet)) : 'few prior trades',
    ticker: null, marketId: g.conditionId, subject: `${g.title} — ${g.outcome}`, side: 'buy',
    usdMin: Math.round(g.usd), usdMax: Math.round(g.usd), price: Math.round(g.avgPrice * 1000) / 1000, sector: null,
    link: polyUrl(g.eventSlug, g.slug),
    data: {
      kind, tokenId: g.tokenId, outcome: g.outcome, slug: g.slug,
      wallets: g.wallets.map((x) => ({ ...x, ...label(x.wallet) })),
      bestRank: Math.min(...g.wallets.map((x) => label(x.wallet).rank ?? 999)),
      bestEdge: Math.max(0, ...g.wallets.map((x) => label(x.wallet).edge ?? 0)), ...extra,
    },
  };
}

/** Consensus + conviction signals from stored watchlist trades (optionally only for some tokens), with cooldowns. */
export function detectWhaleSignals(ctx: Ctx, nowSec: number, tokens?: Set<string>): Signal[] {
  const { cfg, db } = ctx;
  const watch = new Map(loadWatchlist(db).map((w) => [w.wallet, w]));
  const watchSet = new Set(watch.keys());
  const label = (w: string) => ({ name: watch.get(w)?.name || w.slice(0, 8), rank: watch.get(w)?.rank ?? null, tags: watch.get(w)?.tags ?? [], edge: watch.get(w)?.stats ? (watch.get(w)!.stats!.edgeLow ?? watch.get(w)!.stats!.edge) : null, z: watch.get(w)?.stats?.z ?? null });
  const rows = db.raw.prepare('SELECT * FROM whale_trades WHERE ts >= ?').all(nowSec - cfg.whales.windowMinutes * 60) as Array<Record<string, any>>;
  const trades: WhaleTrade[] = rows
    .map((r) => ({ tx: r.tx, tokenId: r.token_id, wallet: r.wallet, conditionId: r.condition_id, outcome: r.outcome, side: r.side, size: r.size, price: r.price, ts: r.ts, title: r.title, slug: r.slug, eventSlug: r.event_slug }))
    .filter((t) => watch.has(t.wallet) && (!tokens || tokens.has(t.tokenId)));
  const out: Signal[] = [];
  for (const g of findConsensus(trades, cfg.whales, nowSec)) {
    if (recentlyFired(db, `whale:${g.tokenId}:`, cfg.whales.cooldownHours)) continue;
    out.push(whaleSignal('consensus', `whale:${g.tokenId}:${g.firstTs}`, g, label, { muted: muteReason(ctx, g, watchSet, nowSec) }));
  }
  for (const g of findConviction(trades, cfg.whales, nowSec)) {
    const w = g.wallets[0].wallet;
    if (recentlyFired(db, `whale-c:${w}:${g.tokenId}:`, cfg.whales.cooldownHours)) continue;
    out.push(whaleSignal('conviction', `whale-c:${w}:${g.tokenId}:${g.firstTs}`, g, label, { muted: muteReason(ctx, g, watchSet, nowSec) }));
  }
  return out;
}

/** Polling backup (the stream is primary): pulls each watched wallet's recent trades. Free, but ~1 request per wallet. */
export async function runWhales(ctx: Ctx): Promise<Signal[]> {
  const { db, log } = ctx;
  await refreshWatchlist(ctx);
  const watch = loadWatchlist(db);
  let added = 0;
  for (const w of watch) {
    try {
      const j = await getJson<{ data: any[] }>(`${DATA_API}/trades?user=${w.wallet}&limit=100`, { retries: 1 });
      for (const t of j.data ?? []) added += Number(storeTrade(db, { tx: t.transaction_hash, tokenId: t.token_id, wallet: w.wallet, conditionId: t.condition_id, outcome: t.outcome, side: t.side, size: t.size, price: t.price, ts: t.timestamp, title: t.title, slug: t.slug, eventSlug: t.event_slug ?? '' }));
    } catch (e) { log(`whales: ${w.wallet} failed: ${(e as Error).message}`); }
  }
  const nowSec = Math.floor(Date.now() / 1000);
  db.raw.prepare('DELETE FROM whale_trades WHERE ts < ?').run(nowSec - 30 * 86_400);
  const out = detectWhaleSignals(ctx, nowSec);
  log(`whales(poll): ${watch.length} wallets, ${added} trades the stream had not delivered, ${out.length} signals`);
  return out;
}
