/**
 * Paper trading for FDA signals: the plan's two entry types, run side by side on every listed, liquid candidate.
 *   early    buy at the close on the day the scanner first saw the clearance
 *   confirm  buy only if, within `confirmDays` trading days, a close is >= confirmPct above that level on
 *            volume >= confirmVolumeX x the 20-day average; otherwise no trade ("expired")
 * Exits: stop (-stopPct), target (+targetPct) or time (maxHoldDays trading days), daily bars, a day that touches
 * both counts as the stop. Fills at the stop/target level (real gaps can be worse), minus `costBps` round trip.
 * Also logs 1/5/10-day returns and the same-window return of a medical-device ETF (benchmark) for comparison.
 */
import type { Ctx } from '../context.ts';
import type { Signal } from '../types.ts';
import { dailyHistory, type Bar } from '../data/prices.ts';

type Row = Record<string, any>;

export function openPaperTrades(ctx: Ctx, signals: Signal[]): number {
  const o = ctx.cfg.fda.paper;
  const ins = ctx.db.raw.prepare(`INSERT OR IGNORE INTO fda_paper (id, k, ticker, strategy, category, detected_at, ref_date, ref_price, status, adv_usd)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let n = 0;
  for (const s of signals) {
    const d = s.data as Row;
    if (!s.ticker || !d.last || (d.advUsd ?? 0) < o.minAdvUsd) continue;
    const refDate = String(s.detectedAt).slice(0, 10);
    n += Number(ins.run(`early:${d.k}`, d.k, s.ticker, 'early', d.category, s.detectedAt, refDate, d.last, 'pending', d.advUsd ?? null).changes);
    n += Number(ins.run(`confirm:${d.k}`, d.k, s.ticker, 'confirm', d.category, s.detectedAt, refDate, d.last, 'waiting', d.advUsd ?? null).changes);
  }
  return n;
}

/** Pure: walk bars after entry and decide the exit. */
export function simulateExit(bars: Bar[], entryIdx: number, entry: number, o: { stopPct: number; targetPct: number; maxHoldDays: number }): { idx: number; price: number; reason: 'stop' | 'target' | 'time' } | null {
  const stop = entry * (1 - o.stopPct / 100), target = entry * (1 + o.targetPct / 100);
  for (let i = entryIdx + 1; i < bars.length; i++) {
    const b = bars[i];
    if ((b.low ?? b.close) <= stop) return { idx: i, price: Math.min(stop, b.close), reason: 'stop' };
    if ((b.high ?? b.close) >= target) return { idx: i, price: target, reason: 'target' };
    if (i - entryIdx >= o.maxHoldDays) return { idx: i, price: b.close, reason: 'time' };
  }
  return null;
}

/** Pure: index of the confirmation entry, or -1 (not yet), or -2 (window passed). */
export function findConfirmation(bars: Bar[], startIdx: number, ref: number, avgVol: number, o: { confirmPct: number; confirmVolumeX: number; confirmDays: number }): number {
  for (let i = startIdx + 1; i < bars.length && i - startIdx <= o.confirmDays; i++) {
    if (bars[i].close >= ref * (1 + o.confirmPct / 100) && (avgVol <= 0 || (bars[i].volume ?? 0) >= o.confirmVolumeX * avgVol)) return i;
  }
  return bars.length - 1 - startIdx >= o.confirmDays ? -2 : -1;
}

const ret = (a: number, b: number) => Math.round((b / a - 1) * 10_000) / 100;

export async function updatePaperTrades(ctx: Ctx): Promise<void> {
  const { db, cfg } = ctx;
  const o = cfg.fda.paper;
  const rows = db.raw.prepare("SELECT * FROM fda_paper WHERE status IN ('pending', 'waiting', 'open') OR r10 IS NULL AND status = 'closed'").all() as Row[];
  if (!rows.length) return;
  const upd = db.raw.prepare(`UPDATE fda_paper SET status = ?, entry_date = ?, entry_price = ?, exit_date = ?, exit_price = ?, exit_reason = ?, ret = ?, r1 = ?, r5 = ?, r10 = ?, bench_r10 = ? WHERE id = ?`);
  const benchCache = new Map<string, Bar[]>();
  for (const r of rows) {
    const from = new Date(Date.parse(r.ref_date) - 40 * 86_400_000).toISOString().slice(0, 10);
    const bars = await dailyHistory(r.ticker, from);
    const refIdx = bars.findIndex((b) => b.date >= r.ref_date);
    if (refIdx < 0) continue;
    let status = r.status, entryIdx = -1, entry = r.entry_price as number | null;
    if (status === 'pending') { entryIdx = refIdx; entry = bars[refIdx].close; status = 'open'; }
    else if (status === 'waiting') {
      const pre = bars.slice(Math.max(0, refIdx - 20), refIdx), avgVol = pre.length ? pre.reduce((a, b) => a + (b.volume ?? 0), 0) / pre.length : 0;
      const c = findConfirmation(bars, refIdx, r.ref_price, avgVol, o);
      if (c === -2) { upd.run('expired', null, null, null, null, 'no confirmation', null, null, null, null, null, r.id); continue; }
      if (c === -1) continue;
      entryIdx = c; entry = bars[c].close; status = 'open';
    } else entryIdx = bars.findIndex((b) => b.date === r.entry_date);
    if (entryIdx < 0 || !entry) continue;
    const at = (n: number) => (bars[entryIdx + n] ? ret(entry!, bars[entryIdx + n].close) : null);
    const ex = simulateExit(bars, entryIdx, entry, o);
    const net = ex ? Math.round((ret(entry, ex.price) - o.costBps / 100) * 100) / 100 : null;
    let benchR10: number | null = null;
    if (bars[entryIdx + 10]) {
      const bk = `${o.benchmark}|${from}`;
      if (!benchCache.has(bk)) benchCache.set(bk, await dailyHistory(o.benchmark, from));
      const bb = benchCache.get(bk)!, b0 = bb.find((b) => b.date >= bars[entryIdx].date), b10 = bb.find((b) => b.date >= bars[entryIdx + 10].date);
      benchR10 = b0 && b10 ? ret(b0.close, b10.close) : null;
    }
    upd.run(ex ? 'closed' : 'open', bars[entryIdx].date, entry, ex ? bars[ex.idx].date : null, ex?.price ?? null, ex?.reason ?? null, net, at(1), at(5), at(10), benchR10, r.id);
  }
}

/** Summary per strategy × category for the dashboard. */
export function paperSummary(ctx: Ctx) {
  const rows = ctx.db.raw.prepare('SELECT * FROM fda_paper ORDER BY detected_at DESC').all() as Row[];
  const groups = new Map<string, Row[]>();
  for (const r of rows) for (const key of [`${r.strategy}|all`, `${r.strategy}|${r.category}`]) groups.set(key, [...(groups.get(key) ?? []), r]);
  const avg = (xs: Array<number | null>) => { const v = xs.filter((x): x is number => x !== null && x !== undefined); return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 100) / 100 : null; };
  const summary = [...groups.entries()].map(([key, rs]) => {
    const [strategy, category] = key.split('|'), closed = rs.filter((r) => r.status === 'closed');
    return {
      strategy, category, signals: rs.length, open: rs.filter((r) => r.status === 'open').length, waiting: rs.filter((r) => r.status === 'waiting').length, expired: rs.filter((r) => r.status === 'expired').length,
      closed: closed.length, avgNet: avg(closed.map((r) => r.ret)), winRate: closed.length ? Math.round((closed.filter((r) => r.ret > 0).length / closed.length) * 1000) / 10 : null,
      worst: closed.length ? Math.min(...closed.map((r) => r.ret)) : null, r1: avg(rs.map((r) => r.r1)), r5: avg(rs.map((r) => r.r5)), r10: avg(rs.map((r) => r.r10)),
      excess10: avg(rs.map((r) => (r.r10 !== null && r.bench_r10 !== null ? r.r10 - r.bench_r10 : null))),
    };
  }).sort((a, b) => a.strategy.localeCompare(b.strategy) || (a.category === 'all' ? -1 : b.category === 'all' ? 1 : a.category.localeCompare(b.category)));
  return { summary, recent: rows.slice(0, 30) };
}
