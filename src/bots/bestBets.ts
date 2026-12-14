/**
 * Best Polymarket trades right now: what the watched wallets that pass the gate hold today, on markets still open, at
 * a price you can still get.
 *
 * Gate (best.gate): 'clv' (default) = copy closing-line value (src/bots/clv.ts): copying the wallet 15 minutes late
 * still beat the closing price, with t ≥ best.minClvT over best.minClvMarkets+ markets, and a settled skill score of at
 * least best.clvMinSkill as a secondary check. 'settled' = the older settled skill score z ≥ best.minSkill alone. Games and events included; only short-term crypto up/down
 * and weather markets are left out.
 *
 * Source: each skilled wallet's open positions (Polymarket public Data API), so a bet counts even if the trade
 * stream missed it. Hedges are left out: a wallet holding both sides of a market, or "Yes" on two or more
 * mutually exclusive markets of one event (win / draw / win), drops that market or event entirely. So does a
 * market where skilled wallets are on opposite sides.
 *
 * Rank: "edge left" = the wallet's edge in points per share (copy CLV under the 'clv' gate; the settled edge's lower
 * bound otherwise) minus how far the price has risen since it bought. Several skilled wallets on the same side add up. Display only: no alerts, no orders.
 */
import type { Ctx } from '../context.ts';
import { getJson } from '../lib/http.ts';
import { DATA_API, loadWatchlist, noiseMarket } from './whales.ts';
import { cachedStatus, phaseOf, refreshMarketStatus } from '../data/marketStatus.ts';
import type { ClvStore } from './clv.ts';

export interface BestBetWallet { wallet: string; name: string; z: number; edge: number; usd: number; avgPrice: number; clvT?: number | null; clvPts?: number }
export interface BestBet {
  conditionId: string; tokenId: string; title: string; outcome: string; slug: string; endDate: string | null;
  price: number; avgEntry: number; drift: number; usd: number; skill: number; edgeLeft: number; wallets: BestBetWallet[];
}
export interface BestBets { at: string; minSkill: number; gate?: 'clv' | 'settled'; /** Edge left a bet needs to count as a buy (the tracker's track.minEdgeLeft). */ minEdgeLeft?: number; minClvT?: number; minClvMarkets?: number; clvAt?: string | null;
  skilled: Array<{ wallet: string; name: string; z: number; clvT?: number | null; clvPts?: number; clvMarkets?: number }>; list: BestBet[]; checked: number;
  /** Out of interest, never bought or alerted: qualifying wallets' bets already past their edge ('late'), and live bets of wallets close to qualifying ('unproven'). */
  watch?: { minClvT: number; minClvMarkets: number; wallets: Array<{ wallet: string; name: string; z: number; clvT?: number | null; clvPts?: number; clvMarkets?: number }>; list: Array<BestBet & { why: 'late' | 'unproven' }> } }

interface Pos { condition_id: string; token_id: string; outcome: string; event_id?: string | number; negative_risk?: boolean; title: string; slug: string; event_slug: string; current_size: number; current_price: number; avg_price: number; end_date?: string | null; redeemable?: boolean }
export interface Held { wallet: string; name: string; z: number; edge: number; clvT?: number | null; clvPts?: number; pos: Pos }

export const BEST_DEFAULTS = { minSkill: 2, minUsd: 1000, minPrice: 0.05, maxPrice: 0.92, maxDrift: 0.15, gate: 'clv' as 'clv' | 'settled', minClvT: 2.5, minClvMarkets: 30, clvMinSkill: 0, watchMinClvT: 1.5, watchMinClvMarkets: 10 };
type Opts = typeof BEST_DEFAULTS;

/** Pure: the team a position backs (lower-cased), or null when it backs no team (Over / Under, Draw, No, other Yes/No). */
export function teamSide(title: string, outcome: string): string | null {
  const o = outcome.trim().toLowerCase();
  if (/^(over|under|draw|tie|no)$/.test(o)) return null;
  if (o === 'yes') { const m = /^will (.+?) win\b/i.exec(title.trim()); return m ? m[1].toLowerCase() : null; }
  return o;
}

/** Pure: drop hedged holdings, group the rest by outcome token, and rank. */
export function rankBestBets(held: Held[], o: Opts, isLive: (p: Pos) => boolean): BestBet[] {
  // Hedge 1: a wallet holding more than one outcome of the same market.
  const outcomesHeld = new Map<string, Set<string>>();
  // Hedge 2: a wallet holding "Yes" on 2+ markets of one negative-risk (one-winner) event.
  const yesInEvent = new Map<string, Set<string>>();
  for (const h of held) {
    const k = `${h.wallet}|${h.pos.condition_id}`;
    outcomesHeld.set(k, (outcomesHeld.get(k) ?? new Set()).add(h.pos.token_id));
    if (h.pos.negative_risk && h.pos.event_id != null && h.pos.outcome.toLowerCase() === 'yes') {
      const e = `${h.wallet}|${h.pos.event_id}`;
      yesInEvent.set(e, (yesInEvent.get(e) ?? new Set()).add(h.pos.condition_id));
    }
  }
  const hedged = (h: Held) => outcomesHeld.get(`${h.wallet}|${h.pos.condition_id}`)!.size > 1
    || (!!h.pos.negative_risk && h.pos.event_id != null && (yesInEvent.get(`${h.wallet}|${h.pos.event_id}`)?.size ?? 0) > 1);

  const groups = new Map<string, { p: Pos; wallets: BestBetWallet[] }>();
  const sidesByMarket = new Map<string, Set<string>>();
  for (const h of held) {
    const p = h.pos, usd = p.current_size * p.avg_price;
    if (hedged(h) || usd < o.minUsd || p.redeemable || p.current_price < o.minPrice || p.current_price > o.maxPrice) continue;
    if (noiseMarket({ slug: p.slug, eventSlug: p.event_slug, title: p.title }, [])?.startsWith('short-term')) continue;
    if (!isLive(p)) continue;
    const g = groups.get(p.token_id) ?? { p, wallets: [] };
    g.wallets.push({ wallet: h.wallet, name: h.name, z: h.z, edge: h.edge, usd: Math.round(usd), avgPrice: p.avg_price, clvT: h.clvT, clvPts: h.clvPts });
    groups.set(p.token_id, g);
    sidesByMarket.set(p.condition_id, (sidesByMarket.get(p.condition_id) ?? new Set()).add(p.token_id));
  }
  // Skilled wallets on opposite sides of one market: no clear trade.
  for (const [tokenId, g] of groups) if (sidesByMarket.get(g.p.condition_id)!.size > 1) groups.delete(tokenId);
  // Skilled wallets backing opposite teams anywhere in one game (e.g. one on Flyers to win, another on Panthers −1.5):
  // no clear trade either, so every team-side bet on that game is dropped (totals are not a team side and stay).
  const teamsByGame = new Map<string, Set<string>>();
  for (const g of groups.values()) {
    const team = teamSide(g.p.title, g.p.outcome), game = g.p.event_slug;
    if (team && game) teamsByGame.set(game, (teamsByGame.get(game) ?? new Set()).add(team));
  }
  for (const [tokenId, g] of groups) if (g.p.event_slug && teamSide(g.p.title, g.p.outcome) && teamsByGame.get(g.p.event_slug)!.size > 1) groups.delete(tokenId);
  const r3 = (x: number) => Math.round(x * 1000) / 1000;
  return [...groups.values()].map(({ p, wallets }) => {
    const usd = wallets.reduce((s, w) => s + w.usd, 0);
    const avgEntry = wallets.reduce((s, w) => s + w.avgPrice * w.usd, 0) / usd;
    const drift = p.current_price - avgEntry;
    // Each wallet's edge less the run-up since its own entry; wallets add, a price that ran away subtracts.
    const edgeLeft = wallets.reduce((s, w) => s + (w.edge - Math.max(0, p.current_price - w.avgPrice)), 0);
    return {
      conditionId: p.condition_id, tokenId: p.token_id, title: p.title, outcome: p.outcome, slug: p.event_slug || p.slug, endDate: p.end_date ?? null,
      price: p.current_price, avgEntry: r3(avgEntry), drift: r3(drift), usd, skill: Math.round(wallets.reduce((s, w) => s + w.z, 0) * 10) / 10,
      edgeLeft: r3(edgeLeft), wallets: wallets.sort((a, b) => b.usd - a.usd),
    };
  }).filter((b) => b.drift <= o.maxDrift)
    .sort((a, b) => b.edgeLeft - a.edgeLeft || b.wallets.length - a.wallets.length || b.usd - a.usd);
}

type WL = ReturnType<typeof loadWatchlist>[number];
/** Pure: the wallets that pass the gate, each with the edge Best trades ranks by. */
export function selectGated(list: WL[], clv: ClvStore | null, o: Opts) {
  const settled = (w: WL) => (w.stats as { method?: string } | null)?.method === 'settled';
  if (o.gate === 'settled')
    return list.filter((w) => settled(w) && (w.stats as { qualified?: boolean }).qualified && (w.stats?.z ?? 0) >= o.minSkill)
      .map((w) => ({ wallet: w.wallet, name: w.name || w.wallet.slice(0, 10), z: w.stats!.z!, edge: w.stats!.edgeLow ?? w.stats!.edge, clvT: clv?.wallets[w.wallet]?.t ?? null, clvPts: clv?.wallets[w.wallet]?.pts, clvMarkets: clv?.wallets[w.wallet]?.markets }));
  return list.flatMap((w) => {
    const c = clv?.wallets[w.wallet];
    if (!c || c.t === null || c.t < o.minClvT || c.markets < o.minClvMarkets || c.pts <= 0) return [];
    if (!settled(w) || (w.stats?.z ?? -Infinity) < o.clvMinSkill) return [];
    return [{ wallet: w.wallet, name: w.name || w.wallet.slice(0, 10), z: w.stats!.z ?? 0, edge: c.pts / 100, clvT: c.t, clvPts: c.pts, clvMarkets: c.markets }];
  });
}

/** Pure: wallets close to the CLV gate (positive copy CLV, t ≥ watchMinClvT over watchMinClvMarkets+ markets) that do not pass it. */
export function selectNear(list: WL[], clv: ClvStore | null, o: Opts, passed: Set<string>) {
  return list.flatMap((w) => {
    const c = clv?.wallets[w.wallet];
    if (passed.has(w.wallet) || !c || c.t === null || c.t < o.watchMinClvT || c.markets < o.watchMinClvMarkets || c.pts <= 0) return [];
    return [{ wallet: w.wallet, name: w.name || w.wallet.slice(0, 10), z: w.stats?.z ?? 0, edge: c.pts / 100, clvT: c.t, clvPts: c.pts, clvMarkets: c.markets }];
  }).sort((a, b) => (b.clvT ?? 0) - (a.clvT ?? 0));
}

/** Fetch skilled wallets' open positions, rank, and store under kv 'polybest'. Runs in the dashboard's background loop. */
export async function refreshBestBets(ctx: Ctx): Promise<BestBets> {
  const o: Opts = { ...BEST_DEFAULTS, ...(ctx.cfg.whales as { best?: Partial<Opts> }).best };
  const clv = ctx.db.kvGet<ClvStore>('clv:wallets');
  const watchlist = loadWatchlist(ctx.db);
  const skilled = selectGated(watchlist, clv, o);
  const near = o.gate === 'clv' ? selectNear(watchlist, clv, o, new Set(skilled.map((w) => w.wallet))) : [];
  const positions = async (ws: typeof skilled) => {
    const out: Held[] = [];
    for (const w of ws) {
      const j = await getJson<{ data: Pos[] }>(`${DATA_API}/positions?user=${w.wallet}&status=OPEN&sortBy=TIMESTAMP&sizeThreshold=0&limit=500`, { retries: 1 }).catch(() => null);
      for (const pos of j?.data ?? []) if (pos.current_size > 0) out.push({ ...w, pos });
    }
    return out;
  };
  const held = await positions(skilled), nearHeld = await positions(near);
  // Market status (has the game started / the deadline passed?) for anything that could make the list.
  const candidates = [...held, ...nearHeld].filter((h) => h.pos.current_price >= o.minPrice && h.pos.current_price <= o.maxPrice && !h.pos.redeemable).map((h) => h.pos.condition_id);
  await refreshMarketStatus(ctx, candidates).catch(() => 0);
  const today = new Date().toISOString().slice(0, 10);
  const isLive = (p: Pos) => {
    const st = cachedStatus(ctx, p.condition_id);
    return st ? phaseOf(st) === 'live' : !p.end_date || p.end_date.slice(0, 10) >= today;
  };
  const out: BestBets = { at: new Date().toISOString(), minSkill: o.gate === 'clv' ? o.clvMinSkill : o.minSkill, gate: o.gate, minEdgeLeft: (() => { const tr = (ctx.cfg.whales as { best?: { track?: { minEdgeLeft?: number; ignoreEntryPrice?: boolean } } }).best?.track; return tr?.ignoreEntryPrice ? -1 : tr?.minEdgeLeft ?? 0.05; })(), minClvT: o.minClvT, minClvMarkets: o.minClvMarkets, clvAt: clv?.at ?? null,
    skilled: skilled.map(({ wallet, name, z, clvT, clvPts, clvMarkets }) => ({ wallet, name, z, clvT, clvPts, clvMarkets })), list: rankBestBets(held, o, isLive).slice(0, 25), checked: held.length };
  const minEdge = out.minEdgeLeft ?? 0;
  out.watch = { minClvT: o.watchMinClvT, minClvMarkets: o.watchMinClvMarkets, wallets: near.map(({ wallet, name, z, clvT, clvPts, clvMarkets }) => ({ wallet, name, z, clvT, clvPts, clvMarkets })),
    list: [...out.list.filter((x) => x.edgeLeft < minEdge).map((x) => ({ ...x, why: 'late' as const })), ...rankBestBets(nearHeld, o, isLive).slice(0, 25).map((x) => ({ ...x, why: 'unproven' as const }))] };
  ctx.db.kvSet('polybest', out);
  return out;
}
