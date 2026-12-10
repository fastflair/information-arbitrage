/**
 * Best Polymarket trades right now: what the most skilled watched wallets (skill z ≥ best.minSkill) hold today, on
 * markets still open, at a price you can still get. Games and events included; only short-term crypto up/down
 * and weather markets are left out.
 *
 * Source: each skilled wallet's open positions (Polymarket public Data API), so a bet counts even if the trade
 * stream missed it. Hedges are left out: a wallet holding both sides of a market, or "Yes" on two or more
 * mutually exclusive markets of one event (win / draw / win), drops that market or event entirely. So does a
 * market where skilled wallets are on opposite sides.
 *
 * Rank: "edge left" = the wallet's proven edge (lower bound, points per share) minus how far the price has risen
 * since it bought. Several skilled wallets on the same side add up. Display only: no alerts, no orders.
 */
import type { Ctx } from '../context.ts';
import { getJson } from '../lib/http.ts';
import { DATA_API, loadWatchlist, noiseMarket } from './whales.ts';
import { cachedStatus, phaseOf, refreshMarketStatus } from '../data/marketStatus.ts';

export interface BestBetWallet { wallet: string; name: string; z: number; edge: number; usd: number; avgPrice: number }
export interface BestBet {
  conditionId: string; tokenId: string; title: string; outcome: string; slug: string; endDate: string | null;
  price: number; avgEntry: number; drift: number; usd: number; skill: number; edgeLeft: number; wallets: BestBetWallet[];
}
export interface BestBets { at: string; minSkill: number; skilled: Array<{ wallet: string; name: string; z: number }>; list: BestBet[]; checked: number }

interface Pos { condition_id: string; token_id: string; outcome: string; event_id?: string | number; negative_risk?: boolean; title: string; slug: string; event_slug: string; current_size: number; current_price: number; avg_price: number; end_date?: string | null; redeemable?: boolean }
export interface Held { wallet: string; name: string; z: number; edge: number; pos: Pos }

export const BEST_DEFAULTS = { minSkill: 2, minUsd: 1000, minPrice: 0.05, maxPrice: 0.92, maxDrift: 0.15 };
type Opts = typeof BEST_DEFAULTS;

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
    g.wallets.push({ wallet: h.wallet, name: h.name, z: h.z, edge: h.edge, usd: Math.round(usd), avgPrice: p.avg_price });
    groups.set(p.token_id, g);
    sidesByMarket.set(p.condition_id, (sidesByMarket.get(p.condition_id) ?? new Set()).add(p.token_id));
  }
  // Skilled wallets on opposite sides of one market: no clear trade.
  for (const [tokenId, g] of groups) if (sidesByMarket.get(g.p.condition_id)!.size > 1) groups.delete(tokenId);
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

/** Fetch skilled wallets' open positions, rank, and store under kv 'polybest'. Runs in the dashboard's background loop. */
export async function refreshBestBets(ctx: Ctx): Promise<BestBets> {
  const o: Opts = { ...BEST_DEFAULTS, ...(ctx.cfg.whales as { best?: Partial<Opts> }).best };
  // Only wallets whose settled, walk-forward-checked record qualifies (settledSkill.ts); the old sampled score is not trusted.
  const skilled = loadWatchlist(ctx.db).filter((w) => (w.stats as { method?: string; qualified?: boolean } | null)?.method === 'settled' && (w.stats as { qualified?: boolean }).qualified && (w.stats?.z ?? 0) >= o.minSkill)
    .map((w) => ({ wallet: w.wallet, name: w.name || w.wallet.slice(0, 10), z: w.stats!.z!, edge: w.stats!.edgeLow ?? w.stats!.edge }));
  const held: Held[] = [];
  for (const w of skilled) {
    const j = await getJson<{ data: Pos[] }>(`${DATA_API}/positions?user=${w.wallet}&status=OPEN&sortBy=TIMESTAMP&sizeThreshold=0&limit=500`, { retries: 1 }).catch(() => null);
    for (const pos of j?.data ?? []) if (pos.current_size > 0) held.push({ ...w, pos });
  }
  // Market status (has the game started / the deadline passed?) for anything that could make the list.
  const candidates = held.filter((h) => h.pos.current_price >= o.minPrice && h.pos.current_price <= o.maxPrice && !h.pos.redeemable).map((h) => h.pos.condition_id);
  await refreshMarketStatus(ctx, candidates).catch(() => 0);
  const today = new Date().toISOString().slice(0, 10);
  const isLive = (p: Pos) => {
    const st = cachedStatus(ctx, p.condition_id);
    return st ? phaseOf(st) === 'live' : !p.end_date || p.end_date.slice(0, 10) >= today;
  };
  const out: BestBets = { at: new Date().toISOString(), minSkill: o.minSkill, skilled: skilled.map(({ wallet, name, z }) => ({ wallet, name, z })), list: rankBestBets(held, o, isLive).slice(0, 25), checked: held.length };
  ctx.db.kvSet('polybest', out);
  return out;
}
