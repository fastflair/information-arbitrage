/**
 * Is a Polymarket market still live? Status per market (condition id) from the free Gamma API, cached in SQLite.
 * Resolved markets are cached for good; open ones are re-checked every 15 minutes. A market whose end date has
 * passed counts as completed even before it resolves (the game or deadline is over; only the result is pending).
 */
import type { Ctx } from '../context.ts';
import { getJson } from '../lib/http.ts';

const GAMMA = 'https://gamma-api.polymarket.com';
const RECHECK_MS = 15 * 60_000;
const BATCH = 20;

export interface MarketStatus { closed: boolean; endDate: string | null; outcomes: string[]; prices: number[]; checkedAt: string; /** When it actually closed (Gamma closedTime); often well before the scheduled endDate. */ closedTime?: string | null }
export type MarketPhase = 'live' | 'ended' | 'resolved';

const key = (conditionId: string) => `mstat:${conditionId}`;

export function cachedStatus(ctx: Ctx, conditionId: string | null | undefined): MarketStatus | null {
  return conditionId ? ctx.db.kvGet<MarketStatus>(key(conditionId)) : null;
}

/** Pure: live, ended (past its end date, result pending) or resolved. Unknown status counts as live. */
export function phaseOf(st: MarketStatus | null, now = Date.now()): MarketPhase {
  if (!st) return 'live';
  if (st.closed) return 'resolved';
  return st.endDate && Date.parse(st.endDate) <= now ? 'ended' : 'live';
}

/** Pure: when the market actually finished. A market that settles early (a match played before its listed deadline)
 * uses its close time; older cached records without one use the first check that saw it closed, if that came first. */
export function endedAt(st: MarketStatus | null): string | null {
  if (!st) return null;
  const norm = (s: string | null | undefined) => { if (!s) return null; const t = Date.parse(s.replace(' ', 'T').replace(/\+00$/, '+00:00')); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
  const closedAt = norm(st.closedTime), end = norm(st.endDate);
  if (closedAt) return closedAt;
  if (st.closed) return end && end < st.checkedAt ? end : st.checkedAt;
  return end;
}

/** Pure: did `outcome` win? null until the market resolves to a clear 1/0. */
export function outcomeWon(st: MarketStatus | null, outcome: string | null | undefined): boolean | null {
  if (!st?.closed || !outcome) return null;
  const i = st.outcomes.findIndex((o) => o.toLowerCase() === outcome.toLowerCase());
  const p = st.prices[i];
  return p === undefined || Number.isNaN(p) ? null : p >= 0.99 ? true : p <= 0.01 ? false : null;
}

interface GammaMarket { conditionId: string; closed: boolean; endDate?: string; closedTime?: string; outcomes?: string; outcomePrices?: string }
const parse = (s: string | undefined) => { try { return JSON.parse(s || '[]') as string[]; } catch { return []; } };

/** Fetch status for markets not yet known, or open and last checked over 15 minutes ago. Returns how many were updated. */
export async function refreshMarketStatus(ctx: Ctx, conditionIds: Iterable<string>, max = 400): Promise<number> {
  const due = [...new Set(conditionIds)].filter((id) => {
    if (!id) return false;
    const st = cachedStatus(ctx, id);
    return !st || (!st.closed && Date.now() - Date.parse(st.checkedAt) > RECHECK_MS);
  }).slice(0, max);
  let n = 0;
  for (let i = 0; i < due.length; i += BATCH) {
    const ids = due.slice(i, i + BATCH);
    const qs = ids.map((id) => `condition_ids=${encodeURIComponent(id)}`).join('&');
    // Gamma returns open markets by default and closed ones only with closed=true, so ask both ways.
    const [open, closed] = await Promise.all([false, true].map((c) =>
      getJson<GammaMarket[]>(`${GAMMA}/markets?${qs}&closed=${c}&limit=${BATCH}`, { retries: 1 }).catch(() => null)));
    if (!open || !closed) continue; // try again next pass
    const checkedAt = new Date().toISOString();
    for (const m of [...open, ...closed]) {
      if (!ids.includes(m.conditionId)) continue;
      ctx.db.kvSet(key(m.conditionId), { closed: !!m.closed, endDate: m.endDate ?? null, closedTime: m.closedTime ?? null, outcomes: parse(m.outcomes), prices: parse(m.outcomePrices).map(Number), checkedAt } satisfies MarketStatus);
      n++;
    }
  }
  return n;
}

/** Condition ids the dashboard shows: whale signals, and watched-wallet trades on stock / crypto / macro topics, 7 days. */
export async function refreshDashboardMarkets(ctx: Ctx, max = 400): Promise<number> {
  const q = <T>(sql: string, ...p: Array<string | number>) => ctx.db.raw.prepare(sql).all(...p) as T[];
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const signals = q<{ id: string }>("SELECT market_id id, MAX(detected_at) at FROM signals WHERE source = 'whale' AND detected_at >= ? AND market_id IS NOT NULL GROUP BY market_id ORDER BY at DESC", since);
  const topical = new Set(q<{ key: string; value: string }>("SELECT key, value FROM kv WHERE key LIKE 'mtag:%'")
    .filter((r) => { const t = JSON.parse(r.value); return t.category !== 'other' && !t.shortTerm; }).map((r) => r.key.slice(5)));
  const trades = q<{ id: string; ev: string }>("SELECT condition_id id, event_slug ev, MAX(ts) t FROM whale_trades WHERE ts >= ? AND event_slug <> '' AND condition_id IS NOT NULL GROUP BY condition_id ORDER BY t DESC", Math.floor(Date.now() / 1000) - 7 * 86_400)
    .filter((r) => topical.has(r.ev));
  return refreshMarketStatus(ctx, [...signals, ...trades].map((r) => r.id), max);
}
