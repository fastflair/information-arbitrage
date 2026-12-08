/**
 * TRACK RECORD — how the alerts you were actually sent have done since. Reference price: the first daily close on or
 * after the alert (an alert after the close counts from the next session). Returns after 5 / 20 / 60 trading days and
 * to date, each also as excess over SPY for the same sessions. Stock alerts only (whale bets resolve on Polymarket).
 * Backfilled history (bulk-marked, never sent) is excluded: only alerts sent within a day of detection count.
 */
import type { Ctx } from './context.ts';
import { dailyHistory, type Bar } from './data/prices.ts';

export const scoreBand = (s: number) => (s >= 90 ? '90+' : s >= 80 ? '80–89' : '<80');
const r1 = (x: number | null) => (x === null ? null : Math.round(x * 1000) / 10);

export interface TrackRow { id: string; source: string; ticker: string; score: number; band: string; alertedAt: string; refDate: string | null; ref: number | null; last: number | null;
  toDate: number | null; toDateExcess: number | null; r5: number | null; r20: number | null; r60: number | null; x5: number | null; x20: number | null; x60: number | null; sessions: number }

/** Pure: forward returns from the first bar on/after `day`. */
export function forwardFrom(bars: Bar[], spy: Bar[], day: string) {
  const i = bars.findIndex((b) => b.date >= day);
  if (i < 0) return null;
  const si = spy.findIndex((b) => b.date >= bars[i].date);
  const at = (h: number) => {
    const j = i + h, sj = si + h;
    if (j >= bars.length || si < 0 || sj >= spy.length) return { r: null, x: null };
    const r = bars[j].close / bars[i].close - 1;
    return { r, x: r - (spy[sj].close / spy[si].close - 1) };
  };
  const last = bars.at(-1)!, toDate = last.close / bars[i].close - 1, spyNow = si >= 0 ? spy.at(-1)!.close / spy[si].close - 1 : 0;
  return { refDate: bars[i].date, ref: bars[i].close, last: last.close, toDate, toDateExcess: toDate - spyNow, sessions: bars.length - 1 - i, h5: at(5), h20: at(20), h60: at(60) };
}

export async function refreshTrackRecord(ctx: Ctx) {
  const rows = ctx.db.raw.prepare(`SELECT id, source, ticker, score, alerted_at FROM signals WHERE alerted_at IS NOT NULL AND ticker IS NOT NULL
    AND json_extract(data, '$.backfill') IS NULL AND julianday(alerted_at) - julianday(detected_at) < 1 ORDER BY alerted_at DESC`).all() as Array<{ id: string; source: string; ticker: string; score: number; alerted_at: string }>;
  const out: TrackRow[] = [];
  if (rows.length) {
    const first = rows.map((r) => r.alerted_at).sort()[0].slice(0, 10);
    const from = new Date(Date.parse(first + 'T00:00:00Z') - 10 * 86_400_000).toISOString().slice(0, 10);
    const spy = await dailyHistory('SPY', from);
    for (const a of rows) {
      const et = new Date(a.alerted_at).toLocaleString('en-CA', { timeZone: 'America/New_York', hour12: false });
      const [d, t] = et.split(', '), afterClose = Number(t.slice(0, 2)) >= 16;
      const day = afterClose ? new Date(Date.parse(d + 'T00:00:00Z') + 86_400_000).toISOString().slice(0, 10) : d;
      const f = forwardFrom(await dailyHistory(a.ticker, from).catch(() => []), spy, day);
      out.push({ id: a.id, source: a.source, ticker: a.ticker, score: a.score, band: scoreBand(a.score), alertedAt: a.alerted_at, refDate: f?.refDate ?? null, ref: f?.ref ?? null, last: f?.last ?? null,
        toDate: r1(f?.toDate ?? null), toDateExcess: r1(f?.toDateExcess ?? null), r5: r1(f?.h5.r ?? null), r20: r1(f?.h20.r ?? null), r60: r1(f?.h60.r ?? null),
        x5: r1(f?.h5.x ?? null), x20: r1(f?.h20.x ?? null), x60: r1(f?.h60.x ?? null), sessions: f?.sessions ?? 0 });
    }
  }
  const group = (key: (r: TrackRow) => string) => {
    const g = new Map<string, TrackRow[]>();
    for (const r of out) if (r.toDate !== null) g.set(key(r), [...(g.get(key(r)) ?? []), r]);
    const avg = (xs: Array<number | null>) => { const v = xs.filter((x): x is number => x !== null); return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null; };
    return [...g].map(([k, v]) => ({ key: k, n: v.length, toDate: avg(v.map((x) => x.toDate)), toDateExcess: avg(v.map((x) => x.toDateExcess)), beat: Math.round((v.filter((x) => (x.toDateExcess ?? 0) > 0).length / v.length) * 100),
      n20: v.filter((x) => x.r20 !== null).length, r20: avg(v.map((x) => x.r20)), x20: avg(v.map((x) => x.x20)), n60: v.filter((x) => x.r60 !== null).length, x60: avg(v.map((x) => x.x60)) }));
  };
  const result = { at: new Date().toISOString(), alerts: out, all: group(() => 'all')[0] ?? null, bySource: group((r) => r.source), byBand: group((r) => r.band) };
  ctx.db.kvSet('trackrecord', result);
  return result;
}
