/**
 * PICKS — a paper portfolio of the recommended buys, started on the day this shipped and kept forever.
 *
 * After every ranking refresh (the dip bot, every 30 min), during regular US market hours only:
 *   sell  any open pick whose exit rule fires on the latest price (rule: config `picks.exit`, chosen by `strategy` backtest)
 *   buy   the highest-ranked "Buy candidate" stocks into free slots (10 slots, 10% of the portfolio each)
 * Prices are recorded as found (the latest trade), so "% gain" is entry → now for open picks and entry → exit for sold ones.
 * The rules are the same code as the backtest (src/strategy.ts stepDay). Paper only: nothing is ever traded.
 */
import type { Ctx } from '../context.ts';
import { currentPrice, dailyHistory } from '../data/prices.ts';
import type { Highlight } from './highlights.ts';
import { DEFAULT_RULES, computeIndicators, describeExit, stepDay, type Candidate, type PortState, type Position, type Quote, type Rules } from '../strategy.ts';
import { sendTelegram } from '../lib/telegram.ts';

export const picksRules = (ctx: Ctx): Rules => {
  const p = ctx.cfg.picks ?? {};
  return { ...DEFAULT_RULES, ...p, entry: { ...DEFAULT_RULES.entry, ...(p.entry ?? {}) }, exit: { ...DEFAULT_RULES.exit, ...(p.exit ?? {}) } } as Rules;
};

// NYSE full-day closures (weekends are handled separately). Extend yearly.
const HOLIDAYS = new Set(['2026-12-25', '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24']);
export function etClock(at = new Date()) {
  const f = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' })
    .formatToParts(at).map((p) => [p.type, p.value]));
  const day = `${f.year}-${f.month}-${f.day}`, minutes = Number(f.hour) * 60 + Number(f.minute);
  const tradingDay = !['Sat', 'Sun'].includes(f.weekday) && !HOLIDAYS.has(day);
  return { day, minutes, tradingDay, open: tradingDay && minutes >= 9 * 60 + 35 && minutes <= 15 * 60 + 58 };
}

interface StateKv { cash: number; start: number; startedAt: string; startDay: string; startSpy: number | null; lastExit: Record<string, string> }
type Row = { id: number; ticker: string; found_at: string; entry_date: string; entry_price: number; shares: number; cost: number; peak: number; score: number; setup: string; why: string | null; status: string;
  exit_at: string | null; exit_date: string | null; exit_price: number | null; exit_reason: string | null; ret: number | null; days: number | null; last_price: number | null; last_at: string | null; notes: string };

const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const pct = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;

/** Session dates (SPY's calendar) plus today, for counting trading days held. */
async function calendar(fromDay: string, today: string): Promise<(a: string, b: string) => number> {
  const dates = (await dailyHistory('SPY', fromDay)).map((b) => b.date).filter((d) => d < today);
  dates.push(today);
  const rank = (d: string) => { let lo = 0, hi = dates.length; while (lo < hi) { const m = (lo + hi) >> 1; if (dates[m] <= d) lo = m + 1; else hi = m; } return lo; };
  return (a, b) => rank(b) - rank(a);
}

/** Latest price plus the indicators the backtest sees, computed with today's bar = the latest price (as the backtest uses that day's close). */
async function liveQuote(ticker: string, today: string, withInd: boolean): Promise<Quote | null> {
  const close = await currentPrice(ticker);
  if (!close) return null;
  if (!withInd) return { close, ma20: null, ma50: null };
  const done = (await dailyHistory(ticker, new Date(Date.now() - 200 * 86_400_000).toISOString().slice(0, 10)).catch(() => [])).filter((b) => b.date < today);
  const ind = computeIndicators([...done, { date: today, close, high: close, low: close }]).at(-1)!;
  return { close, ma20: ind.sma20, ma50: ind.sma50, ind };
}

export async function runPicks(ctx: Ctx, highlights: Highlight[], at = new Date()): Promise<void> {
  if (ctx.cfg.picks?.enabled === false) return;
  const { db, log } = ctx, r = picksRules(ctx), clock = etClock(at), today = clock.day, now = at.toISOString();
  let kv = db.kvGet<StateKv>('picks:state');
  if (!kv) {
    if (!clock.open) return; // the portfolio starts at the first market-hours check
    kv = { cash: 100, start: 100, startedAt: now, startDay: today, startSpy: await currentPrice('SPY'), lastExit: {} };
    log(`picks: portfolio started ${today} (${describeExit(r.exit)})`);
  }
  const rows = db.raw.prepare("SELECT * FROM picks WHERE status = 'open'").all() as unknown as Row[];
  const st: PortState = { cash: kv.cash, start: kv.start, closed: [], lastExit: kv.lastExit,
    positions: rows.map((p) => ({ ticker: p.ticker, entryDate: p.entry_date, entryPrice: p.entry_price, shares: p.shares, cost: p.cost, peak: p.peak, score: p.score, setup: p.setup, why: p.why ?? undefined })) };
  const buys = highlights.filter((h) => h.assessment === 'buy');
  const candidates: Candidate[] = buys.slice(0, 40).map((h) => ({ ticker: h.ticker, score: h.score, setup: h.setup, why: h.why }));
  const e = r.exit, needMa = e.trend !== 'none' || (e.macd ?? 'none') !== 'none' || (e.rsi ?? 'none') !== 'none' || !!e.atrTrail;
  const quotes = new Map<string, Quote | null>();
  for (const p of st.positions) quotes.set(p.ticker, await liveQuote(p.ticker, today, needMa));
  if (clock.open) for (const c of candidates.slice(0, r.maxPositions * 3)) if (!quotes.has(c.ticker)) quotes.set(c.ticker, await liveQuote(c.ticker, today, false));
  const quote = (t: string) => quotes.get(t) ?? null;

  let opened: Position[] = [], closed: ReturnType<typeof stepDay>['closed'] = [];
  if (clock.open) {
    const earliest = [today, ...st.positions.map((p) => p.entryDate), ...Object.values(st.lastExit)].sort()[0];
    const tradingDays = await calendar(new Date(Date.parse(earliest + 'T00:00:00Z') - 10 * 86_400_000).toISOString().slice(0, 10), today);
    ({ opened, closed } = stepDay(st, today, quote, candidates, new Set(buys.map((h) => h.ticker)), r, tradingDays));
  }
  // Persist: sells, buys, then marks on what is still open.
  for (const c of closed)
    db.raw.prepare("UPDATE picks SET status = 'closed', exit_at = ?, exit_date = ?, exit_price = ?, exit_reason = ?, ret = ?, days = ?, last_price = ?, last_at = ?, peak = ? WHERE status = 'open' AND ticker = ?")
      .run(now, c.exitDate, c.exitPrice, c.reason, c.ret, c.days, c.exitPrice, now, c.peak, c.ticker);
  for (const p of opened)
    db.raw.prepare('INSERT INTO picks (ticker, found_at, entry_date, entry_price, shares, cost, peak, score, setup, why, last_price, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(p.ticker, now, p.entryDate, p.entryPrice, p.shares, p.cost, p.peak, p.score, p.setup, p.why ?? null, p.entryPrice, now);
  for (const p of st.positions) {
    const q = quote(p.ticker);
    if (q) db.raw.prepare("UPDATE picks SET last_price = ?, last_at = ?, peak = ? WHERE status = 'open' AND ticker = ?").run(q.close, now, p.peak, p.ticker);
  }
  const value = st.cash + st.positions.reduce((a, p) => a + p.shares * (quote(p.ticker)?.close ?? p.entryPrice), 0);
  const spy = await currentPrice('SPY');
  if (clock.tradingDay) db.raw.prepare('INSERT INTO pick_nav (day, value, cash, spy, positions, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET value = excluded.value, cash = excluded.cash, spy = excluded.spy, positions = excluded.positions, at = excluded.at')
    .run(today, value, st.cash, spy, st.positions.length, now); // one point per session (weekend marks would add flat days)
  db.kvSet('picks:state', { ...kv, cash: st.cash, lastExit: st.lastExit });

  if (opened.length || closed.length) {
    const spyRet = kv.startSpy && spy ? ` (SPY ${pct(spy / kv.startSpy - 1)})` : '';
    const lines = [
      `📈 PICKS · ${opened.length ? `${opened.length} bought` : ''}${opened.length && closed.length ? ', ' : ''}${closed.length ? `${closed.length} sold` : ''} · portfolio ${pct(value / kv.start - 1)} since ${kv.startDay}${spyRet}`,
      ...closed.map((c) => `SELL $${c.ticker} at $${c.exitPrice.toFixed(2)} · ${pct(c.ret)} in ${c.days} trading days · ${c.reason}`),
      ...opened.map((p) => `BUY $${p.ticker} at $${p.entryPrice.toFixed(2)} · rank ${p.score} ${p.setup} · ${Math.round((p.cost / value) * 100)}% of portfolio`),
      `Open (${st.positions.length}/${r.maxPositions}): ${st.positions.map((p) => p.ticker).join(',') || '—'}`,
    ];
    await sendTelegram(ctx, lines.join('\n'));
    db.emit('picks', { opened: opened.map((p) => p.ticker), closed: closed.map((c) => c.ticker) });
  }
  log(`picks: ${st.positions.length}/${r.maxPositions} open, ${opened.length} bought, ${closed.length} sold, value ${pct(value / kv.start - 1)}${clock.open ? '' : ' (market closed: marks only)'}`);
}

/** An insider sold shares of a stock we hold: note it on the pick and say so (information, not an exit rule: untested). */
export async function notePickSale(ctx: Ctx, ticker: string, note: { date: string; who: string; usd: number; plan: boolean; link: string }): Promise<void> {
  const row = ctx.db.raw.prepare("SELECT id, notes, entry_price, last_price FROM picks WHERE status = 'open' AND ticker = ?").get(ticker) as { id: number; notes: string; entry_price: number; last_price: number } | undefined;
  if (!row) return;
  const notes = JSON.parse(row.notes) as Array<Record<string, unknown>>;
  if (notes.some((n) => n.link === note.link)) return;
  notes.push({ kind: 'insider-sale', ...note });
  ctx.db.raw.prepare('UPDATE picks SET notes = ? WHERE id = ?').run(JSON.stringify(notes), row.id);
  if (note.plan) return; // pre-scheduled 10b5-1 sales are routine: noted on the pick (dashboard), not pushed
  const usd = note.usd >= 1e6 ? `$${(note.usd / 1e6).toFixed(2)}M` : `$${Math.round(note.usd / 1e3)}K`;
  await sendTelegram(ctx, `⚠️ INSIDER SALE in open pick $${ticker}: ${note.who} sold ${usd} on ${note.date}\nPick ${pct((row.last_price ?? row.entry_price) / row.entry_price - 1)} since entry. Not an automatic sell.\nFiling: ${note.link}`);
}

export const openPickTickers = (ctx: Ctx): Set<string> =>
  new Set((ctx.db.raw.prepare("SELECT ticker FROM picks WHERE status = 'open'").all() as Array<{ ticker: string }>).map((r) => r.ticker));

/** Everything the dashboard and the morning digest show. */
export function picksView(ctx: Ctx) {
  const { db } = ctx, r = picksRules(ctx), kv = db.kvGet<StateKv>('picks:state');
  const all = db.raw.prepare('SELECT * FROM picks ORDER BY found_at DESC').all() as unknown as Row[];
  const nav = db.raw.prepare('SELECT day, value, cash, spy, positions FROM pick_nav ORDER BY day').all() as Array<{ day: string; value: number; cash: number; spy: number | null; positions: number }>;
  const open = all.filter((p) => p.status === 'open').map((p) => ({ ...p, notes: JSON.parse(p.notes), gain: (p.last_price ?? p.entry_price) / p.entry_price - 1, value: p.shares * (p.last_price ?? p.entry_price) }));
  const closed = all.filter((p) => p.status === 'closed').map((p) => ({ ...p, notes: JSON.parse(p.notes) }));
  const last = nav.at(-1), value = last?.value ?? 100;
  const wins = closed.filter((p) => (p.ret ?? 0) > 0).length;
  const bt = db.kvGet<Record<string, any>>('strategy:backtest');
  return {
    started: kv ? { at: kv.startedAt, day: kv.startDay } : null, rules: r, describe: describeExit(r.exit),
    summary: {
      valuePct: value / (kv?.start ?? 100) - 1, spyPct: kv?.startSpy && last?.spy ? last.spy / kv.startSpy - 1 : null, cash: kv ? (last?.cash ?? kv.cash) / value : 1,
      open: open.length, maxPositions: r.maxPositions, closed: closed.length, winRate: closed.length ? wins / closed.length : null,
      avgClosed: closed.length ? avg(closed.map((p) => p.ret ?? 0)) : null, avgOpen: open.length ? avg(open.map((p) => p.gain)) : null,
    },
    open, closed, nav: nav.map((n) => ({ d: n.day, v: n.value, spy: kv?.startSpy && n.spy ? (n.spy / kv.startSpy) * 100 : null })),
    backtest: bt ? { at: bt.generatedAt, start: bt.start, end: bt.end, chosen: bt.chosen, baselines: bt.baselines, curve: bt.curve, families: bt.families, cleanByHold: bt.cleanByHold, walkForward: bt.walkForward, top: (bt.top ?? []).slice(0, 5), combos: bt.combos, qualifying: bt.qualifying, exitReasons: bt.exitReasons } : null,
  };
}
