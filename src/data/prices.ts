/**
 * Stock prices. Alpaca Market Data when APCA_API_KEY_ID / APCA_API_SECRET_KEY are in .env (official API; daily bars
 * split-adjusted; feed APCA_DATA_FEED, default sip, which the free plan allows for history older than 15 minutes,
 * falling back to iex), otherwise Yahoo's public chart endpoint (unofficial). Keys are sent only to Alpaca.
 */
import { getJson, httpFetch } from '../lib/http.ts';

const ALPACA = 'https://data.alpaca.markets/v2/stocks';
const alpacaKeys = () => {
  const id = process.env.APCA_API_KEY_ID, secret = process.env.APCA_API_SECRET_KEY;
  return id && secret ? { 'APCA-API-KEY-ID': id, 'APCA-API-SECRET-KEY': secret } : null;
};
export const priceSource = () => (alpacaKeys() ? 'alpaca' : 'yahoo');
let feed = process.env.APCA_DATA_FEED || 'sip';
const sym = (t: string) => encodeURIComponent(t.toUpperCase().replace('-', '.'));

async function alpacaGet(path: string): Promise<any | null> {
  const headers = alpacaKeys();
  if (!headers) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await httpFetch(`${ALPACA}${path}${path.includes('?') ? '&' : '?'}feed=${feed}`, { headers, retries: 1 });
    if (res.status === 403 && feed === 'sip') { feed = 'iex'; continue; } // plan without SIP access: use IEX
    if (!res.ok) throw new Error(`Alpaca ${res.status}`);
    return res.json();
  }
  return null;
}

/** Daily bars from Alpaca (all pages), or null when Alpaca is not configured or fails. */
async function alpacaDaily(ticker: string, startIso: string): Promise<Bar[] | null> {
  if (!alpacaKeys()) return null;
  const end = new Date(Date.now() - 16 * 60_000).toISOString(); // free plan: SIP must be >= 15 min old
  const bars: Bar[] = [];
  let token = '';
  try {
    for (let page = 0; page < 20; page++) {
      const j = await alpacaGet(`/${sym(ticker)}/bars?timeframe=1Day&start=${startIso}&end=${end}&adjustment=split&limit=10000${token ? `&page_token=${token}` : ''}`);
      for (const b of j?.bars ?? []) if (b.c > 0) bars.push({ date: String(b.t).slice(0, 10), close: b.c, low: b.l ?? b.c, high: b.h ?? b.c, open: b.o ?? b.c, volume: b.v ?? 0 });
      token = j?.next_page_token ?? '';
      if (!token) break;
    }
    return bars;
  } catch { return null; }
}

/** Today's session so far: open, high and low (Alpaca's daily bar, 15+ minutes old on the free plan) widened by the
 * latest price. Without Alpaca, the latest price stands in for all three. Not cached. */
export async function todayBar(ticker: string, today: string): Promise<{ open: number; high: number; low: number } | null> {
  const px = await currentPrice(ticker);
  let bar: { open: number; high: number; low: number } | null = null;
  try {
    const j = await alpacaGet(`/${sym(ticker)}/bars?timeframe=1Day&start=${today}T00:00:00Z&end=${new Date(Date.now() - 16 * 60_000).toISOString()}&adjustment=split&limit=5`);
    const b = (j?.bars ?? []).find((x: { t: string }) => String(x.t).slice(0, 10) === today);
    if (b) bar = { open: b.o, high: b.h, low: b.l };
  } catch { /* fall back to the latest price */ }
  if (!bar) return px ? { open: px, high: px, low: px } : null;
  return px ? { open: bar.open, high: Math.max(bar.high, px), low: Math.min(bar.low, px) } : bar;
}

const cache = new Map<string, { at: number; v: number | null }>();

export async function currentPrice(ticker: string): Promise<number | null> {
  const key = ticker.toUpperCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 300_000) return hit.v;
  let v: number | null = null;
  try {
    // Latest trade: real-time IEX on the free plan (SIP latest needs a paid plan).
    const j = alpacaKeys() ? await getJson(`${ALPACA}/${sym(key)}/trades/latest?feed=iex`, { headers: alpacaKeys()!, retries: 1 }).catch(() => null) : null;
    v = j?.trade?.p ?? null;
    if (v === null) {
      const y = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(key.replace('.', '-'))}?range=1d&interval=1d`, { userAgent: 'Mozilla/5.0', retries: 1 });
      v = y?.chart?.result?.[0]?.meta?.regularMarketPrice ?? null;
    }
  } catch { v = null; }
  cache.set(key, { at: Date.now(), v });
  return v;
}

/** Close on (or the last trading day before) a date, for congressional trades that report no price. */
export async function closeOn(ticker: string, date: string): Promise<number | null> {
  const t = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(t)) return null;
  const bars = await dailyHistory(ticker, new Date(t - 7 * 86_400_000).toISOString().slice(0, 10));
  return [...bars].reverse().find((b) => b.date <= date.slice(0, 10))?.close ?? null;
}

export interface Bar { date: string; close: number; low: number; high?: number; open?: number; volume?: number }
const histCache = new Map<string, { at: number; bars: Bar[] }>();

/** Daily bars from `fromDate` to today (Alpaca, else Yahoo; cached 6h per ticker+start). */
export async function dailyHistory(ticker: string, fromDate: string): Promise<Bar[]> {
  const key = `${ticker.toUpperCase()}|${fromDate}`;
  const hit = histCache.get(key);
  if (hit && Date.now() - hit.at < 6 * 3_600_000) return hit.bars;
  const p1 = Math.floor(Date.parse(`${fromDate.slice(0, 10)}T00:00:00Z`) / 1000) - 7 * 86400;
  let bars: Bar[] = (await alpacaDaily(ticker, new Date(p1 * 1000).toISOString())) ?? [];
  if (!bars.length) try {
    const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker.toUpperCase().replace('.', '-'))}?period1=${p1}&period2=${Math.floor(Date.now() / 1000)}&interval=1d`, { userAgent: 'Mozilla/5.0', retries: 1 });
    const r = j?.chart?.result?.[0];
    const ts: number[] = r?.timestamp ?? [], q = r?.indicators?.quote?.[0] ?? {};
    bars = ts.map((t, i) => ({ date: new Date(t * 1000).toISOString().slice(0, 10), close: q.close?.[i], low: q.low?.[i] ?? q.close?.[i], high: q.high?.[i] ?? q.close?.[i], open: q.open?.[i] ?? q.close?.[i], volume: q.volume?.[i] ?? 0 }))
      .filter((b) => typeof b.close === 'number' && b.close > 0);
  } catch { bars = []; }
  histCache.set(key, { at: Date.now(), bars });
  return bars;
}
