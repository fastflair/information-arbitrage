/**
 * A skilled wallet's win record against the prices it paid, as an adjustment to the market's odds.
 *
 * For each settled market the wallet bought ($500+, 5–95¢): did it win, vs the price it paid (the market's odds then).
 * Raw "wins above the odds" from a few dozen bets is mostly luck, so it is shrunk toward zero (normal prior with
 * sd `prior`, normal likelihood with the binomial standard error): shrunk = excess · prior² / (prior² + se²).
 * Estimated win chance for a BUY = market price + the wallets' shrunk records; the BUY needs it above break-even.
 */
import type { Ctx } from '../context.ts';
import { cachedStatus, outcomeWon } from '../data/marketStatus.ts';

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
