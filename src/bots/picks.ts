/**
 * PICKS — a paper portfolio of the recommended buys, started on the day this shipped and kept forever.
 *
 * After every ranking refresh (the dip bot, every 30 min), during regular US market hours only:
 *   sell  any open pick whose exit rule fires on the latest price (rule: config `picks.exit`, chosen by `strategy` backtest)
 *   buy   the highest-ranked "Buy candidate" stocks into free slots (10 slots, 10% of the portfolio each), when the entry rule
 *         (config `picks.entry`, chosen by `strategy entry`) allows: e.g. wait one session on the list, skip if it rose, buy next open.
 *         Day 0 = the session a stock first ranks as a buy (kv picks:watch). A stock starts over only after a whole session in which
 *         this bot ran and never saw it (kv picks:checked), so downtime or a restart never resets the list.
 * Buy alert: one Telegram message per check listing the stocks that newly meet the entry rule. Every alert is kept in the
 *   buy_signals table; a stock is not announced again within `cooldownDays` sessions of its last alert.
 * Prices are recorded as found (the latest trade), so "% gain" is entry → now for open picks and entry → exit for sold ones.
 * The rules are the same code as the backtest (src/strategy.ts stepDay). Paper only: nothing is ever traded.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ctx } from '../context.ts';
import { currentPrice, dailyHistory, todayBar, type Bar } from '../data/prices.ts';
import type { Highlight } from './highlights.ts';
import { isNewInsider } from '../data/sec.ts';
import { DEFAULT_RULES, sma4hLiveOk, computeIndicators, describeEntry, describeExit, entryFilter, stepDay, type Candidate, type PortState, type Position, type Quote, type Rules } from '../strategy.ts';
import { sendTelegramQueued } from '../lib/telegram.ts';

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

interface StateKv { cash: number; start: number; startedAt: string; startDay: string; startSpy: number | null; lastExit: Record<string, string>;
  /** SPY's price when the idle cash was last valued (picks.idleIn). */
  idleSpy?: number | null }

/** Pure: idle cash held in SPY, revalued to the latest price. The first check (no earlier price) only records it. */
export function markIdle(cash: number, last: number | null | undefined, spy: number | null, on: boolean): { cash: number; idleSpy: number | null } {
  if (!on) return { cash, idleSpy: null };
  if (!spy) return { cash, idleSpy: last ?? null };
  return { cash: last ? cash * (spy / last) : cash, idleSpy: spy };
}
type Row = { id: number; ticker: string; found_at: string; entry_date: string; entry_price: number; shares: number; cost: number; peak: number; score: number; setup: string; why: string | null; status: string;
  exit_at: string | null; exit_date: string | null; exit_price: number | null; exit_reason: string | null; ret: number | null; days: number | null; last_price: number | null; last_at: string | null; notes: string; added_at: string | null };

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
  const done = (await dailyHistory(ticker, new Date(Date.now() - 320 * 86_400_000).toISOString().slice(0, 10)).catch(() => [])).filter((b) => b.date < today);
  const ind = computeIndicators([...done, { date: today, close, high: close, low: close }]).at(-1)!;
  const last = done.at(-1);
  return { close, ma20: ind.sma20, ma50: ind.sma50, ind, settled: last ? { close: last.close, ind: computeIndicators(done).at(-1)! } : undefined };
}

type Watch = Record<string, { day0: string; lastSeen: string; firstPrice: number | null }>;

/**
 * Pure-ish: the candidates the entry rule allows today. The decision is made on the decision session's close (today's
 * live price for timing 'close'; the previous session's close for 'nextOpen' / 'nextClose', bought at today's price).
 */
async function allowedEntries(candidates: Candidate[], buyNow: Set<string>, watch: Watch, r: Rules, sessions: string[], today: string, livePrice: (t: string) => number | null): Promise<Candidate[]> {
  const e = r.entry, timing = e.timing ?? 'close';
  const plain = timing === 'close' && !e.delay && e.window == null && e.maxAge == null && e.maxFilingDays == null && !e.pullbackPct && e.maxChasePct == null && e.maxVolPct == null && (e.confirm ?? 'none') === 'none' && !e.topN && !e.uptrend && !e.sma3Above;
  if (plain) return candidates;
  const decision = timing === 'close' ? today : sessions.filter((d) => d < today).at(-1);
  if (!decision) return [];
  const cal = sessions.includes(today) ? sessions : [...sessions, today], idx = new Map(cal.map((d, i) => [d, i]));
  const n = idx.get(decision)!;
  const start = new Map<string, number>(), anchor = new Map<string, number>(), quotes = new Map<string, Quote | null>();
  for (const c of candidates) {
    const w = watch[c.ticker];
    if (!w) continue;
    start.set(c.ticker, idx.get(w.day0) ?? cal.findIndex((d) => d >= w.day0));
    const bars = (await dailyHistory(c.ticker, new Date(Date.now() - 320 * 86_400_000).toISOString().slice(0, 10)).catch(() => [])).filter((b) => b.date < today);
    const live = livePrice(c.ticker);
    const upTo: Bar[] = timing === 'close' ? (live ? [...bars, { date: today, close: live, high: live, low: live }] : bars) : bars.filter((b) => b.date <= decision);
    const a = upTo.find((b) => b.date === w.day0)?.close ?? w.firstPrice;
    if (a) anchor.set(c.ticker, a);
    const last = upTo.at(-1);
    if (!last || last.date !== decision) { quotes.set(c.ticker, null); continue; }
    const ind = computeIndicators(upTo).at(-1)!;
    quotes.set(c.ticker, { close: last.close, ma20: ind.sma20, ma50: ind.sma50, ind });
  }
  return entryFilter({ date: decision, candidates: candidates.filter((c) => buyNow.has(c.ticker)), buy: [...buyNow] }, n, start, anchor, e, (t) => quotes.get(t) ?? null, cal, n);
}

/** The buy-rule gates in order: entry rule (score, wait, volatility, ...), next-close timing, SMA4H. Rank order is kept. */
export async function passingEntries(candidates: Candidate[], buys: Highlight[], watch: Watch, r: Rules, sessions: string[], today: string, quote: (t: string) => Quote | null, clockMinutes = Infinity): Promise<Candidate[]> {
  candidates = await allowedEntries(candidates, new Set(buys.map((h) => h.ticker)), watch, r, sessions, today, (t) => quote(t)?.close ?? null);
  if ((r.entry.timing ?? 'close') === 'nextClose' && clockMinutes < 15 * 60 + 30) return []; // 'next close': buy late in the session
  if (r.entry.sma4h) {
    const kept: Candidate[] = [];
    for (const c of candidates.slice(0, r.maxPositions * 3)) {
      const done = (await dailyHistory(c.ticker, new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10)).catch(() => [])).filter((b) => b.date < today);
      const tb = await todayBar(c.ticker, today).catch(() => null);
      if (tb && sma4hLiveOk(done, tb, r.entry.sma4h)) kept.push(c);
    }
    candidates = kept;
  }
  return candidates;
}

/** Drop buy-list stocks backed only by Form 4 buys from new insiders (see isNewInsider). House / Senate buys keep a stock in. */
export async function dropNewInsiderOnly(ctx: Ctx, buys: Highlight[]): Promise<Highlight[]> {
  const out: Highlight[] = [];
  for (const h of buys) {
    let keep = false;
    for (const b of h.buys) {
      if (b.source !== 'form4') { keep = true; break; }
      const row = ctx.db.raw.prepare('SELECT data, filed_date FROM signals WHERE id = ?').get(b.id) as { data: string; filed_date: string | null } | undefined;
      const owners: Array<string | number> = row ? (JSON.parse(row.data ?? '{}').ownerCiks ?? []) : [];
      const filed = (b.filed ?? row?.filed_date ?? b.date).slice(0, 10);
      if (!owners.length) { keep = true; break; }
      for (const o of owners) if (!isNewInsider(await ctx.sec.form4History(o), filed)) { keep = true; break; }
      if (keep) break;
    }
    if (keep) out.push(h); else ctx.log(`picks: skip ${h.ticker}: only new insiders bought (first Form 4 under 3 years ago)`);
  }
  return out;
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
  const spy = await currentPrice('SPY'), idle = markIdle(kv.cash, kv.idleSpy, spy, r.idleIn === 'SPY');
  const st: PortState = { cash: idle.cash, start: kv.start, closed: [], lastExit: kv.lastExit,
    positions: rows.map((p) => ({ ticker: p.ticker, entryDate: p.entry_date, entryPrice: p.entry_price, shares: p.shares, cost: p.cost, peak: p.peak, score: p.score, setup: p.setup, why: p.why ?? undefined, added: !!p.added_at })) };
  let buys = highlights.filter((h) => h.assessment === 'buy');
  if (r.entry.skipNewInsiders) buys = await dropNewInsiderOnly(ctx, buys);
  let candidates: Candidate[] = buys.slice(0, 40).map((h) => ({ ticker: h.ticker, score: h.score, setup: h.setup, why: h.why, filed: h.buys.map((b) => b.filed ?? b.date).sort().at(-1) }));
  // Day 0 bookkeeping: the session each stock first ranked as a buy (before the open it still belongs to the previous session).
  const sessions = (await dailyHistory('SPY', new Date(Date.now() - 60 * 86_400_000).toISOString().slice(0, 10))).map((b) => b.date).filter((d) => d < today);
  if (clock.tradingDay && clock.minutes >= 9 * 60 + 30) sessions.push(today);
  const session = sessions.at(-1) ?? today;
  const watch = db.kvGet<Watch>('picks:watch') ?? {};
  const checked = [...new Set([...(db.kvGet<string[]>('picks:checked') ?? []), session])].sort().slice(-30);
  db.kvSet('picks:checked', checked);
  if (buys.length) { // an empty list is almost always a failed refresh: leave the watch list alone
    const seen = new Set(buys.map((h) => h.ticker));
    for (const t of Object.keys(watch)) if (!seen.has(t) && checked.some((d) => d > watch[t].lastSeen && d < session)) delete watch[t];
    for (const h of buys) watch[h.ticker] = watch[h.ticker] ? { ...watch[h.ticker], lastSeen: session } : { day0: session, lastSeen: session, firstPrice: h.shape?.last ?? null };
    db.kvSet('picks:watch', watch);
  }
  const quotes = new Map<string, Quote | null>();
  for (const p of st.positions) quotes.set(p.ticker, await liveQuote(p.ticker, today, true));
  if (clock.open) for (const c of candidates.slice(0, r.maxPositions * 3)) if (!quotes.has(c.ticker)) quotes.set(c.ticker, await liveQuote(c.ticker, today, false));
  const quote = (t: string) => quotes.get(t) ?? null;
  if (clock.open) {
    candidates = await passingEntries(candidates, buys, watch, r, sessions, today, quote, clock.minutes);
    // What the copy-tickers button offers: stocks that pass the whole buy rule at this check, in rank order.
    db.kvSet('picks:passing', { at: now, session: today, tickers: candidates.map((c) => c.ticker) });
    for (const c of candidates.slice(0, r.maxPositions)) if (!quotes.has(c.ticker)) quotes.set(c.ticker, await liveQuote(c.ticker, today, false));
  }

  const heldBefore = new Set(st.positions.map((p) => p.ticker));
  let opened: Position[] = [], added: Position[] = [], closed: ReturnType<typeof stepDay>['closed'] = [];
  if (clock.open) {
    const earliest = [today, ...st.positions.map((p) => p.entryDate), ...Object.values(st.lastExit)].sort()[0];
    const tradingDays = await calendar(new Date(Date.parse(earliest + 'T00:00:00Z') - 10 * 86_400_000).toISOString().slice(0, 10), today);
    ({ opened, closed, added } = stepDay(st, today, quote, candidates, new Set(buys.map((h) => h.ticker)), r, tradingDays));
  }
  // Persist: sells, buys, then marks on what is still open.
  for (const c of closed)
    db.raw.prepare("UPDATE picks SET status = 'closed', exit_at = ?, exit_date = ?, exit_price = ?, exit_reason = ?, ret = ?, days = ?, last_price = ?, last_at = ?, peak = ? WHERE status = 'open' AND ticker = ?")
      .run(now, c.exitDate, c.exitPrice, c.reason, c.ret, c.days, c.exitPrice, now, c.peak, c.ticker);
  for (const p of opened)
    db.raw.prepare('INSERT INTO picks (ticker, found_at, entry_date, entry_price, shares, cost, peak, score, setup, why, last_price, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(p.ticker, now, p.entryDate, p.entryPrice, p.shares, p.cost, p.peak, p.score, p.setup, p.why ?? null, p.entryPrice, now);
  for (const p of added)
    db.raw.prepare("UPDATE picks SET entry_price = ?, shares = ?, cost = ?, added_at = ? WHERE status = 'open' AND ticker = ?").run(p.entryPrice, p.shares, p.cost, now, p.ticker);
  for (const p of st.positions) {
    const q = quote(p.ticker);
    if (q) db.raw.prepare("UPDATE picks SET last_price = ?, last_at = ?, peak = ? WHERE status = 'open' AND ticker = ?").run(q.close, now, p.peak, p.ticker);
  }
  const value = st.cash + st.positions.reduce((a, p) => a + p.shares * (quote(p.ticker)?.close ?? p.entryPrice), 0);
  if (clock.tradingDay) db.raw.prepare('INSERT INTO pick_nav (day, value, cash, spy, positions, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET value = excluded.value, cash = excluded.cash, spy = excluded.spy, positions = excluded.positions, at = excluded.at')
    .run(today, value, st.cash, spy, st.positions.length, now); // one point per session (weekend marks would add flat days)
  db.kvSet('picks:state', { ...kv, cash: st.cash, lastExit: st.lastExit, idleSpy: idle.idleSpy });

  // The buy alert: one message for every stock that meets the entry rule at this check (each announced once per run on the list).
  const lastSignal = db.raw.prepare('SELECT day0, session FROM buy_signals WHERE ticker = ? ORDER BY at DESC LIMIT 1');
  const since = (d: string) => sessions.filter((x) => x > d).length + (sessions.length && d < sessions[0] ? 99 : 0);
  const fresh = clock.open ? candidates.filter((c) => {
    if (heldBefore.has(c.ticker)) return false;
    const last = lastSignal.get(c.ticker) as { day0: string; session: string } | undefined;
    return !last || (last.day0 !== watch[c.ticker]?.day0 && since(last.session) >= r.cooldownDays);
  }) : [];
  const boughtSet = new Set(opened.map((p) => p.ticker));
  for (const c of fresh)
    db.raw.prepare('INSERT INTO buy_signals (ticker, day0, session, at, price, score, setup, why, bought) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(c.ticker, watch[c.ticker]?.day0 ?? session, session, now, quote(c.ticker)?.close ?? null, c.score, c.setup, c.why ?? null, boughtSet.has(c.ticker) ? 1 : 0);
  // Telegram: only what the paper portfolio does (its buys and sells); signals it skips (slots full, cooldown) stay on the dashboard.
  if (opened.length || closed.length || added.length) {
    const spyRet = kv.startSpy && spy ? ` (SPY ${pct(spy / kv.startSpy - 1)})` : '';
    const byT = new Map(buys.map((h) => [h.ticker, h])), boughtNow = new Map(opened.map((p) => [p.ticker, p]));
    const usdTxt = (b: Highlight['buys'][number]) => (b.usdMin ? ` $${b.usdMin >= 1e6 ? `${(b.usdMin / 1e6).toFixed(1)}M` : `${Math.round(b.usdMin / 1e3)}K`}${b.usdMax && b.usdMax !== b.usdMin ? `–${b.usdMax >= 1e6 ? `${(b.usdMax / 1e6).toFixed(1)}M` : `${Math.round(b.usdMax / 1e3)}K`}` : ''}` : '');
    const byC = new Map(candidates.map((c) => [c.ticker, c]));
    const shown = opened.map((p) => byC.get(p.ticker) ?? { ticker: p.ticker, score: p.score, setup: p.setup, why: p.why }), lines: string[] = [];
    if (opened.length) {
      lines.push(`🟢 BUY · ${opened.length} stock${opened.length > 1 ? 's' : ''} bought by the paper portfolio (${describeEntry(r.entry)})`);
      for (const c of shown) {
        const h = byT.get(c.ticker), p = boughtNow.get(c.ticker), px = p?.entryPrice ?? quote(c.ticker)?.close ?? h?.shape.last;
        lines.push('', `$${c.ticker}${h ? ` ${h.company}` : ''} · ${px ? `$${px.toFixed(2)}` : ''} · rank ${c.score} ${c.setup}${watch[c.ticker] ? ` · a buy candidate since ${watch[c.ticker].day0}` : ''}`);
        if (h) {
          const who = (x: Highlight['buys'][number]) => { const names = x.actor.split(' & '), role = (x.role ?? '').split(' / ')[0];
            return `${names[0].slice(0, 40)}${names.length > 1 ? ` +${names.length - 1} co-filer${names.length > 2 ? 's' : ''}` : ''}${role ? ` (${role})` : ''}`; };
          const b = h.buys.slice(0, 2).map((x) => `${who(x)} bought${usdTxt(x)} ${x.date}${x.filed ? `, filed ${x.filed}` : ''}`);
          lines.push(`  Why: ${b.join(' · ')}${h.buys.length > 2 ? ` · +${h.buys.length - 2} more` : ''}`);
        }
        if (p) lines.push(`  Paper portfolio: BOUGHT at $${p.entryPrice.toFixed(2)} (${Math.round((p.cost / value) * 100)}% of the portfolio)`);
      }
    }
    if (added.length) lines.push(...(lines.length ? [''] : []), ...added.map((p) => { const px = quote(p.ticker)?.close ?? p.entryPrice;
      return `🟢 BUY MORE $${p.ticker} at $${px.toFixed(2)} · it closed up ${r.entry.addAtPct}%+ · now ${Math.round((p.shares * px / value) * 100)}% of the portfolio, average price $${p.entryPrice.toFixed(2)}`; }));
    if (closed.length) lines.push(...(lines.length ? [''] : []), ...closed.map((c) => `🔴 SELL $${c.ticker} at $${c.exitPrice.toFixed(2)} · ${pct(c.ret)} in ${c.days} trading days · ${c.reason}`));
    lines.push('', `📈 Paper portfolio ${pct(value / kv.start - 1)} since ${kv.startDay}${spyRet} · open (${st.positions.length}/${r.maxPositions}): ${st.positions.map((p) => p.ticker).join(',') || '—'}`);
    await sendTelegramQueued(ctx, `picks:${now}`, lines.join('\n'));
    db.emit('picks', { opened: opened.map((p) => p.ticker), added: added.map((p) => p.ticker), closed: closed.map((c) => c.ticker), signals: fresh.map((c) => c.ticker) });
  }
  log(`picks: ${st.positions.length}/${r.maxPositions} open, ${opened.length} bought, ${added.length} added to, ${closed.length} sold, value ${pct(value / kv.start - 1)}${clock.open ? '' : ' (market closed: marks only)'}`);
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
  await sendTelegramQueued(ctx, `picks:sale:${ticker}:${note.date}`, `⚠️ INSIDER SALE in open pick $${ticker}: ${note.who} sold ${usd} on ${note.date}\nPick ${pct((row.last_price ?? row.entry_price) / row.entry_price - 1)} since entry. Not an automatic sell.\nFiling: ${note.link}`);
}

export const openPickTickers = (ctx: Ctx): Set<string> =>
  new Set((ctx.db.raw.prepare("SELECT ticker FROM picks WHERE status = 'open'").all() as Array<{ ticker: string }>).map((r) => r.ticker));

/** The newest insider or Congress buy that was public when a pick was bought. Filings that came later are not what it was bought on. */
export function filingBehind(db: Ctx['db'], ticker: string, foundAt: string) {
  return (db.raw.prepare(`SELECT id, substr(filed_date, 1, 10) filed, actor, source, link FROM signals
    WHERE ticker = ? AND side = 'buy' AND source IN ('house', 'senate', 'form4') AND (substr(filed_date, 1, 10) < ? OR (substr(filed_date, 1, 10) = ? AND detected_at <= ?))
    ORDER BY filed_date DESC, usd_max DESC LIMIT 1`).get(ticker, foundAt.slice(0, 10), foundAt.slice(0, 10), foundAt) ?? null) as { id: string; filed: string; actor: string; source: string; link: string | null } | null;
}
/** Everything the dashboard and the morning digest show. */
export function picksView(ctx: Ctx) {
  const { db } = ctx, r = picksRules(ctx), kv = db.kvGet<StateKv>('picks:state');
  const all = db.raw.prepare('SELECT * FROM picks ORDER BY found_at DESC').all() as unknown as Row[];
  const nav = db.raw.prepare('SELECT day, value, cash, spy, positions FROM pick_nav ORDER BY day').all() as Array<{ day: string; value: number; cash: number; spy: number | null; positions: number }>;
  const open = all.filter((p) => p.status === 'open').map((p) => ({ ...p, filing: filingBehind(db, p.ticker, p.found_at), notes: JSON.parse(p.notes), gain: (p.last_price ?? p.entry_price) / p.entry_price - 1, value: p.shares * (p.last_price ?? p.entry_price) }));
  const closed = all.filter((p) => p.status === 'closed').map((p) => ({ ...p, notes: JSON.parse(p.notes) }));
  const last = nav.at(-1), value = last?.value ?? 100;
  const wins = closed.filter((p) => (p.ret ?? 0) > 0).length;
  const bt = db.kvGet<Record<string, any>>('strategy:backtest');
  const lab = db.kvGet<Record<string, any>>('strategy:lab');
  let rolling: Record<string, unknown> | null = null;
  try { rolling = JSON.parse(readFileSync(join(ctx.cfg.dataDir, 'picks-rolling-test.json'), 'utf8')); } catch { /* not run yet */ }
  return {
    started: kv ? { at: kv.startedAt, day: kv.startDay } : null, rules: r, describe: describeExit(r.exit), describeEntry: describeEntry(r.entry),
    summary: {
      valuePct: value / (kv?.start ?? 100) - 1, spyPct: kv?.startSpy && last?.spy ? last.spy / kv.startSpy - 1 : null, cash: kv ? (last?.cash ?? kv.cash) / value : 1,
      open: open.length, maxPositions: r.maxPositions, closed: closed.length, winRate: closed.length ? wins / closed.length : null,
      avgClosed: closed.length ? avg(closed.map((p) => p.ret ?? 0)) : null, avgOpen: open.length ? avg(open.map((p) => p.gain)) : null,
    },
    passing: db.kvGet<{ at: string; session: string; tickers: string[] }>('picks:passing') ?? null,
    signals: db.raw.prepare('SELECT ticker, day0, session, at, price, score, setup, bought FROM buy_signals ORDER BY at DESC LIMIT 100').all(),
    open, closed, nav: nav.map((n) => ({ d: n.day, v: n.value, spy: kv?.startSpy && n.spy ? (n.spy / kv.startSpy) * 100 : null })),
    backtest: bt ? { at: bt.generatedAt, start: bt.start, end: bt.end, chosen: bt.chosen, baselines: bt.baselines, curve: bt.curve, families: bt.families, cleanByHold: bt.cleanByHold, walkForward: bt.walkForward, top: (bt.top ?? []).slice(0, 5), combos: bt.combos, qualifying: bt.qualifying, exitReasons: bt.exitReasons } : null,
    rolling,
    lab: lab ? { at: lab.generatedAt, start: lab.start, end: lab.end, spy: lab.spy, never: lab.never, configured: lab.configured, alone: lab.alone,
      greedy: { rule: lab.greedy?.rule, total: lab.greedy?.total, thirds: lab.greedy?.thirds }, holdout: lab.holdout ? { from: lab.holdout.from, to: lab.holdout.to, chosenOnTrain: lab.holdout.chosenOnTrain, chosen: lab.holdout.chosen, configured: lab.holdout.configured, never: lab.holdout.never, spy: lab.holdout.spy } : null } : null,
  };
}

/**
 * GET /api/open-picks: the paper portfolio's open positions, for a trading platform to mirror (via stocksignal.cc's
 * get-open-positions API). `weight` is the position's share of the portfolio's latest value, so a follower can size
 * the same way; `tickers` is the plain list.
 */
export function openPicksApi(ctx: Ctx) {
  const rows = ctx.db.raw.prepare("SELECT ticker, found_at, entry_date, entry_price, shares, last_price, last_at, setup FROM picks WHERE status = 'open' ORDER BY ticker").all() as unknown as Row[];
  const nav = ctx.db.raw.prepare('SELECT value, cash, at FROM pick_nav ORDER BY day DESC LIMIT 1').get() as { value: number; cash: number; at: string } | undefined;
  const values = rows.map((p) => p.shares * (p.last_price ?? p.entry_price));
  const total = values.reduce((a, b) => a + b, 0) + (nav?.cash ?? 0);
  const round = (x: number, d: number) => Number(x.toFixed(d));
  const lastAt = rows.map((p) => p.last_at ?? '').sort().at(-1) || nav?.at || null;
  return {
    as_of: lastAt,
    count: rows.length,
    tickers: rows.map((p) => p.ticker),
    positions: rows.map((p, i) => ({
      ticker: p.ticker, bought_at: p.found_at, entry_date: p.entry_date, entry_price: p.entry_price,
      last_price: p.last_price, last_at: p.last_at, gain_pct: round(((p.last_price ?? p.entry_price) / p.entry_price - 1) * 100, 2),
      weight: total > 0 ? round(values[i] / total, 4) : null, setup: p.setup,
    })),
  };
}
