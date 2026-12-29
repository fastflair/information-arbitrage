/**
 * STRATEGY LAB — which sell rules actually add profit to the picks portfolio, kept only if they do.
 *
 * Method ("keep it if it helps, discard it if not"):
 *   1. Replay the rankings day by day (point in time, cached), as `strategy` does.
 *   2. One at a time: every exit idea added alone to "never sell", and alone to the configured rule.
 *   3. Greedy build: start from "never sell"; each round try every single change (one setting of one dimension) and keep the
 *      best one only if it raises total return by ≥ 1 point AND helps in at least 2 of the 3 equal time periods. Stop when
 *      nothing passes. Every tried-and-rejected change is recorded.
 *   4. Honest check: run the same greedy build on the first 60% of the history only, then score what it chose on the last
 *      40% (which it never saw) against the configured rule and "never sell" over that same window.
 *   5. A random sample of combinations, to see whether anything far better exists and how lucky the top is.
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ctx } from './context.ts';
import type { Bar } from './data/prices.ts';
import { DEFAULT_RULES, describeExit, replayRankings, series, simulate, upto, type DayRank, type ExitRule, type Rules, type Series } from './strategy.ts';

type Patch = Partial<ExitRule> & { cooldownDays?: number };
const DIMENSIONS: Array<{ name: string; options: Patch[] }> = [
  { name: 'max hold (sessions)', options: [10, 20, 30, 40, 50, 60].map((maxHoldDays) => ({ maxHoldDays })) },
  { name: 'profit target', options: [10, 20, 30, 50].map((takePct) => ({ takePct })) },
  { name: 'stop-loss', options: [5, 8, 10, 15, 20].map((stopPct) => ({ stopPct })) },
  { name: 'trailing stop', options: [8, 10, 15, 20, 25].map((trailPct) => ({ trailPct })) },
  { name: 'ATR trailing stop', options: [2, 3, 4].map((atrTrail) => ({ atrTrail })) },
  { name: 'breakeven stop', options: [5, 10, 15].map((breakevenPct) => ({ breakevenPct })) },
  { name: 'not working', options: [5, 10, 15].map((notWorkingDays) => ({ notWorkingDays })) },
  { name: 'close under SMA', options: (['sma5', 'sma10', 'ma20', 'ma50'] as const).flatMap((trend) => [1, 2].map((trendConfirm) => ({ trend, trendConfirm: trendConfirm as 1 | 2 }))) },
  { name: 'MACD', options: (['hist', 'int5', 'int10'] as const).map((macd) => ({ macd })) },
  { name: 'RSI(2) pop', options: [80, 90, 95].map((rsi2Over) => ({ rsi2Over })) },
  { name: 'down days', options: [{ downDays: 2 }] },
  { name: 'SMA3 under SMA5', options: [{ sma3x5: true }] },
  { name: 'RSI', options: (['drop70', 'over80'] as const).map((rsi) => ({ rsi })) },
  { name: 'leaves buy list', options: [{ onSignalLoss: true }] },
  { name: 're-buy cooldown', options: [0, 5, 20].map((cooldownDays) => ({ cooldownDays })) },
];
const NEVER: ExitRule = { stopPct: null, trailPct: null, takePct: null, maxHoldDays: null, trend: 'none', onSignalLoss: false, trendConfirm: 1, macd: 'none', rsi: 'none', atrTrail: null, breakevenPct: null, notWorkingDays: null, rsi2Over: null, downDays: null, sma3x5: false };

const r1 = (x: number) => Math.round(x * 10) / 10;
const applyPatch = (r: Rules, p: Patch): Rules => { const { cooldownDays, ...exit } = p; return { ...r, cooldownDays: cooldownDays ?? r.cooldownDays, exit: { ...r.exit, ...exit } }; };
const label = (r: Rules) => `${describeExit(r.exit)}${r.cooldownDays !== DEFAULT_RULES.cooldownDays ? ` · re-buy after ${r.cooldownDays}d` : ''}`;
const patchLabel = (p: Patch) => label(applyPatch({ ...DEFAULT_RULES, exit: NEVER }, p)).replace('hold (no exit)', '').replace(/^ · /, '') || 'none';

interface Score { total: number; thirds: number[]; dd: number; trades: number; win: number }

export async function runStrategyLab(ctx: Ctx, opts: { start: string; fresh?: boolean }) {
  const { days, ser, spy } = await loadReplay(ctx, opts.start, !!opts.fresh);
  const cal = spy.dates;
  const base: Rules = { ...DEFAULT_RULES, ...(ctx.cfg.picks ?? {}), entry: { ...DEFAULT_RULES.entry, ...(ctx.cfg.picks?.entry ?? {}) } } as Rules; // exits are tested with the configured entry
  const configured = base;
  const never: Rules = { ...base, cooldownDays: DEFAULT_RULES.cooldownDays, exit: NEVER };

  const scoreOn = (r: Rules, d: DayRank[]): Score => {
    const sim = simulate(d, ser, r, cal), v = sim.value, n = v.length, a = Math.floor(n / 3), b = Math.floor((2 * n) / 3);
    let peak = -Infinity, dd = 0;
    for (const x of v) { peak = Math.max(peak, x); dd = Math.max(dd, 1 - x / peak); }
    return { total: r1((v[n - 1] / 100 - 1) * 100), thirds: [v[a] / 100 - 1, v[b] / v[a] - 1, v[n - 1] / v[b] - 1].map((x) => r1(x * 100)), dd: r1(dd * 100), trades: sim.trades.length,
      win: sim.trades.length ? r1((sim.trades.filter((t) => t.ret > 0).length / sim.trades.length) * 100) : 0 };
  };
  const spyOn = (d: DayRank[]) => { const at = (x: string) => spy.close[upto(spy, x)], n = d.length, a = Math.floor(n / 3), b = Math.floor((2 * n) / 3);
    return { total: r1((at(d[n - 1].date) / at(d[0].date) - 1) * 100), thirds: [[0, a], [a, b], [b, n - 1]].map(([i, j]) => r1((at(d[j].date) / at(d[i].date) - 1) * 100)) }; };
  const better = (s: Score, cur: Score) => s.total >= cur.total + 1 && s.thirds.filter((x, i) => x > cur.thirds[i]).length >= 2;

  /** Greedy: keep the best single change that passes `better`, repeat until none does. */
  const greedy = (start: Rules, d: DayRank[], log: Array<Record<string, unknown>>) => {
    let cur = start, curS = scoreOn(cur, d);
    for (let round = 1; round <= 12; round++) {
      let best: { r: Rules; s: Score; dim: string; p: Patch } | null = null;
      const tried: Array<{ dim: string; change: string; total: number; passes: boolean }> = [];
      for (const dim of DIMENSIONS) for (const p of dim.options) {
        const r = applyPatch(cur, p);
        if (label(r) === label(cur)) continue;
        const s = scoreOn(r, d), ok = better(s, curS);
        tried.push({ dim: dim.name, change: patchLabel(p), total: s.total, passes: ok });
        if (ok && (!best || s.total > best.s.total)) best = { r, s, dim: dim.name, p };
      }
      tried.sort((a, b) => b.total - a.total);
      if (!best) { log.push({ round, kept: null, from: curS.total, bestTried: tried.slice(0, 5) }); break; }
      log.push({ round, kept: `${best.dim}: ${patchLabel(best.p)}`, from: curS.total, to: best.s.total, thirds: best.s.thirds, rejectedTop: tried.filter((t) => !t.passes).slice(0, 3) });
      cur = best.r; curS = best.s;
    }
    return { rules: cur, score: curS };
  };

  ctx.log('lab: one-at-a-time effects…');
  const neverS = scoreOn(never, days), confS = scoreOn(configured, days);
  const alone = DIMENSIONS.flatMap((dim) => dim.options.map((p) => {
    const a = scoreOn(applyPatch(never, p), days), c = scoreOn(applyPatch(configured, p), days);
    return { dim: dim.name, change: patchLabel(p), aloneTotal: a.total, aloneThirds: a.thirds, aloneHelps: better(a, neverS), withConfigured: c.total, withConfiguredHelps: better(c, confS) };
  }));

  ctx.log('lab: greedy build on the full history…');
  const fullLog: Array<Record<string, unknown>> = [];
  const full = greedy(never, days, fullLog);
  const fromConfLog: Array<Record<string, unknown>> = [];
  const fromConf = greedy(configured, days, fromConfLog);

  ctx.log('lab: honest check (choose on the first 60%, score on the last 40%)…');
  const cut = Math.floor(days.length * 0.6), train = days.slice(0, cut), test = days.slice(cut);
  const trainLog: Array<Record<string, unknown>> = [];
  const trained = greedy(never, train, trainLog);
  const holdout = { from: test[0].date, to: test.at(-1)!.date, chosenOnTrain: label(trained.rules), chosen: scoreOn(trained.rules, test), configured: scoreOn(configured, test), fullGreedy: scoreOn(full.rules, test), never: scoreOn(never, test), spy: spyOn(test) };

  ctx.log('lab: random combinations…');
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const random: Array<{ rule: string; total: number; thirds: number[]; dd: number; trades: number; train: number; test: number }> = [];
  const seen = new Set<string>();
  for (let i = 0; i < 3000; i++) {
    let r = never;
    for (const dim of DIMENSIONS) if (rnd() < 0.35) r = applyPatch(r, dim.options[Math.floor(rnd() * dim.options.length)]);
    if (seen.has(label(r))) continue;
    seen.add(label(r));
    const s = scoreOn(r, days);
    random.push({ rule: label(r), total: s.total, thirds: s.thirds, dd: s.dd, trades: s.trades, train: scoreOn(r, train).total, test: scoreOn(r, test).total });
  }
  random.sort((a, b) => b.total - a.total);
  const bestOnTrain = [...random].sort((a, b) => b.train - a.train)[0];
  const med = (xs: number[]) => { const v = [...xs].sort((a, b) => a - b); return v[Math.floor(v.length / 2)]; };

  const result = {
    generatedAt: new Date().toISOString(), start: days[0].date, end: days.at(-1)!.date, tradingDays: days.length, spy: spyOn(days),
    never: { rule: label(never), ...neverS }, configured: { rule: label(configured), ...confS },
    alone, greedy: { rule: label(full.rules), exit: full.rules.exit, cooldownDays: full.rules.cooldownDays, ...full.score, log: fullLog },
    greedyFromConfigured: { rule: label(fromConf.rules), exit: fromConf.rules.exit, cooldownDays: fromConf.rules.cooldownDays, ...fromConf.score, log: fromConfLog },
    holdout: { ...holdout, trainLog },
    random: { n: random.length, median: med(random.map((x) => x.total)), beatConfigured: random.filter((x) => x.total > confS.total).length, top: random.slice(0, 10),
      bestOnTrain: { rule: bestOnTrain.rule, train: bestOnTrain.train, test: bestOnTrain.test }, medianTest: med(random.map((x) => x.test)),
      testRankOfTop10: random.slice(0, 10).map((x) => [...random].sort((a, b) => b.test - a.test).indexOf(x) + 1) },
  };
  writeFileSync(join(ctx.cfg.dataDir, `strategy-lab-${result.generatedAt.slice(0, 10)}.json`), JSON.stringify(result, null, 2));
  ctx.db.kvSet('strategy:lab', result);
  return result;
}

/** The point-in-time replay is the slow part (minutes): cache it for 12 h. */
export async function loadReplay(ctx: Ctx, start: string, fresh: boolean): Promise<{ days: DayRank[]; ser: Map<string, Series>; spy: Series }> {
  const file = join(ctx.cfg.dataDir, `strategy-replay-v2-${start}.json`); // v2: opens + filing dates
  if (!fresh && existsSync(file) && Date.now() - statSync(file).mtimeMs < 12 * 3_600_000) {
    const j = JSON.parse(readFileSync(file, 'utf8')) as { days: DayRank[]; bars: Record<string, Bar[]>; spy: Bar[] };
    ctx.log(`lab: using cached replay (${j.days.length} days, ${Object.keys(j.bars).length} tickers)`);
    return { days: j.days, ser: new Map([...Object.entries(j.bars), ['SPY', j.spy] as const].map(([t, b]) => [t, series(b)])), spy: series(j.spy) };
  }
  const { days, series: ser, spy } = await replayRankings(ctx, start);
  writeFileSync(file, JSON.stringify({ days, bars: Object.fromEntries([...ser].map(([t, s]) => [t, s.bars])), spy: spy.bars }));
  return { days, ser, spy };
}
