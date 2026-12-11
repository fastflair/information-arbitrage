/**
 * DIP ENTRY — paper tracking only (no alerts, no portfolio): the best entry from the indicator lab (2026-12), kept on record
 * until it has enough trades (100+) to tell whether it is real. Lab result: +1.2% per trade on 34 trades, not significant.
 *
 * Universe: every live Form 4 / House buy notice (backfilled history excluded), one per stock per 5 sessions.
 * Entry: from the first open after the monitor saw the notice, within `window` (3) sessions: buy at the next open once the
 *   previous close shows RSI(2) < 10, stochastic %K(14) < 20 and annualised volatility ≤ 60% (a sharp dip in a calmer stock).
 *   No such close in the window = expired (no trade).
 * Exit: at the next open after a close with RSI(2) ≥ 90, a second down close in a row, or a close ≥ +5% over entry;
 *   otherwise at the close of the 10th session. 0.1% cost a side.
 * Daily bars only, completed sessions only (today's bar is used once the session has closed), so every number is the rule as tested.
 */
import type { Ctx } from '../context.ts';
import { dailyHistory, type Bar } from '../data/prices.ts';
import { computeIndicators, type Ind } from '../strategy.ts';
import { etClock } from './picks.ts';

export const DIP_RULE = { window: 3, rsi2Below: 10, stochBelow: 20, maxVol: 0.6, rsi2Exit: 90, takePct: 5, maxHold: 10, costPct: 0.2 };
type R = typeof DIP_RULE;

/** Pure: index of the first open at or after `seenAt` (ISO, UTC). */
export function firstOpenAfter(bars: Bar[], seenAt: string): number {
  const et = etClock(new Date(seenAt));
  let i = bars.findIndex((b) => b.date >= et.day);
  if (i >= 0 && bars[i].date === et.day && et.minutes >= 9 * 60 + 30) i++;
  return i < 0 ? bars.length : i;
}

/** Pure: the entry bar (bought at its open), or -1 = not yet decided, -2 = window passed without a dip. */
export function dipEntry(bars: Bar[], ind: Ind[], i0: number, r: R = DIP_RULE): number {
  for (let w = 0; w < r.window; w++) {
    const i = i0 + w;
    if (i >= bars.length) return -1;
    const x = ind[i - 1];
    if (x?.rsi2 != null && x.stoch != null && x.vol != null && x.rsi2 < r.rsi2Below && x.stoch < r.stochBelow && x.vol <= r.maxVol) return i;
  }
  return -2;
}

/** Pure: the exit for a buy at the open of `e`, or null while still open. */
export function dipExit(bars: Bar[], ind: Ind[], e: number, r: R = DIP_RULE): { idx: number; price: number; reason: string } | null {
  const entry = bars[e].open ?? bars[e].close;
  for (let t = 0; t < r.maxHold; t++) {
    const j = e + t;
    if (j >= bars.length) return null;
    const x = ind[j], c = bars[j].close;
    const why = x.rsi2 != null && x.rsi2 >= r.rsi2Exit ? `RSI(2) ${Math.round(x.rsi2)}`
      : x.pclose != null && x.pclose2 != null && c < x.pclose && x.pclose < x.pclose2 ? '2 down days'
      : c >= entry * (1 + r.takePct / 100) ? `+${r.takePct}% target` : null;
    if (t === r.maxHold - 1) return { idx: j, price: c, reason: why ?? `time (${r.maxHold} sessions)` };
    if (why) return j + 1 < bars.length ? { idx: j + 1, price: bars[j + 1].open ?? bars[j + 1].close, reason: why } : null;
  }
  return null;
}

type Row = { id: string; ticker: string; signal_id: string; source: string; seen_at: string; status: string; i0_date: string | null; entry_date: string | null;
  entry_price: number | null; exit_date: string | null; exit_price: number | null; exit_reason: string | null; ret: number | null; days: number | null; updated_at: string | null };

export async function runDipPaper(ctx: Ctx, at = new Date()): Promise<void> {
  const { db } = ctx;
  const started = db.kvGet<string>('dippaper:start') ?? (db.kvSet('dippaper:start', at.toISOString()), at.toISOString());
  // New notices: live only (backfills are stamped 12:00 UTC on the filing day and flagged), one per stock per ~5 sessions.
  const fresh = db.raw.prepare(`SELECT id, source, ticker, detected_at FROM signals WHERE side = 'buy' AND source IN ('form4', 'house') AND ticker <> ''
    AND detected_at >= ? AND coalesce(json_extract(data, '$.backfill'), 0) = 0 ORDER BY detected_at`).all(started) as Array<{ id: string; source: string; ticker: string; detected_at: string }>;
  const recent = db.raw.prepare('SELECT 1 FROM dip_paper WHERE ticker = ? AND seen_at > ? LIMIT 1');
  const ins = db.raw.prepare("INSERT OR IGNORE INTO dip_paper (id, ticker, signal_id, source, seen_at, status) VALUES (?, ?, ?, ?, ?, 'waiting')");
  for (const s of fresh) {
    if (db.raw.prepare('SELECT 1 FROM dip_paper WHERE signal_id = ?').get(s.id)) continue;
    if (recent.get(s.ticker, new Date(Date.parse(s.detected_at) - 7 * 86_400_000).toISOString())) continue;
    ins.run(`${s.ticker}:${s.detected_at.slice(0, 10)}`, s.ticker, s.id, s.source, s.detected_at);
  }
  const clock = etClock(at), doneToday = !clock.tradingDay || clock.minutes >= 16 * 60 + 15;
  const rows = db.raw.prepare("SELECT * FROM dip_paper WHERE status IN ('waiting', 'open')").all() as Row[];
  const upd = db.raw.prepare('UPDATE dip_paper SET status = ?, i0_date = ?, entry_date = ?, entry_price = ?, exit_date = ?, exit_price = ?, exit_reason = ?, ret = ?, days = ?, updated_at = ? WHERE id = ?');
  for (const r of rows) {
    const all = await dailyHistory(r.ticker, new Date(Date.parse(r.seen_at) - 400 * 86_400_000).toISOString().slice(0, 10)).catch(() => [] as Bar[]);
    const bars = all.filter((b) => b.date < clock.day || doneToday);
    if (bars.length < 60) continue;
    const ind = computeIndicators(bars), i0 = firstOpenAfter(bars, r.seen_at);
    const e = r.status === 'open' && r.entry_date ? bars.findIndex((b) => b.date === r.entry_date) : dipEntry(bars, ind, i0);
    const i0d = bars[i0]?.date ?? null, now = at.toISOString();
    if (e === -2) { upd.run('expired', i0d, null, null, null, null, 'no dip in the window', null, null, now, r.id); continue; }
    if (e < 0) continue;
    const entry = bars[e].open ?? bars[e].close, x = dipExit(bars, ind, e);
    const ret = x ? x.price / entry - 1 - DIP_RULE.costPct / 100 : null;
    upd.run(x ? 'closed' : 'open', i0d, bars[e].date, entry, x ? bars[x.idx].date : null, x?.price ?? null, x?.reason ?? null, ret, x ? x.idx - e + 1 : null, now, r.id);
  }
}

export function dipPaperView(ctx: Ctx) {
  const rows = ctx.db.raw.prepare('SELECT * FROM dip_paper ORDER BY seen_at DESC').all() as Row[];
  const closed = rows.filter((r) => r.status === 'closed' && r.ret != null);
  const rets = closed.map((r) => r.ret!);
  return {
    rule: DIP_RULE, since: ctx.db.kvGet<string>('dippaper:start'),
    watched: rows.length, waiting: rows.filter((r) => r.status === 'waiting').length, expired: rows.filter((r) => r.status === 'expired').length,
    open: rows.filter((r) => r.status === 'open'), closedN: closed.length,
    avgRet: rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : null, winRate: rets.length ? rets.filter((x) => x > 0).length / rets.length : null,
    total: rets.reduce((a, b) => a + b, 0), recent: rows.filter((r) => r.status === 'closed' || r.status === 'open').slice(0, 30),
  };
}
