/**
 * Wallet drill-down for the dashboard: watchlist stats, open positions and trade history from Polymarket's
 * public Data API (free, no key), plus the signals this monitor raised that involved the wallet.
 * Results are cached for 60 s per (wallet, cursor) so repeated clicks don't hammer the API.
 */
import type { Ctx } from '../context.ts';
import { getJson } from '../lib/http.ts';
import { DATA_API, loadWatchlist } from '../bots/whales.ts';
import { comEventSlug, usLink } from '../data/polyUs.ts';

/** polymarket.us link for a stored whale signal (its polymarket.com link + "title — outcome" subject). */
export const signalUsUrl = (ctx: Ctx, link: string | null, subject: string | null) =>
  usLink(ctx.db, comEventSlug(link), (subject ?? '').replace(/ — [^—]*$/, '')).url;

export const isWallet = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);

const cache = new Map<string, { at: number; value: unknown }>();
async function cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.value as T;
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 200) cache.delete(cache.keys().next().value!);
  return value;
}

interface Page<T> { data: T[]; pagination?: { has_more?: boolean; next_cursor?: string } }

export async function walletDetail(ctx: Ctx, address: string, cursor?: string) {
  const wallet = address.toLowerCase();
  const q = (extra: string) => `${DATA_API}${extra}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
  const trades = await cached(`t:${wallet}:${cursor ?? ''}`, () => getJson<Page<Record<string, any>>>(q(`/trades?user=${wallet}&limit=100`), { retries: 1 }));
  const mapTrade = (t: Record<string, any>) => ({
    ts: t.timestamp, side: t.side, outcome: t.outcome, price: t.price, size: t.size, usd: Math.round(t.size * t.price),
    title: t.title, url: usLink(ctx.db, t.event_slug || t.slug, t.title).url, tx: t.transaction_hash,
  });
  if (cursor) return { wallet, trades: (trades.data ?? []).map(mapTrade), nextCursor: trades.pagination?.has_more ? trades.pagination.next_cursor : null };

  const positions = await cached(`p:${wallet}`, () => getJson<Page<Record<string, any>>>(`${DATA_API}/positions?user=${wallet}&status=OPEN&sortBy=TIMESTAMP&sizeThreshold=0&limit=100`, { retries: 1 }));
  const w = loadWatchlist(ctx.db).find((x) => x.wallet === wallet);
  const signals = (ctx.db.raw.prepare("SELECT id, json_extract(data, '$.kind') kind, link, score, alerted_at, detected_at, subject, reasons FROM signals WHERE source = 'whale' AND instr(lower(data), ?) > 0 ORDER BY detected_at DESC LIMIT 20")
    .all(wallet) as Array<Record<string, any>>).map((r) => ({ id: r.id, kind: r.kind, score: r.score, alerted: !!r.alerted_at, at: r.detected_at, subject: r.subject, link: signalUsUrl(ctx, r.link, r.subject), reasons: JSON.parse(r.reasons ?? '[]') }));
  const name = w?.name || trades.data?.[0]?.name || trades.data?.[0]?.pseudonym || null;
  return {
    wallet, name, watched: !!w, rank: w?.rank ?? null, tags: w?.tags ?? [], pnl: w?.pnl ?? null, volume: w?.volume ?? null, stats: w?.stats ?? null,
    positions: (positions.data ?? [])
      .filter((p) => p.current_size > 0 && p.current_price > 0.001) // resolved losers sit at ~0: not "open" in any useful sense
      .map((p) => ({ title: p.title, outcome: p.outcome, url: usLink(ctx.db, p.event_slug || p.slug, p.title).url, size: p.current_size, avgPrice: p.avg_price, price: p.current_price, value: p.current_value, cost: p.total_cost_usdc, pnl: p.total_pnl, pnlPct: p.percent_pnl, endDate: p.end_date }))
      .sort((a, b) => b.value - a.value).slice(0, 25),
    trades: (trades.data ?? []).map(mapTrade),
    nextCursor: trades.pagination?.has_more ? trades.pagination.next_cursor : null,
    signals,
    profileUrl: `https://polymarket.com/profile/${wallet}`,
  };
}
