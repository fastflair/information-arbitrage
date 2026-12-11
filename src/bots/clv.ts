/**
 * COPY CLV — does copying a wallet beat the closing price?
 *
 * For each watched wallet's pre-event BUY of $500+ in the last 30 days (placed 1 hour or more before the market's
 * close, not hedged with the other side), the copy price is the market price 15 minutes after the trade (a copier
 * cannot get the whale's own fill), and the closing price is the last price 1 minute before the game starts or the
 * market closes. Copy CLV = closing price − copy price, in probability points.
 *
 * A wallet's score: the mean copy CLV per market (bets on one market averaged first), its t-statistic across markets,
 * and how many markets it covers. Closing-line value settles within days, so it says more, sooner, than win/loss.
 * Results are kept under kv 'clv:wallets'; finished trades are cached under kv 'clv:trades' and never re-fetched.
 */
import type { Ctx } from '../context.ts';
import { getJson } from '../lib/http.ts';
import { priceHistory, type PricePoint } from '../data/polyPrices.ts';

export interface WalletClv { n: number; markets: number; pts: number; t: number | null; pctPos: number }
export interface ClvStore { at: string; days: number; delayMin: number; wallets: Record<string, WalletClv> }
interface TradeClv { w: string; cond: string; ts: number; clv: number | null }

const GAMMA = 'https://gamma-api.polymarket.com';
export const CLV_DAYS = 30, COPY_DELAY = 15 * 60, MIN_LEAD = 3600, MIN_USD = 500;

const toTs = (s?: string | null) => { if (!s) return null; const t = Date.parse(s.replace(' ', 'T').replace(/\+00$/, '+00:00')); return Number.isFinite(t) ? Math.floor(t / 1000) : null; };
/** Pure: when betting stops being pre-event — the game start for sports, else the close or end time, whichever is first. */
export function closeTime(m: { gameStartTime?: string | null; closedTime?: string | null; endDate?: string | null }): number | null {
  const c = [toTs(m.gameStartTime), toTs(m.closedTime), toTs(m.endDate)].filter((x): x is number => x !== null);
  return c.length ? Math.min(...c) : null;
}
/** Pure: the last price at or before time t. */
export function priceAt(pts: PricePoint[], t: number): number | null {
  let lo = 0, hi = pts.length - 1, best = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (pts[mid].t <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  return best < 0 ? null : pts[best].p;
}
/** Pure: copy CLV of one trade, or null when it cannot be measured (no price, or a 0/1 closing price after resolution). */
export function copyClv(pts: PricePoint[], tradeTs: number, close: number, delay = COPY_DELAY): number | null {
  const copy = priceAt(pts, Math.min(tradeTs + delay, close - 60)), last = priceAt(pts, close - 60);
  if (copy === null || last === null || last <= 0.001 || last >= 0.999) return null;
  return last - copy;
}
/** Pure: a wallet's score, with bets on one market averaged first and the t-statistic taken across markets. */
export function summarizeClv(xs: Array<{ cond: string; clv: number }>): WalletClv {
  const by = new Map<string, number[]>();
  for (const x of xs) by.set(x.cond, [...(by.get(x.cond) ?? []), x.clv]);
  const m = [...by.values()].map((v) => v.reduce((a, b) => a + b, 0) / v.length), k = m.length;
  const mean = k ? m.reduce((a, b) => a + b, 0) / k : 0;
  const sd = k > 1 ? Math.sqrt(m.reduce((a, b) => a + (b - mean) ** 2, 0) / (k - 1)) : 0;
  return { n: xs.length, markets: k, pts: Math.round(mean * 10_000) / 100, t: sd > 0 ? Math.round((mean / (sd / Math.sqrt(k))) * 100) / 100 : null,
    pctPos: xs.length ? Math.round((xs.filter((x) => x.clv > 0).length / xs.length) * 100) : 0 };
}

/** Score every watched wallet; runs in the dashboard's background loop every few hours. */
export async function refreshCopyClv(ctx: Ctx): Promise<ClvStore> {
  const now = Math.floor(Date.now() / 1000), since = now - CLV_DAYS * 86_400;
  const rows = ctx.db.raw.prepare(`SELECT t.tx, t.token_id, t.wallet, t.condition_id cond, t.ts FROM whale_trades t JOIN watchlist w ON w.wallet = t.wallet
    WHERE upper(t.side) = 'BUY' AND t.size * t.price >= ? AND t.ts > ? AND t.price > 0.02 AND t.price < 0.98 AND t.condition_id IS NOT NULL`).all(MIN_USD, since) as Array<{ tx: string; token_id: string; wallet: string; cond: string; ts: number }>;
  // Hedges: a wallet that bought two outcomes of one market in the window.
  const outcomes = new Map<string, Set<string>>();
  for (const r of rows) { const k = `${r.wallet}|${r.cond}`; outcomes.set(k, (outcomes.get(k) ?? new Set()).add(r.token_id)); }
  const cache = ctx.db.kvGet<Record<string, TradeClv>>('clv:trades') ?? {};
  for (const [k, v] of Object.entries(cache)) if (v.ts < since) delete cache[k];
  const todo = rows.filter((r) => !cache[`${r.tx}|${r.token_id}`] && outcomes.get(`${r.wallet}|${r.cond}`)!.size === 1);
  // Market times for the markets still to score.
  const conds = [...new Set(todo.map((r) => r.cond))], closeOf = new Map<string, number | null>();
  for (let i = 0; i < conds.length; i += 40) {
    const q = conds.slice(i, i + 40).map((c) => `condition_ids=${c}`).join('&');
    for (const closed of ['true', 'false']) {
      const ms = await getJson<Array<{ conditionId: string; gameStartTime?: string; closedTime?: string; endDate?: string }>>(`${GAMMA}/markets?${q}&closed=${closed}&limit=100`, { retries: 1 }).catch(() => []);
      for (const m of ms) closeOf.set(m.conditionId, closeTime(m));
    }
  }
  // One price history per token, from its first trade to its close; only markets that have closed are scored.
  const byToken = new Map<string, typeof todo>();
  for (const r of todo) byToken.set(r.token_id, [...(byToken.get(r.token_id) ?? []), r]);
  for (const [tok, rs] of byToken) {
    const close = closeOf.get(rs[0].cond);
    const done = (r: (typeof rs)[number], clv: number | null) => { cache[`${r.tx}|${r.token_id}`] = { w: r.wallet, cond: r.cond, ts: r.ts, clv }; };
    if (!close) { if (closeOf.has(rs[0].cond)) rs.forEach((r) => done(r, null)); continue; }
    if (close > now) continue; // not closed yet: try again next pass
    const pre = rs.filter((r) => r.ts <= close - MIN_LEAD);
    rs.filter((r) => r.ts > close - MIN_LEAD).forEach((r) => done(r, null)); // in-play or too close to the start to copy
    if (!pre.length) continue;
    const start = Math.min(...pre.map((r) => r.ts)) - 600, span = close - start;
    const pts = span <= 14 * 86_400 ? await priceHistory(tok, start, close, span <= 7 * 86_400 ? 300 : 1800)
      : [...(await priceHistory(tok, start, start + 14 * 86_400, 1800)), ...(await priceHistory(tok, close - 2 * 86_400, close, 600))].sort((a, b) => a.t - b.t);
    for (const r of pre) done(r, copyClv(pts, r.ts, close));
    await new Promise((res) => setTimeout(res, 150));
  }
  ctx.db.kvSet('clv:trades', cache);
  const per = new Map<string, Array<{ cond: string; clv: number }>>();
  for (const v of Object.values(cache)) if (v.clv !== null) per.set(v.w, [...(per.get(v.w) ?? []), { cond: v.cond, clv: v.clv }]);
  const out: ClvStore = { at: new Date().toISOString(), days: CLV_DAYS, delayMin: COPY_DELAY / 60, wallets: Object.fromEntries([...per].map(([w, xs]) => [w, summarizeClv(xs)])) };
  ctx.db.kvSet('clv:wallets', out);
  return out;
}
