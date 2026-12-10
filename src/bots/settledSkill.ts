/**
 * Settled skill: how a wallet's bets actually came out, the way a copier would have experienced them.
 *
 * Why not the old sample (newest 200 "closed" + newest 200 "open" positions)? A position only becomes CLOSED when it
 * is redeemed or sold, so the closed list is mostly winners, while losers sit in the open list forever, buried under
 * tonight's unsettled bets for a wallet that trades hundreds of games a day. That sample counted the wins and missed
 * the losses (a wallet scored skill 4.5 while its large bets lost 22% per $1 over the same days).
 *
 * Here:
 *   - both lists are paged back to a window both of them fully cover (by entry time), ending 36 h ago so bets settle;
 *   - only the bets we would copy: one side of a market (hedges out), at least `minUsd`, priced 2–98¢;
 *   - every bet is settled by the market's own result (won = 1, lost = 0), whatever the wallet did with it;
 *   - bets on one event (moneyline + spread + total of one game) move together, so the luck allowance treats each
 *     event as one unit, fully correlated inside: z = Σ(won − price) / √Σ_events(Σ √(price·(1−price)))²  (conservative);
 *   - walk-forward: the window is cut in two by entry time; a wallet qualifies only if both halves show skill (z > 0)
 *     and a profit for a copier, as well as the whole window (z ≥ minZ, n ≥ minBets, return > 0).
 */
import type { Ctx } from '../context.ts';
import { getJson } from '../lib/http.ts';
import { cachedStatus, outcomeWon, refreshMarketStatus } from '../data/marketStatus.ts';
import { DATA_API, skillStats, type SharpStats } from './whales.ts';

export interface SettledBet { price: number; won: boolean; event: string; t: number; usd: number }
export interface SettledStats extends SharpStats {
  z: number;
  method: 'settled'; events: number; ret: number; zFirst: number; zSecond: number; retFirst: number; retSecond: number;
  from: string | null; to: string | null; qualified: boolean;
}
export const SETTLED_DEFAULTS = { minUsd: 1000, minBets: 100, minZ: 2, maxPages: 4, settleHours: 36 };
type Opts = typeof SETTLED_DEFAULTS;

const r3 = (x: number) => Math.round(x * 1000) / 1000 + 0;
const clampP = (p: number) => Math.min(0.99, Math.max(0.01, p));

/** Pure: event-clustered skill score and copier return for a set of settled bets. */
export function clusterZ(bets: SettledBet[]): { z: number; ret: number } {
  if (!bets.length) return { z: 0, ret: 0 };
  const byEvent = new Map<string, number>();
  let resid = 0, ret = 0;
  for (const b of bets) {
    const p = clampP(b.price);
    resid += (b.won ? 1 : 0) - p;
    ret += b.won ? 1 / p - 1 : -1;
    byEvent.set(b.event, (byEvent.get(b.event) ?? 0) + Math.sqrt(p * (1 - p)));
  }
  const v = [...byEvent.values()].reduce((a, s) => a + s * s, 0);
  return { z: Math.round((resid / Math.sqrt(Math.max(v, 1e-9))) * 100) / 100 + 0, ret: r3(ret / bets.length) };
}

/** Pure: full settled stats, with walk-forward halves and the qualification verdict. */
export function settledStats(bets: SettledBet[], o: Pick<Opts, 'minBets' | 'minZ'> = SETTLED_DEFAULTS): SettledStats {
  const sorted = [...bets].sort((a, b) => a.t - b.t);
  const base = skillStats(sorted.map((b) => ({ price: b.price, won: b.won })));
  const all = clusterZ(sorted);
  const half = Math.floor(sorted.length / 2);
  const first = clusterZ(sorted.slice(0, half)), second = clusterZ(sorted.slice(half));
  const n = sorted.length, events = new Set(sorted.map((b) => b.event)).size;
  const iso = (t?: number) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : null);
  // Conservative floor on the edge from the clustered spread (same 1.28 one-sided 90% as before).
  const v = (() => { const m = new Map<string, number>(); for (const b of sorted) { const p = clampP(b.price); m.set(b.event, (m.get(b.event) ?? 0) + Math.sqrt(p * (1 - p))); } return [...m.values()].reduce((a, s) => a + s * s, 0); })();
  const qualified = n >= o.minBets && all.z >= o.minZ && all.ret > 0 && first.z > 0 && second.z > 0 && first.ret > 0 && second.ret > 0;
  return {
    ...base, z: all.z, edgeLow: n ? r3(base.edge - (1.28 * Math.sqrt(v)) / n) : 0,
    method: 'settled', events, ret: all.ret, zFirst: first.z, zSecond: second.z, retFirst: first.ret, retSecond: second.ret,
    from: iso(sorted[0]?.t), to: iso(sorted.at(-1)?.t), qualified,
  };
}

interface Row { token_id: string; condition_id: string; outcome: string; event_slug?: string; slug?: string; avg_price: number; total_size: number; total_pnl: number; current_price: number; redeemable?: boolean; first_entry_at: number; end_date?: string | null }

async function pages(wallet: string, status: 'OPEN' | 'CLOSED', maxPages: number): Promise<{ rows: Row[]; complete: boolean }> {
  const rows: Row[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < maxPages; i++) {
    const j = await getJson<{ data: Row[]; pagination?: { has_more?: boolean; next_cursor?: string } }>(
      `${DATA_API}/positions?user=${wallet}&status=${status}&sortBy=TIMESTAMP&sizeThreshold=0&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { retries: 1 });
    rows.push(...(j.data ?? []));
    if (!j.pagination?.has_more || !j.pagination.next_cursor) return { rows, complete: true };
    cursor = j.pagination.next_cursor;
  }
  return { rows, complete: false };
}

/** Pure: a row's own settlement when it shows one (redeemed at 1, or resolved to ~0 / ~1), else null. */
function ownResult(r: Row): boolean | null {
  const paid = r.total_size > 0 ? r.avg_price + r.total_pnl / r.total_size : null;
  if (paid !== null && paid >= 0.995) return true; // redeemed a win
  if (r.redeemable && r.current_price >= 0.99) return true;
  if (r.redeemable && r.current_price <= 0.01) return false;
  return null;
}

/** Fetch, settle and score one wallet. Market results come from the shared status cache (Gamma, cached for good once resolved). */
export async function fetchSettledStats(ctx: Ctx, wallet: string, o: Opts = SETTLED_DEFAULTS): Promise<SettledStats> {
  const [closed, open] = await Promise.all([pages(wallet, 'CLOSED', o.maxPages), pages(wallet, 'OPEN', o.maxPages)]);
  // Window both lists fully cover: from the later of their oldest rows (if a list was cut short), to settleHours ago.
  const oldest = (l: { rows: Row[]; complete: boolean }) => (l.complete || !l.rows.length ? 0 : Math.min(...l.rows.map((r) => r.first_entry_at)));
  const from = Math.max(oldest(closed), oldest(open)), to = Date.now() / 1000 - o.settleHours * 3600;
  const byToken = new Map<string, Row>();
  for (const r of [...closed.rows, ...open.rows]) if (r.first_entry_at >= from && r.first_entry_at <= to && !byToken.has(r.token_id)) byToken.set(r.token_id, r);
  const sides = new Map<string, number>();
  for (const r of byToken.values()) sides.set(r.condition_id, (sides.get(r.condition_id) ?? 0) + 1);
  const picked = [...byToken.values()].filter((r) => sides.get(r.condition_id) === 1 && r.total_size * r.avg_price >= o.minUsd && r.avg_price >= 0.02 && r.avg_price <= 0.98);
  const unknown = picked.filter((r) => ownResult(r) === null).map((r) => r.condition_id);
  await refreshMarketStatus(ctx, unknown, 5000).catch(() => 0);
  const bets: SettledBet[] = [];
  for (const r of picked) {
    const won = ownResult(r) ?? outcomeWon(cachedStatus(ctx, r.condition_id), r.outcome);
    if (won === null) continue; // not settled (or not cleanly 1/0)
    bets.push({ price: r.avg_price, won, event: r.event_slug || r.slug || r.condition_id, t: r.first_entry_at, usd: r.total_size * r.avg_price });
  }
  return settledStats(bets, o);
}
