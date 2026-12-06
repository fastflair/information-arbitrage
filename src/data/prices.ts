/** Free stock prices from Yahoo's public chart endpoint (unofficial; cached 5 min). */
import { getJson } from '../lib/http.ts';

const cache = new Map<string, { at: number; v: number | null }>();

export async function currentPrice(ticker: string): Promise<number | null> {
  const key = ticker.toUpperCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 300_000) return hit.v;
  let v: number | null = null;
  try {
    const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(key.replace('.', '-'))}?range=1d&interval=1d`, { userAgent: 'Mozilla/5.0', retries: 1 });
    v = j?.chart?.result?.[0]?.meta?.regularMarketPrice ?? null;
  } catch { v = null; }
  cache.set(key, { at: Date.now(), v });
  return v;
}

/** Close on (or the last trading day before) a date, for congressional trades that report no price. */
export async function closeOn(ticker: string, date: string): Promise<number | null> {
  const t = Date.parse(`${date}T00:00:00Z`) / 1000;
  if (!Number.isFinite(t)) return null;
  try {
    const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker.toUpperCase().replace('.', '-'))}?period1=${t - 6 * 86400}&period2=${t + 86400}&interval=1d`, { userAgent: 'Mozilla/5.0', retries: 1 });
    const closes: Array<number | null> = j?.chart?.result?.[0]?.indicators?.quote?.[0]?.close ?? [];
    return [...closes].reverse().find((c): c is number => typeof c === 'number') ?? null;
  } catch { return null; }
}

export interface Bar { date: string; close: number; low: number }
const histCache = new Map<string, { at: number; bars: Bar[] }>();

/** Daily bars from `fromDate` to today (cached 6h per ticker+start). */
export async function dailyHistory(ticker: string, fromDate: string): Promise<Bar[]> {
  const key = `${ticker.toUpperCase()}|${fromDate}`;
  const hit = histCache.get(key);
  if (hit && Date.now() - hit.at < 6 * 3_600_000) return hit.bars;
  const p1 = Math.floor(Date.parse(`${fromDate.slice(0, 10)}T00:00:00Z`) / 1000) - 7 * 86400;
  let bars: Bar[] = [];
  try {
    const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker.toUpperCase().replace('.', '-'))}?period1=${p1}&period2=${Math.floor(Date.now() / 1000)}&interval=1d`, { userAgent: 'Mozilla/5.0', retries: 1 });
    const r = j?.chart?.result?.[0];
    const ts: number[] = r?.timestamp ?? [], q = r?.indicators?.quote?.[0] ?? {};
    bars = ts.map((t, i) => ({ date: new Date(t * 1000).toISOString().slice(0, 10), close: q.close?.[i], low: q.low?.[i] ?? q.close?.[i] }))
      .filter((b) => typeof b.close === 'number' && b.close > 0);
  } catch { bars = []; }
  histCache.set(key, { at: Date.now(), bars });
  return bars;
}
