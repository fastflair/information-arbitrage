/**
 * STOCKS TO ANALYZE — every stock an insider or member of Congress bought recently (the catalyst), sorted by what
 * its price is doing over the last ~90 days. Dashboard and CLI only: never alerted or scored.
 *
 *   flat        the 90-day high-to-low range is under minRangePct: little has happened, little to trade
 *   watch       trading in the top of its 90-day range (or stretched above its 20-day average): wait for a pullback
 *   falling     no turn yet: still under its 20-day average or barely off its recent low
 *   turning     bounced off a low and back above its 20-day, but still well under its 50-day: early, wait for the 50-day
 *   highlight   bounced off a low, above its 20-day and at or above its 50-day, with room left to the 90-day high
 *   momentum    already above a recent buyer's entry (by minAboveEntryPct+), above a rising 20-day and its 50-day, not stretched:
 *               the buyer was right and the trend agrees ("going higher than the entry price, with a catalyst")
 *   reversal    a recent buyer bought near the 90-day low (entry within maxEntryAboveLowPct of it), and the price is now
 *               minAboveEntryPct+ above that entry and back above its 20-day: the buy marked the bottom (the 50-day may still be falling)
 *
 * Inside each group, stocks rank by catalyst: distinct buyers, their original scores, whether the price is back above
 * a buyer's entry, and watched-wallet buying on Polymarket markets that name the company.
 * These are price-pattern rules, not a backtested strategy: they say which charts to look at first.
 */
import type { Ctx } from '../context.ts';
import { isoDaysAgo } from '../context.ts';
import { dailyHistory, type Bar } from '../data/prices.ts';
import { companyName, namesCompany } from '../data/relatedMarkets.ts';

export type Setup = 'momentum' | 'reversal' | 'highlight' | 'turning' | 'watch' | 'falling' | 'flat';
export type Assessment = 'buy' | 'watch' | 'pass';
export interface HighlightOpts { windowDays: number; minRangePct: number; nearTopPos: number; maxAboveMa20Pct: number; minBouncePct: number; ma50TolPct: number; momentumDays: number; minAboveEntryPct: number; maxMomentumAboveMa20Pct: number; minBuyCatalyst: number; maxEntryAboveLowPct: number }
export const DEFAULT_HIGHLIGHTS: HighlightOpts = { windowDays: 90, minRangePct: 15, nearTopPos: 0.8, maxAboveMa20Pct: 8, minBouncePct: 3, ma50TolPct: 3, momentumDays: 45, minAboveEntryPct: 5, maxMomentumAboveMa20Pct: 15, minBuyCatalyst: 30, maxEntryAboveLowPct: 30 };

export interface PriceShape {
  last: number; date: string; high: number; low: number; lowDate: string; rangePct: number; pos: number;
  ma20: number; ma50: number | null; ma20SlopePct: number; vsMa20Pct: number; vsMa50Pct: number | null; bouncePct: number; toHighPct: number;
  closes: Array<{ d: string; c: number }>;
}

const r1 = (x: number) => Math.round(x * 10) / 10;
const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Pure: the price shape over the last `windowDays` (bars must start ≥ 50 sessions earlier for the 50-day average). */
export function priceShape(bars: Bar[], windowDays: number, today = new Date().toISOString().slice(0, 10)): PriceShape | null {
  if (bars.length < 25) return null;
  const from = new Date(Date.parse(today + 'T00:00:00Z') - windowDays * 86_400_000).toISOString().slice(0, 10);
  const win = bars.filter((b) => b.date >= from);
  if (win.length < 20) return null;
  const cl = bars.map((b) => b.close), last = cl.at(-1)!;
  const high = Math.max(...win.map((b) => b.high ?? b.close)), lowBar = win.reduce((m, b) => ((b.low ?? b.close) < (m.low ?? m.close) ? b : m));
  const low = lowBar.low ?? lowBar.close;
  const ma = (n: number, end = cl.length) => (end >= n ? avg(cl.slice(end - n, end)) : null);
  const ma20 = ma(20)!, ma20Prev = ma(20, cl.length - 10) ?? ma20, ma50 = ma(50);
  const low20 = Math.min(...cl.slice(-20));
  return {
    last, date: bars.at(-1)!.date, high, low, lowDate: lowBar.date, rangePct: r1((high / low - 1) * 100), pos: Math.round(((last - low) / (high - low || 1)) * 100) / 100,
    ma20: Math.round(ma20 * 100) / 100, ma50: ma50 === null ? null : Math.round(ma50 * 100) / 100, ma20SlopePct: r1((ma20 / ma20Prev - 1) * 100),
    vsMa20Pct: r1((last / ma20 - 1) * 100), vsMa50Pct: ma50 === null ? null : r1((last / ma50 - 1) * 100),
    bouncePct: r1((last / low20 - 1) * 100), toHighPct: r1((high / last - 1) * 100),
    closes: win.map((b) => ({ d: b.date, c: Math.round(b.close * 100) / 100 })),
  };
}

/** Pure: which group a price shape falls in, and the one-line reason. */
export function classify(p: PriceShape, o: HighlightOpts = DEFAULT_HIGHLIGHTS, recentBuy?: { entry: number; daysAgo: number } | null): { setup: Setup; why: string; entryHint: number | null } {
  const aboveEntry = recentBuy ? r1((p.last / recentBuy.entry - 1) * 100) : null;
  if (recentBuy && aboveEntry !== null && recentBuy.daysAgo <= o.momentumDays && aboveEntry >= o.minAboveEntryPct && p.vsMa20Pct > 0 && p.ma20SlopePct > 0
    && (p.vsMa50Pct === null || p.vsMa50Pct > 0) && p.vsMa20Pct <= o.maxMomentumAboveMa20Pct)
    return { setup: 'momentum', why: `${aboveEntry}% above the buyer's entry of $${recentBuy.entry.toFixed(2)}, above a rising 20-day${p.vsMa50Pct !== null ? ' and its 50-day' : ''}`, entryHint: p.ma20 };
  if (recentBuy && aboveEntry !== null && recentBuy.daysAgo <= o.momentumDays && aboveEntry >= o.minAboveEntryPct && p.vsMa20Pct > 0
    && recentBuy.entry <= p.low * (1 + o.maxEntryAboveLowPct / 100) && p.rangePct >= o.minRangePct)
    return { setup: 'reversal', why: `bought at $${recentBuy.entry.toFixed(2)}, ${r1((recentBuy.entry / p.low - 1) * 100)}% above the 90-day low of $${p.low.toFixed(2)}, and up ${aboveEntry}% since, back above its 20-day`, entryHint: p.ma20 };
  if (p.rangePct < o.minRangePct) return { setup: 'flat', why: `only ${p.rangePct}% from 90-day low to high`, entryHint: null };
  if (p.pos >= o.nearTopPos || p.vsMa20Pct > o.maxAboveMa20Pct)
    return { setup: 'watch', why: p.pos >= o.nearTopPos ? `in the top ${Math.round((1 - p.pos) * 100)}% of its 90-day range` : `${p.vsMa20Pct}% above its 20-day average, stretched`, entryHint: p.ma20 };
  if (p.vsMa20Pct < 0 || p.bouncePct < o.minBouncePct)
    return { setup: 'falling', why: p.vsMa20Pct < 0 ? `below its 20-day average (${p.vsMa20Pct}%), no turn yet` : `only ${p.bouncePct}% off its 20-day low`, entryHint: null };
  if (p.vsMa50Pct !== null && p.vsMa50Pct < -o.ma50TolPct)
    return { setup: 'turning', why: `up ${p.bouncePct}% off its low, but ${-p.vsMa50Pct}% under its 50-day average`, entryHint: p.ma50 };
  return { setup: 'highlight', why: `up ${p.bouncePct}% off its low, above its 20-day${p.vsMa50Pct !== null ? ` and ${p.vsMa50Pct >= 0 ? `${p.vsMa50Pct}% above` : 'at'} its 50-day` : ''}, ${p.toHighPct}% below the 90-day high`, entryHint: null };
}

export interface Buy { id: string; link: string | null; actor: string; role: string | null; source: string; date: string; filed: string | null; entry: number | null; score: number; vsEntryPct: number | null; usdMin: number | null; usdMax: number | null }
export interface Highlight { ticker: string; company: string; sector: string | null; setup: Setup; why: string; entryHint: number | null; catalyst: number; score: number; assessment: Assessment; dossier: Dossier; buys: Buy[]; sells: number; whale: { buyUsd: number; sellUsd: number; wallets: number; markets: string[] }; shape: PriceShape }

const ORDER: Setup[] = ['momentum', 'reversal', 'highlight', 'turning', 'watch', 'falling', 'flat'];
const SETUP_PTS: Record<Setup, number> = { momentum: 45, reversal: 45, highlight: 40, turning: 22, watch: 18, falling: 6, flat: 0 };

/** Pure: 0–100 = price setup (≤ 55: the group plus up to 10 for a rising 20-day) + catalyst (≤ 45). */
export function rankScore(setup: Setup, shape: PriceShape, catalyst: number): number {
  return Math.round(SETUP_PTS[setup] + Math.min(10, Math.max(0, shape.ma20SlopePct * 2)) + Math.min(45, Math.max(0, catalyst) * 0.5));
}
/** Pure: buy candidate = a buy-type setup with enough catalyst; watch = turning/near-top (or a buy setup with a thin catalyst); pass = falling/flat. */
export function assess(setup: Setup, catalyst: number, o: HighlightOpts = DEFAULT_HIGHLIGHTS): Assessment {
  if (setup === 'momentum' || setup === 'reversal' || setup === 'highlight') return catalyst >= o.minBuyCatalyst ? 'buy' : 'watch';
  return setup === 'turning' || setup === 'watch' ? 'watch' : 'pass';
}

export interface Dossier { whyHere: string; whyCall: string; change: string; links: Array<{ label: string; url: string }> }
const fmtDay = (d: string) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const usd = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;
const money = (n: number) => `$${n.toFixed(2)}`;

/** Pure: the three-part write-up (why it's here, why this call, what would change it) from the stored facts. */
export function dossier(h: Pick<Highlight, 'ticker' | 'company' | 'setup' | 'why' | 'entryHint' | 'buys' | 'sells' | 'whale' | 'shape'>, assessment: Assessment): Dossier {
  const sh = h.shape, b = h.buys[0];
  const ins = h.buys.filter((x) => x.source === 'form4'), cong = h.buys.filter((x) => x.source !== 'form4');
  const parts: string[] = [];
  if (ins.length) {
    const byActor = new Map<string, Buy[]>();
    for (const x of ins) byActor.set(x.actor, [...(byActor.get(x.actor) ?? []), x]);
    // Joint filers (e.g. two relatives reporting one entity's purchase) file the same dollars on the same days: say it once.
    const same = new Map<string, { actors: string[]; role: string; total: number; dates: string[] }>();
    for (const [actor, xs] of byActor) {
      const total = xs.reduce((a, x) => a + (x.usdMin ?? 0), 0), dates = [...new Set(xs.map((x) => x.date))].sort();
      const k = `${Math.round(total)}|${dates.join(',')}`, g = same.get(k);
      if (g) g.actors.push(actor); else same.set(k, { actors: [actor], role: (xs[0].role || 'an insider').toLowerCase(), total, dates });
    }
    for (const g of same.values())
      parts.push(`Form 4 records ${usd(g.total)} in ${h.ticker} purchases ${g.actors.length > 1 ? `reported jointly by ${g.actors.join(' and ')}` : `by ${g.role} ${g.actors[0]}`} on ${g.dates.map(fmtDay).join(' and ')}.`);
  }
  for (const x of cong.slice(0, 3)) parts.push(`${x.actor} disclosed a ${x.usdMin != null && x.usdMax != null ? `${usd(x.usdMin)}–${usd(x.usdMax)}` : ''} buy on ${fmtDay(x.date)}${x.filed ? ` (reported ${fmtDay(x.filed)})` : ''}.`);
  if (cong.length > 3) parts.push(`${cong.length - 3} more congressional buys.`);
  if (h.sells) parts.push(`${h.sells} sale${h.sells > 1 ? 's' : ''} by the same group of filers in the period.`);
  if (h.whale.wallets) parts.push(`${h.whale.wallets} watched Polymarket wallet${h.whale.wallets > 1 ? 's' : ''} traded markets naming the company in the last 30 days (${usd(h.whale.buyUsd)} bought, ${usd(h.whale.sellUsd)} sold).`);

  // Average entry for the most recent buyer (Form 4: dollar-weighted over their filings).
  const same = h.buys.filter((x) => x.actor === b.actor && x.entry);
  const w = same.reduce((a, x) => a + (x.usdMin ?? 1), 0);
  const avgEntry = same.length ? same.reduce((a, x) => a + x.entry! * (x.usdMin ?? 1), 0) / w : null;
  const vs = avgEntry ? r1((sh.last / avgEntry - 1) * 100) : null;
  const call = [`The ${fmtDay(sh.date)} close of ${money(sh.last)} is ${vs === null ? 'not comparable to an entry' : `about ${Math.abs(vs)}% ${vs >= 0 ? 'above' : 'below'} the buyer's ${same.length > 1 ? 'average' : 'entry'} of ${money(avgEntry!)}`}.`,
    `It is ${sh.vsMa20Pct >= 0 ? `${sh.vsMa20Pct}% above` : `${-sh.vsMa20Pct}% below`} its 20-day average (${money(sh.ma20)}, ${sh.ma20SlopePct >= 0 ? 'rising' : 'falling'})${sh.ma50 !== null && sh.vsMa50Pct !== null ? ` and ${sh.vsMa50Pct >= 0 ? `${sh.vsMa50Pct}% above` : `${-sh.vsMa50Pct}% below`} its 50-day (${money(sh.ma50)})` : ''}.`,
    `Over 90 days it ranged ${money(sh.low)}–${money(sh.high)} (${sh.rangePct}%) and sits ${Math.round(sh.pos * 100)}% of the way up: ${h.why}.`];

  const change = assessment === 'buy'
    ? `A close below the 20-day (${money(sh.ma20)}) would end the ${h.setup === 'reversal' ? 'reversal' : 'uptrend'}${avgEntry ? `; below ${money(avgEntry)} the buyer is under water again` : ''}. ${sh.vsMa20Pct > 8 ? `At ${sh.vsMa20Pct}% above the 20-day it is stretched: a pullback toward ${money(sh.ma20)} that holds is the lower-risk entry. ` : ''}${h.setup === 'reversal' && sh.ma50 !== null && sh.last < sh.ma50 ? `A close above the 50-day (${money(sh.ma50)}) would confirm the trend has turned. ` : ''}${sh.toHighPct > 2 ? `Clearing the 90-day high of ${money(sh.high)} would confirm it.` : 'It is at its 90-day high: a pullback that holds the 20-day is a better entry than chasing.'}`
    : h.setup === 'turning' ? `A close above the 50-day average (${money(h.entryHint ?? sh.ma50 ?? sh.ma20)}) would turn this into a buy setup; a new low under ${money(sh.low)} would end it.`
    : h.setup === 'watch' ? `A pullback toward the 20-day (${money(sh.ma20)}) that holds would be a better entry than the current ${money(sh.last)}.`
    : h.setup === 'falling' ? `A bounce of 3%+ off the low and a close back above the 20-day (${money(sh.ma20)}) would put it back in play.`
    : h.setup === 'flat' ? `A move out of its ${money(sh.low)}–${money(sh.high)} range.`
    : `More buyers, or a stronger catalyst score (now below the buy threshold), would make it a buy candidate.`;

  const links = [
    ...(b.link ? [{ label: b.source === 'form4' ? 'Insider filing' : 'Disclosure report', url: b.link }] : []),
    { label: 'Price chart', url: `https://finance.yahoo.com/quote/${encodeURIComponent(h.ticker.replace('.', '-'))}/chart` },
    { label: 'SEC filings', url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&company=&CIK=${encodeURIComponent(h.ticker)}&type=&owner=include&count=40` },
  ];
  return { whyHere: parts.join(' '), whyCall: call.join(' '), change, links };
}


export interface SignalRow { id: string; ticker: string; actor: string; role: string | null; source: string; side: string; event_date: string; filed_date: string | null; price: number | null; score: number | null; subject: string | null; sector: string | null; usd_min: number | null; usd_max: number | null; link: string | null }
export type WhaleFlow = { buyUsd: number; sellUsd: number; wallets: Set<string>; markets: Set<string> };
const NO_WHALES = (): WhaleFlow => ({ buyUsd: 0, sellUsd: 0, wallets: new Set(), markets: new Set() });

/**
 * Pure: one ticker's ranking as of `asOf` (YYYY-MM-DD) from its stored filings and daily bars. The live list and the
 * strategy backtest both call this, so a backtested pick is exactly what the dashboard would have shown that day.
 * Callers pass only bars up to `asOf` and only filings public by then.
 */
export function evaluateTicker(ticker: string, list: SignalRow[], bars: Bar[], o: HighlightOpts, asOf: string, w: WhaleFlow = NO_WHALES()): Highlight | null {
  const buys = list.filter((r) => r.side === 'buy');
  if (!buys.length) return null;
  const shape = priceShape(bars, o.windowDays, asOf);
  if (!shape || shape.rangePct > 400) return null; // no history, or a split / bad print (a 4x range in 90 days is almost always a data error)
  const buyList: Buy[] = buys.map((b) => {
    const entry = b.source === 'form4' && b.price ? b.price : (bars.find((x) => x.date >= String(b.event_date).slice(0, 10))?.close ?? null);
    return { id: b.id, link: b.link ?? null, actor: b.actor, role: b.role, source: b.source, date: String(b.event_date).slice(0, 10), filed: b.filed_date ? String(b.filed_date).slice(0, 10) : null, entry: entry === null ? null : Math.round(entry * 100) / 100,
      score: Math.round(b.score ?? 0), vsEntryPct: entry ? r1((shape.last / entry - 1) * 100) : null, usdMin: b.usd_min, usdMax: b.usd_max };
  }).sort((a, b) => b.date.localeCompare(a.date));
  const company = companyName(buys[0].subject ?? ticker) || ticker;
  // Distinct buyers; joint Form 4 filers reporting the same dollars on the same day count once.
  const buyers = new Set(buys.map((b) => (b.source === 'form4' ? `f4:${Math.round(b.usd_min ?? 0)}:${b.event_date}` : b.actor))).size;
  const aboveEntry = buyList.some((b) => b.vsEntryPct !== null && b.vsEntryPct >= 0);
  const catalyst = Math.round(buyers * 20 + Math.max(...buyList.map((b) => b.score)) / 2 + (aboveEntry ? 10 : 0) + Math.min(20, w.wallets.size * 10) - (list.length - buys.length) * 5);
  // Momentum is judged against the most recent buy that has an entry price.
  const rb = buyList.find((x) => x.entry);
  const cls = classify(shape, o, rb ? { entry: rb.entry!, daysAgo: Math.round((Date.parse(asOf + 'T00:00:00Z') - Date.parse(rb.date + 'T00:00:00Z')) / 86_400_000) } : null);
  const base = { ticker, company, sector: buys[0].sector ?? null, ...cls, catalyst, buys: buyList, sells: list.length - buys.length,
    whale: { buyUsd: Math.round(w.buyUsd), sellUsd: Math.round(w.sellUsd), wallets: w.wallets.size, markets: [...w.markets].slice(0, 3) }, shape };
  const assessment = assess(cls.setup, catalyst, o);
  return { ...base, score: rankScore(cls.setup, shape, catalyst), assessment, dossier: dossier(base, assessment) };
}

/** The copy-ready watchlist: unique 'buy' tickers in rank order, class shares with a dash (BRK.B -> BRK-B). Same rule as the dashboard button. */
export function topBuyTickers(list: Array<{ ticker: string; assessment: string }>, n = 10): string[] {
  const out: string[] = [];
  for (const h of list) {
    if (h.assessment !== 'buy' || !h.ticker) continue;
    const t = h.ticker.trim().toUpperCase().replace(/\.(?=[A-Z]$)/, '-');
    if (!out.includes(t)) out.push(t);
    if (out.length >= n) break;
  }
  return out;
}

export const highlightOpts = (ctx: Ctx): HighlightOpts => ({ ...DEFAULT_HIGHLIGHTS, ...(ctx.cfg.dips.highlights ?? {}) });
export const byRank = (a: Highlight, b: Highlight) => b.score - a.score || b.catalyst - a.catalyst;

export interface WhaleRow { wallet: string; title: string; side: string; size: number; price: number }

/**
 * Pure: look up whale flow per company. Trades are summed per market title once (some 500K trades share 50K titles),
 * and a cheap substring test runs before the word-bounded match. Matching every trade against every stock froze the
 * whole process for minutes per refresh, dropping the trade stream.
 */
export function whaleFlowIndex(rows: WhaleRow[]): (company: string, ticker: string) => WhaleFlow {
  const byTitle = new Map<string, { lower: string; buyUsd: number; sellUsd: number; wallets: Set<string> }>();
  for (const t of rows) {
    let g = byTitle.get(t.title);
    if (!g) byTitle.set(t.title, g = { lower: String(t.title).toLowerCase(), buyUsd: 0, sellUsd: 0, wallets: new Set() });
    if (t.side === 'BUY') g.buyUsd += t.size * t.price; else g.sellUsd += t.size * t.price;
    g.wallets.add(t.wallet);
  }
  return (company, ticker) => {
    const w = NO_WHALES(), name = company.toLowerCase(), tag = `(${ticker.toLowerCase()})`;
    for (const [title, g] of byTitle) {
      if (!(g.lower.includes(name) || g.lower.includes(tag)) || !namesCompany(title, company, ticker)) continue;
      w.buyUsd += g.buyUsd; w.sellUsd += g.sellUsd; w.markets.add(title);
      for (const x of g.wallets) w.wallets.add(x);
    }
    return w;
  };
}

/** Rebuild the list (one price request per ticker, cached 6 h by the price layer). Stored in kv `highlights`. */
export async function refreshHighlights(ctx: Ctx): Promise<Highlight[]> {
  const { db, cfg } = ctx;
  const o = highlightOpts(ctx);
  const src = cfg.dips.sources;
  const rows = db.raw.prepare(`SELECT id, ticker, actor, role, source, side, event_date, filed_date, price, score, subject, sector, usd_min, usd_max, link FROM signals
    WHERE ticker IS NOT NULL AND event_date >= ? AND source IN (${src.map(() => '?').join(',')})`)
    .all(isoDaysAgo(cfg.dips.lookbackDays).slice(0, 10), ...src) as unknown as SignalRow[];
  const byTicker = new Map<string, SignalRow[]>();
  for (const r of rows) byTicker.set(r.ticker, [...(byTicker.get(r.ticker) ?? []), r]);

  const sinceTs = Math.floor(Date.now() / 1000) - 30 * 86_400;
  const whaleRows = db.raw.prepare('SELECT wallet, title, side, size, price FROM whale_trades WHERE ts >= ?').all(sinceTs) as unknown as WhaleRow[];
  const whaleFlow = whaleFlowIndex(whaleRows);

  const out: Highlight[] = [];
  const from = isoDaysAgo(Math.max(o.windowDays, cfg.dips.lookbackDays) + 80).slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  for (const [ticker, list] of byTicker) {
    if (!list.some((r) => r.side === 'buy')) continue;
    const bars = await dailyHistory(ticker, from).catch(() => [] as Bar[]);
    const company = companyName(list.find((r) => r.side === 'buy')!.subject ?? ticker) || ticker;
    const h = evaluateTicker(ticker, list, bars, o, today, whaleFlow(company, ticker));
    await new Promise((r) => setImmediate(r)); // cached prices never yield: let timers and sockets run between stocks
    if (h) out.push(h);
  }
  out.sort(byRank);
  db.kvSet('highlights', { at: new Date().toISOString(), opts: o, list: out });
  ctx.log(`highlights: ${out.length} bought stocks · ${ORDER.map((s) => `${s} ${out.filter((x) => x.setup === s).length}`).join(', ')}`);
  return out;
}
