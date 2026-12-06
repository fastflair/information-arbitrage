/** SEC lookups: ticker → CIK, CIK → SIC sector. Cached in SQLite; needs SEC_USER_AGENT. */
import type { DB } from '../db.ts';
import { getJson } from '../lib/http.ts';
import { sectorForSic } from './sectors.ts';

const DAY = 86_400_000;

export function createSec(db: DB, userAgent: string) {
  const ua = { userAgent };

  async function tickerMap(): Promise<Record<string, number>> {
    const cached = db.kvGet<Record<string, number>>('sec:tickers', 7 * DAY);
    if (cached) return cached;
    const raw = await getJson<Record<string, { cik_str: number; ticker: string }>>('https://www.sec.gov/files/company_tickers.json', ua);
    const map: Record<string, number> = {};
    for (const r of Object.values(raw)) map[r.ticker.toUpperCase()] = r.cik_str;
    db.kvSet('sec:tickers', map);
    return map;
  }

  async function sicFor(cik: number | string): Promise<{ sic: string; sicDescription: string } | null> {
    const key = `sec:sic:${Number(cik)}`;
    const cached = db.kvGet<{ sic: string; sicDescription: string }>(key, 30 * DAY);
    if (cached) return cached;
    try {
      const sub = await getJson<{ sic: string; sicDescription: string }>(`https://data.sec.gov/submissions/CIK${String(Number(cik)).padStart(10, '0')}.json`, ua);
      const v = { sic: sub.sic, sicDescription: sub.sicDescription };
      db.kvSet(key, v);
      return v;
    } catch { return null; }
  }

  return {
    enabled: !!userAgent,
    userAgent,
    sicFor,
    async cikFor(ticker: string) { return userAgent ? ((await tickerMap())[ticker.toUpperCase().replace('.', '-')] ?? null) : null; },
    async sectorForCik(cik: number | string) { const s = await sicFor(cik); return sectorForSic(s?.sic); },
    async sectorForTicker(ticker: string) {
      if (!userAgent) return null;
      const cik = (await tickerMap())[ticker.toUpperCase().replace('.', '-')];
      return cik ? sectorForSic((await sicFor(cik))?.sic) : null;
    },
  };
}
export type Sec = ReturnType<typeof createSec>;
