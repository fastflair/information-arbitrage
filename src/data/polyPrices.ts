/**
 * Polymarket price history (data-api v2). The old CLOB /prices-history endpoint was retired (HTTP 410).
 * The v2 endpoint takes unix seconds and allows at most 15 days per request, so longer spans are split into windows,
 * and each window is paged with its cursor.
 */
import { getJson } from '../lib/http.ts';

export interface PricePoint { t: number; p: number }
const API = 'https://data-api.polymarket.com/v2/prices-history';
const MAX_SPAN = 14 * 86_400;

/** Prices of one outcome token between two unix times (seconds), oldest first. Errors give an empty list. */
export async function priceHistory(tokenId: string, start: number, end: number, bucketSeconds = 3600): Promise<PricePoint[]> {
  const out = new Map<number, number>();
  for (let s = Math.floor(start); s < end; s += MAX_SPAN) {
    const e = Math.min(Math.ceil(end), s + MAX_SPAN);
    let cursor: string | undefined;
    for (let page = 0; page < 12; page++) {
      const url = `${API}?token_id=${encodeURIComponent(tokenId)}&start=${s}&end=${e}&bucket_seconds=${bucketSeconds}&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const d = await getJson<{ data?: Array<{ timestamp: number; price: number }>; pagination?: { has_more?: boolean; next_cursor?: string } }>(url, { retries: 1 }).catch(() => null);
      for (const x of d?.data ?? []) out.set(x.timestamp, x.price);
      if (!d?.pagination?.has_more || !d.pagination.next_cursor) break;
      cursor = d.pagination.next_cursor;
    }
  }
  return [...out].sort((a, b) => a[0] - b[0]).map(([t, p]) => ({ t, p }));
}
