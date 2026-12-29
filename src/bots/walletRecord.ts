/**
 * A skilled wallet's win record against the prices it paid, as an adjustment to the market's odds.
 *
 * For each settled market the wallet bought ($500+, 5–95¢): did it win, vs the price it paid (the market's odds then).
 * Raw "wins above the odds" from a few dozen bets is mostly luck, so it is shrunk toward zero (normal prior with
 * sd `prior`, normal likelihood with the binomial standard error): shrunk = excess · prior² / (prior² + se²).
 * Estimated win chance for a BUY = market price + the wallets' shrunk records; the BUY needs it above break-even.
 */
import type { Ctx } from '../context.ts';
import { cachedStatus, outcomeWon, refreshMarketStatus } from '../data/marketStatus.ts';

export interface WalletRecord { n: number; wins: number; implied: number; excess: number; se: number; shrunk: number }

/** Pure: the record from (price paid, won) pairs. */
export function walletRecord(bets: Array<{ price: number; won: boolean }>, prior = 0.03): WalletRecord {
  const n = bets.length;
  if (!n) return { n: 0, wins: 0, implied: 0, excess: 0, se: 0, shrunk: 0 };
  const wins = bets.filter((b) => b.won).length, implied = bets.reduce((s, b) => s + b.price, 0);
  const excess = (wins - implied) / n, se = Math.sqrt(bets.reduce((s, b) => s + b.price * (1 - b.price), 0)) / n;
  const shrunk = se > 0 ? excess * (prior ** 2) / (prior ** 2 + se ** 2) : 0;
  const r = (x: number) => Math.round(x * 10_000) / 10_000;
  return { n, wins, implied: r(implied / n), excess: r(excess), se: r(se), shrunk: r(shrunk) };
}

/**
 * Pure: the wallet's edge from both measures of the same skill, each weighted by its precision (normal prior
 * N(0, prior²); win record excess ± se; copy CLV clvPts ± clvPts / clvT, in points):
 * edge = (excess / se² + clv / seClv²) / (1 / prior² + 1 / se² + 1 / seClv²). Either measure may be missing.
 */
export function walletEdge(rec: Pick<WalletRecord, 'n' | 'excess' | 'se'>, clvPts: number | null | undefined, clvT: number | null | undefined, prior = 0.03): number {
  let num = 0, den = 1 / prior ** 2;
  if (rec.n > 0 && rec.se > 0) { num += rec.excess / rec.se ** 2; den += 1 / rec.se ** 2; }
  if (clvPts != null && clvT != null && clvT > 0 && clvPts > 0) { const x = clvPts / 100, se = x / clvT; num += x / se ** 2; den += 1 / se ** 2; }
  return Math.round((num / den) * 10_000) / 10_000;
}

/** Pure: break-even win chance when buying at `ask` with the taker fee feeCoef · p · (1 − p) per share. */
export function breakEven(ask: number, feeCoef: number): number {
  return ask + feeCoef * ask * (1 - ask);
}

const cache = new Map<string, { at: number; rec: WalletRecord }>();
/**
 * Fetch the results still missing for a wallet's markets, before its record is read. Statuses are otherwise cached only for
 * markets something else looked at, and those lean toward winners (Dec 2026: +2.3 pts against +0.4 for the rest).
 */
export async function settleRecordMarkets(ctx: Ctx, wallets: Iterable<string>): Promise<void> {
  const due = [...new Set([...wallets].map((w) => w.toLowerCase()))].filter((w) => Date.now() - (cache.get(w)?.at ?? 0) >= 3_600_000);
  for (const w of due) {
    const ids = (ctx.db.raw.prepare(`SELECT condition_id c FROM whale_trades WHERE lower(wallet) = ? AND side = 'BUY' AND price BETWEEN 0.05 AND 0.95
      AND condition_id IS NOT NULL GROUP BY condition_id, outcome HAVING SUM(size * price) >= 500`).all(w) as Array<{ c: string }>).map((r) => r.c);
    await refreshMarketStatus(ctx, ids, 3000).catch(() => 0);
  }
}

/** A wallet's record from our stored trades and settled market statuses (cached for an hour). */
export function walletRecordFor(ctx: Ctx, wallet: string, prior = 0.03): WalletRecord {
  const w = wallet.toLowerCase(), hit = cache.get(w);
  if (hit && Date.now() - hit.at < 3_600_000) return hit.rec;
  const rows = ctx.db.raw.prepare(`SELECT condition_id c, outcome o, SUM(size * price) cost, SUM(size) sz FROM whale_trades
    WHERE lower(wallet) = ? AND side = 'BUY' AND price BETWEEN 0.05 AND 0.95 AND condition_id IS NOT NULL GROUP BY condition_id, outcome`).all(w) as Array<{ c: string; o: string; cost: number; sz: number }>;
  const bets: Array<{ price: number; won: boolean }> = [];
  for (const r of rows) {
    if (r.cost < 500 || !r.sz) continue;
    const won = outcomeWon(cachedStatus(ctx, r.c), r.o);
    if (won !== null) bets.push({ price: r.cost / r.sz, won });
  }
  const rec = walletRecord(bets, prior);
  cache.set(w, { at: Date.now(), rec });
  return rec;
}

/**
 * Pure: the wallets' edge updated with our own BUYs' settled record (since the last rules change). The wallet edge is the
 * prior mean (sd `prior`); the record's wins-above-the-prices-paid (± its binomial se) pulls it by precision:
 * edge = (walletEdge / prior² + excess / se²) / (1 / prior² + 1 / se²). Our bets come from the same wallets' skill,
 * so this combines the two measures rather than adding them.
 */
export function withOurRecord(walletEdgeSum: number, rec: Pick<WalletRecord, 'n' | 'excess' | 'se'> | null, prior = 0.03): number {
  if (!rec || rec.n === 0 || rec.se <= 0) return walletEdgeSum;
  const e = (walletEdgeSum / prior ** 2 + rec.excess / rec.se ** 2) / (1 / prior ** 2 + 1 / rec.se ** 2);
  return Math.round(e * 10_000) / 10_000;
}

/** Our tracked BUYs opened since `since` and held to the result: win record against the entry prices. */
export function ourRecordFor(ctx: Ctx, since: string, prior = 0.03): WalletRecord | null {
  const t = Date.parse(since);
  if (!since || Number.isNaN(t)) return null;
  const rows = ctx.db.raw.prepare(`SELECT entry, exit_price FROM poly_bets WHERE status = 'closed' AND exit_reason LIKE 'resolved:%' AND opened_at >= ?`)
    .all(new Date(t).toISOString()) as Array<{ entry: number; exit_price: number }>;
  return walletRecord(rows.filter((r) => r.entry > 0 && r.entry < 1).map((r) => ({ price: r.entry, won: r.exit_price >= 0.5 })), prior);
}
