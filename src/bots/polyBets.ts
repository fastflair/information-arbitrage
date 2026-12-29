/**
 * Polymarket bet tracker: every Best-trade recommendation is treated as a bet opened when its BUY alert goes out,
 * at that moment's price, and followed until a SELL alert or the market resolves. Paper tracking only: nothing is ordered.
 * Alerts go to the dashboard's alert log, and to Telegram when track.telegramBuys is on. A bet opened while it is off
 * stays dashboard-only for life (notify = 0): no SELL for a BUY you never got.
 *
 * Opens: a Best-trade item with edge left ≥ track.minEdgeLeft and no open bet on that outcome (and none closed in
 *        the last track.reopenHours), at most track.maxOpen open at once.
 * Sells (first one hit, checked every minute, game time included):
 *   - wallet exit: the skilled wallets now hold under (1 − track.walletExitPct) of the net shares they held at open
 *     (net = our outcome minus the other side, so a hedge counts as selling);
 *   - take profit: price reaches the target = entry + edge left at open (the edge is used up; what remains is a
 *     coin flip at a fair price). Off with track.takeProfit = false.
 * Resolves: the market closes; the bet is settled at 1 (won) or 0 (lost) with a RESULT message.
 * Return = exit / entry − 1 per $1 staked, before fees.
 */
import { breakEven, ourRecordFor, settleRecordMarkets, walletEdge, walletRecordFor, withOurRecord, type WalletRecord } from './walletRecord.ts';
import { usQuote, type UsQuote } from '../data/polyUs.ts';
import { howToBetLines, howToSellLine } from '../data/betGuide.ts';
import type { Ctx } from '../context.ts';
import { getJson } from '../lib/http.ts';
import { sendTelegramQueued, telegramOn } from '../lib/telegram.ts';
import { DATA_API } from './whales.ts';
import type { BestBet } from './bestBets.ts';
import { cachedStatus, outcomeWon, phaseOf, refreshMarketStatus } from '../data/marketStatus.ts';
import { usLink } from '../data/polyUs.ts';
import { researchItem, researchOpts, verdict, type Research } from './research.ts';

export const TRACK_DEFAULTS = { enabled: true, telegramBuys: false, minEdgeLeft: 0.05, maxOpen: 10, reopenHours: 12, walletExitPct: 0.5, takeProfit: true,
  /** Polymarket US taker fee per share = feeCoef · p · (1 − p) (0.11 for accounts under $10K a month), plus half a 1¢ tick. */
  feeCoef: 0.11, tickCost: 0.005,
  /** true: bets with no edge left after the fee are tracked on paper only (no Telegram). Off: skilled-wallet BUYs alert as before, with the after-fee figure shown. */
  feeGate: false,
  /** true: all-or-nothing bets held to the result: no SELL alerts, only the WON/LOST RESULT. */
  holdToResult: false,
  /** true: the wallet's track record is the edge; a BUY is not blocked because the price rose since the wallet bought. */
  ignoreEntryPrice: false,
  /** true: a BUY needs estimated win chance (price + the wallets' shrunk win records) above break-even at the polymarket.us ask. */
  winCheck: false,
  /** Prior sd of a wallet's true wins-above-the-odds (shrinks small records toward zero). */
  recordPrior: 0.03,
  /** ISO time: our own BUYs opened since then and held to the result also update the edge (empty: off). */
  recordSince: '' };

/** Pure: edge left after buying at `ask` on polymarket.us and paying its taker fee and tick cost. */
export function netEdge(edgeLeft: number, comPrice: number, ask: number, t: Pick<Track, 'feeCoef' | 'tickCost'>): number {
  return edgeLeft - (ask - comPrice) - t.feeCoef * ask * (1 - ask) - (ask === comPrice ? t.tickCost : 0);
}
type Track = typeof TRACK_DEFAULTS;

export interface BetWallet { wallet: string; name: string; z: number; shares: number }
export interface PolyBet {
  id: number; tokenId: string; conditionId: string; title: string; outcome: string; eventSlug: string; openedAt: string;
  entry: number; target: number | null; edgeLeft: number; wallets: BetWallet[]; status: 'open' | 'closed';
  closedAt: string | null; exit: number | null; exitReason: string | null; ret: number | null;
  lastPrice: number | null; lastAt: string | null; heldPct: number | null; peak: number | null; notify: boolean;
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const pct = (x: number) => `${x >= 0 ? '+' : '−'}${Math.abs(Math.round(x * 100))}%`;
const opts = (ctx: Ctx): Track => ({ ...TRACK_DEFAULTS, ...((ctx.cfg.whales as { best?: { track?: Partial<Track> } }).best?.track ?? {}) });

const row = (r: Record<string, any>): PolyBet => ({
  id: r.id, tokenId: r.token_id, conditionId: r.condition_id, title: r.title, outcome: r.outcome, eventSlug: r.event_slug, openedAt: r.opened_at,
  entry: r.entry, target: r.target, edgeLeft: r.edge_left, wallets: JSON.parse(r.wallets ?? '[]'), status: r.status,
  closedAt: r.closed_at, exit: r.exit_price, exitReason: r.exit_reason, ret: r.ret, lastPrice: r.last_price, lastAt: r.last_at, heldPct: r.held_pct, peak: r.peak, notify: r.notify !== 0,
});
export const openBets = (ctx: Ctx) => (ctx.db.raw.prepare("SELECT * FROM poly_bets WHERE status = 'open' ORDER BY opened_at DESC").all() as Array<Record<string, any>>).map(row);
export const closedBets = (ctx: Ctx, n = 200) => (ctx.db.raw.prepare("SELECT * FROM poly_bets WHERE status = 'closed' ORDER BY closed_at DESC LIMIT ?").all(n) as Array<Record<string, any>>).map(row);

/** Pure: the sell reason for an open bet now, or null. heldShares = skilled wallets' net shares now (null = unknown). */
export function sellReason(b: Pick<PolyBet, 'target' | 'wallets'>, price: number | null, heldShares: number | null, t: Pick<Track, 'walletExitPct' | 'takeProfit'>): string | null {
  const opened = b.wallets.reduce((s, w) => s + w.shares, 0);
  if (heldShares !== null && opened > 0 && heldShares < opened * (1 - t.walletExitPct)) {
    return `skilled wallet${b.wallets.length > 1 ? 's' : ''} sold: now hold ${Math.max(0, Math.round((heldShares / opened) * 100))}% of the shares held at our entry`;
  }
  if (t.takeProfit && b.target !== null && price !== null && price >= b.target) return `take profit: price ${price.toFixed(3)} reached the target ${b.target.toFixed(3)} (edge used up)`;
  return null;
}

/** Pure: the BUY message's sell plan, matching the rules sellReason applies. */
export function sellPlanLine(t: Pick<Track, 'walletExitPct' | 'takeProfit' | 'holdToResult'>, target: number): string {
  if (t.holdToResult) return 'Hold to the result: no early sell. A WON / LOST message follows when it settles.';
  const exit = `the skilled wallet${''} sells ${Math.round(t.walletExitPct * 100)}%+ of its shares`;
  return t.takeProfit
    ? `Sell plan: SELL alert when the price reaches ${target.toFixed(3)} (take profit) or ${exit}; otherwise hold to the result.`
    : `Sell plan: SELL alert if ${exit}; otherwise hold to the result (a RESULT alert follows when it settles).`;
}

/** Pure: should a Best-trade item open a bet? */
export function shouldOpen(item: Pick<BestBet, 'edgeLeft' | 'tokenId'>, open: Set<string>, recentlyClosed: Set<string>, openCount: number, t: Pick<Track, 'minEdgeLeft' | 'maxOpen'>): boolean {
  return item.edgeLeft >= t.minEdgeLeft && !open.has(item.tokenId) && !recentlyClosed.has(item.tokenId) && openCount < t.maxOpen;
}

async function midpoint(tokenId: string): Promise<number | null> {
  const j = await getJson<{ mid?: string }>(`https://clob.polymarket.com/midpoint?token_id=${tokenId}`, { retries: 1 }).catch(() => null);
  const m = Number(j?.mid);
  return Number.isFinite(m) && m > 0 ? m : null;
}

/** A wallet's net shares on `tokenId` in one market (our side minus the other side); null if the API failed. */
async function netShares(wallet: string, conditionId: string, tokenId: string): Promise<number | null> {
  const j = await getJson<{ data: Array<{ token_id: string; current_size: number }> }>(`${DATA_API}/positions?user=${wallet}&condition_id=${conditionId}&status=OPEN&sizeThreshold=0&limit=20`, { retries: 1 }).catch(() => null);
  if (!j) return null;
  let ours = 0, other = 0;
  for (const p of j.data ?? []) if (p.token_id === tokenId) ours += p.current_size; else other += p.current_size;
  return ours - other;
}

const link = (ctx: Ctx, b: Pick<PolyBet, 'eventSlug' | 'title'>) => usLink(ctx.db, b.eventSlug, b.title).url;
const names = (b: Pick<PolyBet, 'wallets'>) => b.wallets.map((w) => `${w.name} (skill ${w.z.toFixed(1)})`).join(', ');

const SKIPS = 'polybets:skips';
async function alert(ctx: Ctx, kind: 'buy' | 'sell' | 'result', b: PolyBet, text: string) {
  const tg = b.notify && telegramOn(ctx);
  // Failed sends are queued and resent (a missed SELL / RESULT matters: the bet is already closed here).
  const ok = tg ? await sendTelegramQueued(ctx, `polybet:${b.id}:${kind}`, text) : false;
  const body = b.notify ? text : `[paper · Telegram paused] ${text}`;
  ctx.db.emit('alert', { id: `polybet:${b.id}:${kind}`, source: 'polybet', score: 0, text: body, telegram: tg && ok });
  ctx.log(`polybets: ${kind.toUpperCase()} ${b.title} — ${b.outcome}${tg ? (ok ? ' (Telegram)' : ' (Telegram refused)') : ' (dashboard only)'}`);
}

/** Open a bet (BUY alert unless quiet). */
export async function openBet(ctx: Ctx, item: BestBet, at = new Date().toISOString(), quiet = false, notify = opts(ctx).telegramBuys, research: Research | null = null, us: UsQuote | null = null, win: WinCheck | null = null): Promise<PolyBet> {
  // Entry at the polymarket.us ask when we have it (what a follower pays); else the polymarket.com price.
  const usAsk = us?.status === 'ok' ? us.ask : null, entry = usAsk ?? item.price, edgeLeft = item.edgeLeft - (entry - item.price);
  const target = r3(Math.min(0.97, entry + edgeLeft));
  const wallets: BetWallet[] = item.wallets.map((w) => ({ wallet: w.wallet, name: w.name, z: w.z, shares: Math.round(w.usd / w.avgPrice) }));
  const id = Number(ctx.db.raw.prepare(`INSERT INTO poly_bets (token_id, condition_id, title, outcome, event_slug, opened_at, entry, target, edge_left, wallets, status, last_price, last_at, peak, held_pct, notify)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, 100, ?)`).run(item.tokenId, item.conditionId, item.title, item.outcome, item.slug, at, entry, target, edgeLeft, JSON.stringify(wallets), entry, at, entry, notify ? 1 : 0).lastInsertRowid);
  const b = openBets(ctx).find((x) => x.id === id)!;
  if (!quiet) {
    await alert(ctx, 'buy', b, [
      `🟢 POLYMARKET BUY · ${item.title} — ${item.outcome}`,
      usAsk !== null
        ? `Buy ${item.outcome} at ${(usAsk * 100).toFixed(0)}¢ or better on polymarket.us (polymarket.com ${item.price.toFixed(3)}; skilled wallets paid ${item.avgEntry.toFixed(3)}${edgeNote(opts(ctx), edgeLeft)})`
        : `Buy ${item.outcome} at ${item.price.toFixed(3)} or better (skilled wallets paid ${item.avgEntry.toFixed(3)}${edgeNote(opts(ctx), item.edgeLeft)}; polymarket.us price not checked: ${us?.status === 'unchecked' ? us.why : 'n/a'})`,
      `Held by ${names(b)} · $${Math.round(item.usd).toLocaleString()} in total`,
      ...(win ? [`Estimated win chance ${pc1(win.est)} (market ${pc1(item.price)} + ${edgeText(win)}) vs break-even ${pc1(win.breakEven)} at this price`] : []),
      ...howToBetLines(item.title, item.outcome, entry),
      ...researchLines(research, item.price),
      sellPlanLine(opts(ctx), target),
      `Polymarket US: ${link(ctx, b)}`,
    ].join('\n'));
  }
  return b;
}

export interface WinCheck { est: number; breakEven: number; record: number; ask: number; wallets: number; ours: WalletRecord | null }
const pc1 = (p: number) => `${(p * 100).toFixed(1)}%`, pts1 = (e: number) => `${e >= 0 ? '+' : '−'}${Math.abs(e * 100).toFixed(1)} pts`;
/** Pure: how the edge in a win check was built, for messages and skip reasons. */
export function edgeText(w: Pick<WinCheck, 'record' | 'wallets' | 'ours'>): string {
  if (!w.ours || !w.ours.n) return `skilled-wallet edge ${pts1(w.record)}`;
  return `edge ${pts1(w.record)}: skilled wallets ${pts1(w.wallets)}, our bets ${w.ours.wins}/${w.ours.n} won vs ${pc1(w.ours.implied)} avg price`;
}
/** Estimated win chance (price + the backing wallets' edges, updated with our own settled BUYs) vs break-even at `ask`. */
export function winCheck(ctx: Ctx, item: Pick<BestBet, 'price' | 'wallets'>, ask: number, t: Pick<Track, 'feeCoef' | 'recordPrior' | 'recordSince'>): WinCheck {
  const wallets = item.wallets.reduce((s, w) => s + walletEdge(walletRecordFor(ctx, w.wallet, t.recordPrior), w.clvPts, w.clvT, t.recordPrior), 0);
  const ours = t.recordSince ? ourRecordFor(ctx, t.recordSince, t.recordPrior) : null;
  const record = withOurRecord(wallets, ours, t.recordPrior);
  return { est: Math.min(0.99, item.price + record), breakEven: breakEven(ask, t.feeCoef), record, ask, wallets, ours };
}

/** Pure: the edge-left note in a BUY message (none when the entry price is ignored). */
export function edgeNote(t: Pick<Track, 'ignoreEntryPrice'>, edgeLeft: number): string {
  return t.ignoreEntryPrice ? '' : `; edge left ${edgeLeft >= 0 ? '+' : ''}${(edgeLeft * 100).toFixed(1)} pts`;
}

/** Pure: the research check as BUY-message lines. */
export function researchLines(r: Research | null, price: number): string[] {
  if (!r) return [];
  const out: string[] = [];
  const pc = (p: number) => `${(p * 100).toFixed(1)}%`, pts = (e: number) => `${e >= 0 ? '+' : ''}${(e * 100).toFixed(1)} pts`;
  if (r.bookProb != null) out.push(`Books (${r.bookSrc}, ${r.bookMarket}): fair ${pc(r.bookProb)} vs ${pc(price)} here, ${pts(r.bookProb - price)}`);
  if (r.llmProb != null) {
    out.push(`Analyst (${r.llmConf} confidence): ${(r.llmProb * 100).toFixed(0)}%, ${pts(r.llmProb - price)} · ${r.llmSummary ?? ''}`.trim());
    for (const x of r.llmFactors.filter((f) => f.favors !== 'neutral').slice(0, 4)) out.push(`  ${x.favors === 'side' ? '+' : '-'} ${x.factor}: ${x.note}`);
    if (r.llmRisks) out.push(`Risk: ${r.llmRisks}`);
  }
  return out;
}

const vetoed = new Set<string>();
function close(ctx: Ctx, b: PolyBet, exit: number, reason: string, at = new Date().toISOString()): PolyBet {
  const ret = r3(exit / b.entry - 1);
  ctx.db.raw.prepare("UPDATE poly_bets SET status = 'closed', closed_at = ?, exit_price = ?, exit_reason = ?, ret = ?, last_price = ?, last_at = ? WHERE id = ?").run(at, exit, reason, ret, exit, at, b.id);
  return { ...b, status: 'closed', closedAt: at, exit, exitReason: reason, ret };
}

/** One pass: open bets for new Best trades, then check every open bet for a sell or a result. */
export async function trackPolyBets(ctx: Ctx): Promise<{ opened: number; sold: number; resolved: number }> {
  const t = opts(ctx);
  if (!t.enabled) return { opened: 0, sold: 0, resolved: 0 };
  let opened = 0, sold = 0, resolved = 0;

  // 1. New recommendations → BUY.
  const best = ctx.db.kvGet<{ at: string; list: BestBet[] }>('polybest', 15 * 60_000);
  if (best) {
    const open = new Set(openBets(ctx).map((b) => b.tokenId)), games = new Set(openBets(ctx).map((b) => b.eventSlug).filter(Boolean));
    const skips = ctx.db.kvGet<Record<string, { why: string; at: string }>>(SKIPS) ?? {};
    const skip = (item: BestBet, why: string) => {
      if (skips[item.tokenId]?.why !== why) ctx.log(`polybets: no BUY for ${item.title} (${item.outcome}): ${why}`);
      skips[item.tokenId] = { why, at: new Date().toISOString() };
    };
    const recent = new Set((ctx.db.raw.prepare("SELECT token_id FROM poly_bets WHERE status = 'closed' AND closed_at >= ?").all(new Date(Date.now() - t.reopenHours * 3_600_000).toISOString()) as Array<{ token_id: string }>).map((r) => r.token_id));
    // ignoreEntryPrice: the wallet's track record is the edge; the price it paid vs now does not gate the BUY
    // (the Best-trades list still drops bets that rose more than maxDrift since the wallet bought).
    const gate = t.ignoreEntryPrice ? { ...t, minEdgeLeft: -Infinity } : t;
    // One bet per game: the strongest first (best track record when the entry price is ignored, else most edge left);
    // a game that already has an open bet gets no second one.
    const order = t.ignoreEntryPrice ? (a: BestBet, b: BestBet) => b.skill - a.skill || b.usd - a.usd : (a: BestBet, b: BestBet) => b.edgeLeft - a.edgeLeft;
    if (t.winCheck) await settleRecordMarkets(ctx, best.list.flatMap((x) => x.wallets.map((w) => w.wallet)));
    for (const item of [...best.list].sort(order)) {
      if (!shouldOpen(item, open, recent, open.size, gate)) continue;
      if (item.slug && games.has(item.slug)) { skip(item, 'one bet per game: this game already has an open bet'); continue; }
      const ro = researchOpts(ctx);
      const research = ro.enabled ? await researchItem(ctx, item, { llm: true }).catch(() => null) : null;
      const v = verdict(research, item.price, ro);
      if (v.veto) {
        if (!vetoed.has(item.tokenId)) ctx.log(`polybets: no BUY for ${item.title} (${item.outcome}): ${v.veto}`);
        vetoed.add(item.tokenId); continue;
      }
      // Price check on polymarket.us, where followers bet: its ask (1¢ ticks) must still leave enough edge.
      const q = await usQuote(ctx.db, item.slug, item.title, item.outcome).catch((): UsQuote => ({ status: 'unchecked', why: 'polymarket.us check failed' }));
      if (q.status === 'missing') { skip(item, q.why); continue; }
      // The polymarket.us ask must still leave the wallet's edge (before fees), as before.
      if (q.status === 'ok' && !t.ignoreEntryPrice && item.edgeLeft - (q.ask - item.price) < t.minEdgeLeft) { skip(item, `polymarket.us ask ${(q.ask * 100).toFixed(0)}¢ leaves ${((item.edgeLeft - (q.ask - item.price)) * 100).toFixed(1)} pts of edge (needs ${(t.minEdgeLeft * 100).toFixed(1)})`); continue; }
      // Win check: estimated win chance (market price + the wallets' shrunk win records) must beat break-even at the ask.
      let win: WinCheck | null = null;
      if (t.winCheck) {
        win = winCheck(ctx, item, q.status === 'ok' ? q.ask : item.price, t);
        if (win.est <= win.breakEven) { skip(item, `estimated win chance ${pc1(win.est)} (market ${pc1(item.price)} + ${edgeText(win)}) is below break-even ${pc1(win.breakEven)} at ${(win.ask * 100).toFixed(0)}¢`); continue; }
      }
      // Optional fee gate (track.feeGate): edge after the polymarket.us taker fee; below it the bet is tracked on paper only.
      const ask = q.status === 'ok' ? q.ask : item.price, net = netEdge(item.edgeLeft, item.price, ask, t);
      const telegram = !t.feeGate || net >= t.minEdgeLeft;
      if (telegram) delete skips[item.tokenId];
      else skip(item, `paper only: ${(net * 100).toFixed(1)} pts after the polymarket.us price and fee at ${(ask * 100).toFixed(0)}¢ (needs ${(t.minEdgeLeft * 100).toFixed(1)})`);
      await openBet(ctx, item, undefined, false, telegram ? undefined : false, research, q, win); open.add(item.tokenId); if (item.slug) games.add(item.slug); opened++;
    }
    for (const k of Object.keys(skips)) if (Date.now() - Date.parse(skips[k].at) > 24 * 3_600_000) delete skips[k];
    ctx.db.kvSet(SKIPS, skips);
  }

  // 2. Open bets → SELL / RESULT.
  const bets = openBets(ctx);
  if (bets.length) await refreshMarketStatus(ctx, bets.map((b) => b.conditionId)).catch(() => 0);
  for (const b of bets) {
    const st = cachedStatus(ctx, b.conditionId);
    if (st?.closed) {
      const won = outcomeWon(st, b.outcome);
      if (won === null) continue; // resolved but not cleanly 1/0 yet
      const c = close(ctx, b, won ? 1 : 0, won ? 'resolved: won' : 'resolved: lost');
      await alert(ctx, 'result', c, [`${won ? '✅' : '❌'} POLYMARKET RESULT · ${b.title} — ${b.outcome} ${won ? 'WON' : 'LOST'}`,
        `Entry ${b.entry.toFixed(3)} → ${won ? '1.000' : '0.000'} · ${pct(c.ret!)} per $1`, `Polymarket US: ${link(ctx, b)}`].join('\n'));
      resolved++; continue;
    }
    const price = await midpoint(b.tokenId);
    const held = await Promise.all(b.wallets.map((w) => netShares(w.wallet, b.conditionId, b.tokenId)));
    const heldShares = held.some((h) => h === null) ? null : held.reduce((s: number, h) => s + Math.max(0, h!), 0);
    const opened0 = b.wallets.reduce((s, w) => s + w.shares, 0);
    const now = new Date().toISOString();
    ctx.db.raw.prepare('UPDATE poly_bets SET last_price = COALESCE(?, last_price), last_at = ?, peak = MAX(COALESCE(peak, 0), COALESCE(?, 0)), held_pct = COALESCE(?, held_pct) WHERE id = ?')
      .run(price, now, price, heldShares === null || !opened0 ? null : Math.round((heldShares / opened0) * 100), b.id);
    const why = t.holdToResult ? null : sellReason(b, price, heldShares, t);
    const px = price ?? b.lastPrice;
    if (!why || px === null) continue;
    const c = close(ctx, b, px, why + (price === null ? ' (live price unavailable: last known price used)' : ''), now);
    const live = phaseOf(st) === 'ended' ? ' (event over, result pending)' : '';
    await alert(ctx, 'sell', c, [`🔴 POLYMARKET SELL · ${b.title} — ${b.outcome}${live}`,
      `Sell ${b.outcome} at about ${px.toFixed(3)} · entry ${b.entry.toFixed(3)} → ${pct(c.ret!)} per $1`,
      `Why: ${c.exitReason}`, howToSellLine(b.title, b.outcome, px), `Polymarket US: ${link(ctx, b)}`].join('\n'));
    sold++;
  }
  return { opened, sold, resolved };
}

/** Dashboard view: open bets with live P/L, closed history, and totals. */
export function polyBetsView(ctx: Ctx) {
  const open = openBets(ctx).map((b) => {
    const st = cachedStatus(ctx, b.conditionId);
    return { ...b, url: link(ctx, b), phase: phaseOf(st), endDate: st?.endDate ?? null, pnl: b.lastPrice !== null ? r3(b.lastPrice / b.entry - 1) : null };
  });
  const closed = closedBets(ctx).map((b) => ({ ...b, url: link(ctx, b) }));
  const rets = closed.map((b) => b.ret ?? 0);
  return {
    enabled: opts(ctx).enabled, telegramBuys: opts(ctx).telegramBuys, holdToResult: opts(ctx).holdToResult, open, closed,
    summary: { closed: closed.length, wins: rets.filter((r) => r > 0).length, avgRet: rets.length ? r3(rets.reduce((a, b) => a + b, 0) / rets.length) : null, totalRet: r3(rets.reduce((a, b) => a + b, 0)),
      openPnl: open.length ? r3(open.reduce((a, b) => a + (b.pnl ?? 0), 0)) : null },
  };
}
