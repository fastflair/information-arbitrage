/**
 * Outlook for the silver panel: a middle estimate and a range that should hold about 8 times in 10.
 *
 * Price: the middle is today's price. In Dec 2026 we scored ten methods on 179 separate months (2012-2026), each trained only on
 * earlier data. Ridge, random forest, extra trees and LightGBM (with gold, copper, dollar, yield, VIX and futures-position inputs)
 * were 4-22% LESS accurate than "no change"; ARIMA, ETS and Theta tied with it; Chronos-2 (-1.6%) and an AutoGluon ensemble (-2.5%,
 * 83 months) were within noise. What can be estimated is the size of the move: volatility-scaled 8-in-10 ranges held about 79% of the time.
 */
export interface Point { d: string; v: number }
/** `held` = share of past ranges, made the same way, that contained the result; null with fewer than 20 tests. */
export interface Outlook { from: Point; d: string; mid: number; lo: number; hi: number; held: number | null; tests: number }

const quantile = (sorted: number[], q: number) => { const x = (sorted.length - 1) * q, i = Math.floor(x); return sorted[i] + (sorted[Math.min(i + 1, sorted.length - 1)] - sorted[i]) * (x - i); };
const LOW = 0.1, HIGH = 0.9;
/** The 10% and 90% points of past misses. With few of them, their typical size times a Student-t factor (about 1.28 + 1/n). */
function band(errors: number[]): [number, number] {
  const n = errors.length;
  if (n >= 20) { const s = [...errors].sort((a, b) => a - b); return [quantile(s, LOW), quantile(s, HIGH)]; }
  const w = (1.282 + 1 / n) * Math.sqrt(errors.reduce((a, e) => a + e * e, 0) / n);
  return [-w, w];
}

/**
 * Shared walk-forward: `mid(i)` = estimate made at i for i + h, `scale(i)` = size of a normal miss known at i (1 = fixed).
 * A range made at i only uses misses already known at i. Tests step back h at a time, so they do not overlap.
 */
function outlook(p: Point[], h: number, d: string, o: { value: (i: number) => number; mid: (i: number) => number; scale: (i: number) => number; first: number; window: number; minErrors: number; tests: number }): Outlook | null {
  const last = p.length - 1, z: number[] = [];
  for (let i = o.first; i + h <= last; i++) z[i] = (o.value(i + h) - o.mid(i)) / o.scale(i);
  const range = (i: number) => { const e = z.slice(Math.max(o.first, i - h - o.window + 1), i - h + 1); if (e.length < o.minErrors) return null; const [a, b] = band(e), s = o.scale(i), m = o.mid(i); return [m + a * s, m + b * s]; };
  const now = last >= o.first ? range(last) : null;
  if (!now) return null;
  let n = 0, held = 0;
  for (let i = last - h; i >= o.first && n < o.tests; i -= h) { const r = range(i); if (!r) break; n++; const v = o.value(i + h); if (v >= r[0] && v <= r[1]) held++; }
  return { from: p[last], d, mid: o.mid(last), lo: now[0], hi: now[1], held: n >= 20 ? held / n : null, tests: n };
}

/**
 * A daily price, `h` trading days ahead: no change, with a range scaled to recent volatility (half last weeks, half last year).
 * Volatility comes from 5-day moves: gold-api's daily figure is one reading before about 2020 and a true average since, which
 * hides part of each one-day move. With one-day moves the ranges held only 73% of the time.
 */
export function priceOutlook(p: Point[], h: number, d: string): Outlook | null {
  const l = p.map((x) => Math.log(x.v)), vol: number[] = [], YEAR = 252, K = 5;
  for (let i = K, ew = 0, sum = 0; i < l.length; i++) {
    const sq = (k: number) => (l[k] - l[k - K]) ** 2 / K;
    ew = i === K ? sq(K) : ew * 0.94 + sq(i) * 0.06; sum += sq(i) - (i - YEAR >= K ? sq(i - YEAR) : 0);
    vol[i] = Math.max(1e-6, Math.sqrt(h * (0.5 * ew + 0.5 * (sum / Math.min(i - K + 1, YEAR)))));
  }
  const r = outlook(p, h, d, { value: (i) => l[i], mid: (i) => l[i], scale: (i) => vol[i], first: YEAR, window: 2520, minErrors: 250, tests: 120 });
  return r && { ...r, mid: Math.exp(r.mid), lo: Math.exp(r.lo), hi: Math.exp(r.hi) };
}
/** A level that wanders (futures position, fund holdings): no change, with the range of past `h`-step moves. */
export const levelOutlook = (p: Point[], h: number, d: string, minErrors = 6): Outlook | null =>
  outlook(p, h, d, { value: (i) => p[i].v, mid: (i) => p[i].v, scale: () => 1, first: 0, window: 260, minErrors, tests: 120 });
/** A noisy monthly flow (mine output, imports, exports): the last three months' average, never below zero. */
export function flowOutlook(p: Point[], d: string): Outlook | null {
  const r = outlook(p, 1, d, { value: (i) => p[i].v, mid: (i) => (p[i].v + p[i - 1].v + p[i - 2].v) / 3, scale: () => 1, first: 2, window: 60, minErrors: 6, tests: 120 });
  return r && { ...r, lo: Math.max(0, r.lo) };
}
