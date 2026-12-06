/**
 * Bot 4 — CONVERGENCE. Scores every event 0–100 with transparent rules (no LLM: free, fast, testable).
 * Boosts: cluster buys (2+ insiders in a week), committee ↔ sector match, insider/Congress overlap on a ticker,
 * whale consensus size. Everything under `minScore` (default 80) is kept in SQLite but never alerted.
 */
import type { Ctx } from '../context.ts';
import type { Scored, Signal } from '../types.ts';
import { daysBetween, isoDaysAgo } from '../context.ts';

export interface ScoreContext {
  /** Other buy signals on the same ticker in the last 30 days (any source), excluding this one. */
  related: Signal[];
  prioritySectors: string[];
  clusterDays: number;
}

const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)));
/** Smooth size curve: $250K → 40, $1M → 50, $5M → 62, capped at 65. */
const sizePoints = (usd: number, base: number) => (usd <= 0 ? 0 : Math.min(65, Math.max(0, base + 16.6 * Math.log10(usd / 250_000))));

export function scoreSignal(s: Signal, c: ScoreContext): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let score = 0;
  const add = (n: number, why: string) => { if (n) { score += n; reasons.push(`${n > 0 ? '+' : ''}${Math.round(n)} ${why}`); } };
  const within = (x: Signal, days: number) => Math.abs(daysBetween(x.eventDate || x.filedDate, s.eventDate || s.filedDate)) <= days;

  if (s.source === 'form4') {
    add(sizePoints(s.usdMin, 40), `$${(s.usdMin / 1e6).toFixed(2)}M open-market buy`);
    const roles = (s.data.roles as string[]) ?? [];
    if (roles.some((r) => ['ceo', 'cfo', 'president', 'chair', 'coo'].includes(r))) add(12, 'C-suite buyer');
    else if (roles.includes('officer')) add(8, 'officer buyer');
    else if (roles.includes('director')) add(5, 'director buyer');
    const others = new Set(c.related.filter((x) => x.source === 'form4' && within(x, c.clusterDays)).map((x) => x.actor));
    others.delete(s.actor);
    if (others.size) add(Math.min(30, 15 * others.size), `cluster: ${others.size} other insider${others.size > 1 ? 's' : ''} bought within ${c.clusterDays}d`);
    const pct = s.data.holdingsIncreasePct as number | null;
    if (s.data.newPosition) add(8, 'new position');
    else if (pct !== null && pct !== undefined && pct >= 20) add(8, `holdings +${pct}%`);
    const lag = daysBetween(s.eventDate, s.filedDate);
    if (lag <= 1) add(5, 'filed within 1 day');
    if (c.related.some((x) => (x.source === 'house' || x.source === 'senate') && within(x, 30))) add(15, 'Congress bought the same ticker within 30d');
  } else if (s.source === 'house' || s.source === 'senate') {
    const lo = s.usdMin;
    add(lo >= 1_000_000 ? 60 : lo >= 500_000 ? 55 : lo >= 250_000 ? 50 : lo >= 100_000 ? 45 : lo >= 50_000 ? 38 : lo >= 15_000 ? 30 : 25, `${s.data.amount ?? 'disclosed'} range`);
    const cs = (s.data.committeeSectors as string[]) ?? [];
    if (s.sector && cs.includes(s.sector)) add(20, `committee oversees ${s.sector}`);
    if (s.sector && c.prioritySectors.includes(s.sector)) add(5, `priority sector (${s.sector})`);
    const members = new Set(c.related.filter((x) => (x.source === 'house' || x.source === 'senate') && within(x, 30)).map((x) => x.actor));
    members.delete(s.actor);
    if (members.size) add(Math.min(20, 10 * members.size), `${members.size} other member${members.size > 1 ? 's' : ''} bought within 30d`);
    if (c.related.some((x) => x.source === 'form4' && within(x, 30))) add(15, 'insiders bought the same ticker within 30d');
    const lag = s.data.lagDays as number | null;
    if (lag !== null && lag !== undefined) { if (lag <= 10) add(5, `disclosed ${lag}d after trade`); else if (lag > 30) add(-10, `stale: disclosed ${lag}d after trade`); }
    if (s.side === 'sell') add(-10, 'sale (weaker signal)');
  } else if (s.source === 'whale') {
    const kind = (s.data.kind as string) ?? 'consensus';
    const edge = (s.data.bestEdge as number) ?? 0;
    const sizeTier = (usd: number, tiers: Array<[number, number]>) => tiers.find(([min]) => usd >= min)?.[1] ?? 0;
    if (kind === 'consensus') {
      const wallets = ((s.data.wallets as unknown[]) ?? []).length;
      add(66 + 7 * Math.max(0, wallets - 3), `${wallets} top wallets entered together`);
      add(sizeTier(s.usdMin, [[250_000, 15], [50_000, 10], [10_000, 5]]), `$${Math.round(s.usdMin).toLocaleString()} combined`);
      if (((s.data.bestRank as number) ?? 999) <= 10) add(5, 'includes a top-10 wallet');
      if (edge >= 0.1) add(5, `includes a proven-edge wallet (+${Math.round(edge * 100)}pts)`);
    } else if (kind === 'conviction') {
      add(55, 'one top wallet, one big bet');
      add(sizeTier(s.usdMin, [[250_000, 20], [100_000, 15], [50_000, 10], [25_000, 5]]), `$${Math.round(s.usdMin).toLocaleString()} in ${'one outcome'}`);
      if (((s.data.bestRank as number) ?? 999) <= 10) add(5, 'top-10 wallet');
      if (edge >= 0.1) add(10, `proven edge +${Math.round(edge * 100)}pts over market odds`);
      else if (edge >= 0.05) add(5, `edge +${Math.round(edge * 100)}pts over market odds`);
    } else if (kind === 'fresh') {
      add(55, 'brand-new wallet, large bet');
      add(sizeTier(s.usdMin, [[100_000, 20], [50_000, 15], [25_000, 10], [10_000, 5]]), `$${Math.round(s.usdMin).toLocaleString()} bet`);
      const p = s.price ?? 1;
      if (p <= 0.25) add(10, `long shot at ${p.toFixed(2)} (strong information content)`);
      else if (p <= 0.4) add(5, `underdog at ${p.toFixed(2)}`);
      if (((s.data.priorTrades as number) ?? 99) <= 2) add(5, 'first trades ever');
    }
    if ((s.price ?? 0) > 0.85) add(-10, 'little upside left (price > 0.85)');
  } else if (s.source === 'dip') {
    const dd = (s.data.drawdownPct as number) ?? 0;
    add(40, 'insider/Congress buy now trading below their entry');
    add(Math.min(20, dd), `${dd}% below the buyer's entry`);
    const os = (s.data.originalScore as number) ?? 0;
    add(os >= 80 ? 15 : os >= 60 ? 8 : os >= 40 ? 4 : 0, `original buy scored ${os}`);
    const atDisc = s.data.drawdownAtDisclosurePct as number | null | undefined;
    if (atDisc !== null && atDisc !== undefined && atDisc >= 10 && atDisc <= 20) add(10, `already ${atDisc}% below entry when disclosed (strongest backtest variant)`);
    if (((s.data.reboundPct as number) ?? 0) >= 5) add(5, `rebounding +${s.data.reboundPct}% off the 5-day low`);
    if (((s.data.buyersOnTicker as number) ?? 1) >= 2) add(10, `${s.data.buyersOnTicker} separate buyers on this ticker`);
    if (s.sector && c.prioritySectors.includes(s.sector)) add(5, `priority sector (${s.sector})`);
  } else if (s.source === 'fda') {
    // UNVALIDATED weights: commercial significance dominates; a quiet record (no news, flat price) is the setup.
    const d = s.data as Record<string, any>, lim = (d.limits ?? {}) as { smallCapUsd?: number; minAdvUsd?: number; minRunwayMonths?: number };
    add(25, d.baseline ? 'FDA clearance, listed company (already public)' : 'newly published FDA clearance, listed company');
    add(Math.round((d.significance ?? 0) * 5), `significance ${d.significance ?? 0}/10: ${d.kind ?? 'unrated'}`);
    const cat = d.category as string;
    if (cat === 'quiet') add(15, 'no announcement found and no price/volume reaction');
    else if (cat === 'announced-flat') add(5, 'announced, but the price has not reacted');
    else if (cat === 'announced-breakout') add(-5, 'announced and already moving (chasing risk)');
    else if (cat === 'moved-no-news') add(-5, 'price/volume moved without news (already being traded)');
    if (d.clearanceType === 'De Novo') add(5, 'De Novo: a novel device type');
    else if (d.clearanceType === 'Special') add(-10, 'Special 510(k): modification of its own device');
    if ((d.priorSameCode ?? 0) >= 3) add(-5, `${d.priorSameCode} earlier clearances in the same product code`);
    const adv = d.advUsd as number | null, minAdv = lim.minAdvUsd ?? 1_000_000;
    if (adv === null || adv === undefined) add(-5, 'liquidity unknown');
    else if (adv >= minAdv) add(5, `liquid: $${(adv / 1e6).toFixed(1)}M a day`);
    else if (adv < minAdv / 4) add(-15, `illiquid: $${Math.round(adv / 1e3)}K a day`);
    const cap = d.marketCap as number | null;
    if (cap && cap <= (lim.smallCapUsd ?? 1e9)) add(5, `small cap ($${Math.round(cap / 1e6)}M): one product can matter`);
    else if (cap && cap > 50e9) add(-10, `mega cap ($${Math.round(cap / 1e9)}B): one clearance is immaterial`);
    if (d.runwayMonths !== null && d.runwayMonths !== undefined && d.runwayMonths < (lim.minRunwayMonths ?? 12)) add(-15, `dilution risk: ~${d.runwayMonths} months of cash`);
    if (d.match === 'name') add(-10, 'company matched by name only: verify the applicant belongs to this issuer');
  }
  return { score: clamp(score), reasons };
}

/** Fill sector for tickers that lack one (Congress trades), via SEC SIC codes. */
async function enrich(ctx: Ctx, s: Signal): Promise<Signal> {
  if (s.ticker && !s.sector) {
    s.sector = await ctx.sec.sectorForTicker(s.ticker).catch(() => null);
    if (s.sector) ctx.db.raw.prepare('UPDATE signals SET sector = ? WHERE id = ?').run(s.sector, s.id);
  }
  return s;
}

/** The alert bar for a signal: whales have their own (stricter) bar; stock signals use the top-level minScore. */
export const alertBar = (s: Pick<Signal, 'source'>, cfg: Ctx['cfg']) => (s.source === 'whale' ? cfg.whales?.minScore ?? cfg.minScore : cfg.minScore);

/** Why a signal is stored and shown but never alerted, whatever its score (or null). */
export function alertBlock(s: Signal, cfg: Ctx['cfg']): string | null {
  if (s.source !== 'whale') return null;
  if (s.data.muted) return String(s.data.muted);
  const wallets = (s.data.wallets as unknown[] | undefined)?.length ?? 0;
  if ((s.data.kind ?? 'consensus') === 'consensus' && wallets < (cfg.whales?.alertMinWallets ?? 4)) return `${wallets} wallets (consensus alerts need ${cfg.whales?.alertMinWallets ?? 4}+)`;
  return null;
}

/**
 * Store new signals, score them, and re-score recent unalerted signals on the same tickers
 * (a second insider buying today can lift yesterday's lone buy over the line).
 * Returns everything that newly crossed the threshold.
 */
export async function converge(ctx: Ctx, incoming: Signal[]): Promise<Scored[]> {
  const { db, cfg } = ctx;
  const added = incoming.filter((s) => db.addSignal(s));
  const toScore = new Map<string, Signal>(added.map((s) => [s.id, s]));
  const since = isoDaysAgo(30);
  for (const t of new Set(added.map((s) => s.ticker).filter((t): t is string => !!t))) {
    for (const r of db.tickerBuys(t, since)) if (!toScore.has(r.id) && !db.isAlerted(r.id)) toScore.set(r.id, r);
  }
  const hits: Scored[] = [];
  for (const s0 of toScore.values()) {
    const s = await enrich(ctx, s0);
    const related = s.ticker ? db.tickerBuys(s.ticker, since).filter((x) => x.id !== s.id) : [];
    const { score, reasons } = scoreSignal(s, { related, prioritySectors: cfg.prioritySectors, clusterDays: cfg.form4.clusterDays });
    const block = alertBlock(s, cfg);
    if (block) reasons.push(`+0 not alerted: ${block}`);
    db.setScore(s.id, score, reasons);
    db.emit('signal', { id: s.id, source: s.source, kind: s.data.kind ?? null, score, sector: s.sector, ticker: s.ticker, subject: s.subject, actor: s.actor, usd: s.usdMin, rescored: !added.some((a) => a.id === s.id) });
    if (!block && score >= alertBar(s, cfg) && !db.isAlerted(s.id)) hits.push({ ...s, score, reasons });
  }
  ctx.log(`convergence: ${added.length} new events scored (+${toScore.size - added.length} re-scored), ${hits.length} alert${hits.length === 1 ? '' : 's'} (bar ${cfg.minScore}, whales ${alertBar({ source: 'whale' }, cfg)})`);
  return hits.sort((a, b) => b.score - a.score);
}
