/**
 * Market topics from Polymarket's free Gamma API (event tags such as crypto, bitcoin, finance, earnings, fed).
 * Tags are cached in SQLite for a week per event; game-shaped sports slugs are skipped without a request.
 */
import type { Ctx } from '../context.ts';
import { getJson } from '../lib/http.ts';
import { noiseMarket } from '../bots/whales.ts';

export type MarketCategory = 'stocks' | 'crypto' | 'macro' | 'other';
const GAMMA = 'https://gamma-api.polymarket.com';
const WEEK = 7 * 86_400_000;

const CRYPTO = ['crypto', 'crypto-prices', 'bitcoin', 'ethereum', 'solana', 'xrp', 'crypto-legal', 'stablecoins', 'memecoins', 'defi', 'etfs'];
const STOCKS = ['stocks', 'equities', 'earnings', 'ipos', 'ipo', 'finance', 'business', 'corporate-financials', 'big-tech', 'privates', 'tesla', 'nvidia', 'apple', 'sp-500', 'nasdaq', 'mergers', 'acquisitions'];
const MACRO = ['fed', 'fomc', 'fed-rates', 'economy', 'economic-policy', 'cpi-release', 'inflation', 'macro-indicators', 'macro-single', 'gdp', 'jobs', 'recession', 'tariffs', 'Global-Rates', 'treasuries'];
const SPORTS = ['sports', 'esports', 'games'];

/** Pure: one category from an event's tag slugs. Sports wins over everything; crypto over stocks over macro. */
export function categorize(tags: string[]): MarketCategory {
  const has = (list: string[]) => tags.some((t) => list.includes(t));
  if (has(SPORTS)) return 'other';
  if (has(CRYPTO)) return 'crypto';
  if (has(STOCKS)) return 'stocks';
  if (has(MACRO)) return 'macro';
  return 'other';
}

export function cachedCategory(ctx: Ctx, eventSlug: string): MarketCategory | null {
  return ctx.db.kvGet<{ category: MarketCategory }>(`mtag:${eventSlug}`, WEEK)?.category ?? null;
}

/** Tag up to `max` untagged event slugs from recent watched-wallet trades. Free; ~1 request per new event. */
export async function tagRecentMarkets(ctx: Ctx, max = 40): Promise<number> {
  const { db, cfg } = ctx;
  const rows = db.raw.prepare("SELECT event_slug, MAX(slug) slug, MAX(title) title FROM whale_trades WHERE ts >= ? AND event_slug <> '' GROUP BY event_slug ORDER BY MAX(ts) DESC")
    .all(Math.floor(Date.now() / 1000) - 7 * 86_400) as Array<{ event_slug: string; slug: string; title: string }>;
  let done = 0;
  for (const r of rows) {
    if (done >= max) break;
    if (cachedCategory(ctx, r.event_slug)) continue;
    const noise = noiseMarket({ slug: r.slug, eventSlug: r.event_slug, title: r.title }, cfg.whales.excludeSlugPrefixes);
    if (noise === 'sports market') { db.kvSet(`mtag:${r.event_slug}`, { category: 'other', tags: ['sports'] }); continue; }
    try {
      const j = await getJson<Array<{ tags?: Array<{ slug?: string }> }>>(`${GAMMA}/events?slug=${encodeURIComponent(r.event_slug)}`, { retries: 1 });
      const tags = (j?.[0]?.tags ?? []).map((t) => t.slug ?? '').filter(Boolean);
      db.kvSet(`mtag:${r.event_slug}`, { category: categorize(tags), tags, shortTerm: noise !== null });
      done++;
    } catch { /* try again next pass */ }
  }
  return done;
}
