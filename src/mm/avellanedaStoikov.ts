/**
 * Avellaneda–Stoikov quoting for a binary (YES/NO) market, prices in dollars on [0, 1].
 *
 *   reservation  r = s − q·γ·σ²·(T−t)
 *   full spread  δ = γ·σ²·(T−t) + (2/γ)·ln(1 + γ/κ)      (the post calls this the half-spread; it is the full width)
 *   quotes       bid_YES = r − δ/2,  ask_YES = r + δ/2
 *
 * On Polymarket, selling YES at a equals buying NO at 1−a, so a two-sided maker rests two BIDS:
 *   bid_YES = r − δ/2   and   bid_NO = 1 − (r + δ/2)   ⇒   pair cost = 1 − δ, edge per matched pair = δ − fees.
 *
 * Units: σ² is the variance of the YES mid per second, T−t is seconds to expiry, κ is the order-arrival decay
 * per dollar of distance from mid (λ(d) = A·e^(−κd)): κ ≈ 50–300 for 1¢-tick books. γ is risk aversion.
 */

export interface AsParams { gamma: number; kappa: number; tick: number }
export interface AsState { mid: number; inventory: number; sigma2PerSec: number; secondsLeft: number }
export interface AsQuote { reservation: number; spread: number; bidYes: number; bidNo: number; askYesEquivalent: number; pairCost: number; edgePerPair: number }

const roundDown = (p: number, tick: number) => Math.floor(p / tick + 1e-9) * tick;
const clampPrice = (p: number, tick: number) => Math.min(1 - tick, Math.max(tick, p));
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

export function reservationPrice(s: AsState, p: AsParams): number {
  return s.mid - s.inventory * p.gamma * s.sigma2PerSec * Math.max(0, s.secondsLeft);
}

export function optimalSpread(s: AsState, p: AsParams): number {
  return p.gamma * s.sigma2PerSec * Math.max(0, s.secondsLeft) + (2 / p.gamma) * Math.log(1 + p.gamma / p.kappa);
}

/** Quotes rounded to the tick, never crossing the book (post-only), with fee-adjusted edge. */
export function quote(s: AsState, p: AsParams, book?: { bestAskYes?: number; bestAskNo?: number }, feeRate = 0): AsQuote {
  const r = reservationPrice(s, p);
  const spread = Math.max(optimalSpread(s, p), 2 * p.tick);
  let bidYes = clampPrice(roundDown(r - spread / 2, p.tick), p.tick);
  let bidNo = clampPrice(roundDown(1 - (r + spread / 2), p.tick), p.tick);
  if (book?.bestAskYes !== undefined) bidYes = Math.min(bidYes, r6(book.bestAskYes - p.tick));
  if (book?.bestAskNo !== undefined) bidNo = Math.min(bidNo, r6(book.bestAskNo - p.tick));
  const pairCost = r6(bidYes + bidNo);
  return { reservation: r6(r), spread: r6(spread), bidYes: r6(bidYes), bidNo: r6(bidNo), askYesEquivalent: r6(1 - bidNo), pairCost, edgePerPair: r6(1 - pairCost * (1 + feeRate)) };
}

/** Variance of mid changes per second from a price history [{t: unixSec, p}]. */
export function sigma2PerSecond(history: Array<{ t: number; p: number }>): number {
  let sq = 0, dt = 0;
  for (let i = 1; i < history.length; i++) {
    const d = history[i].t - history[i - 1].t;
    if (d <= 0) continue;
    sq += (history[i].p - history[i - 1].p) ** 2;
    dt += d;
  }
  return dt > 0 ? sq / dt : 0;
}

/** Inventory gate: stop bidding the side that would push |q| past the cap. */
export function sidesAllowed(inventory: number, maxInventory: number, size: number): { yes: boolean; no: boolean } {
  return { yes: inventory + size <= maxInventory, no: inventory - size >= -maxInventory };
}
