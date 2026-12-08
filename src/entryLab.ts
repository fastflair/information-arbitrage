/**
 * ENTRY LAB — when to buy a Buy candidate, kept only if it adds profit. Same method as the exit lab (`strategy lab`):
 * one-at-a-time effects, a greedy keep-if-it-helps build (≥ 1 point more total AND better in 2 of 3 periods), a rule built
 * on the first 60% and scored on the unseen 40%, and random combinations. The exit stays the configured rule.
 *
 * Baseline = buy at the NEXT session's open. Buying at the close of the day the filing appears is not tradable when the
 * filing came after the bell (many Form 4s land in the evening) and filed dates carry no time, so it is shown only as an
 * optimistic reference. Every entry is on or after the day the filing is public.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ctx } from './context.ts';
import { DEFAULT_RULES, describeEntry, describeExit, simulate, upto, type DayRank, type EntryRule, type ExitRule, type Rules } from './strategy.ts';
import { loadReplay } from './strategyLab.ts';

type Patch = Partial<EntryRule>;
const DIMENSIONS: Array<{ name: string; options: Patch[] }> = [
  { name: 'fill', options: [{ timing: 'nextClose' }] },
  { name: 'wait on the list', options: [1, 2, 3, 5, 10].map((delay) => ({ delay })) },
  { name: 'entry window', options: [0, 1, 2, 5].map((window) => ({ window })) },
  { name: 'fresh filing', options: [0, 1, 2, 3, 5, 10, 20].map((maxAge) => ({ maxAge })) },
  { name: 'pullback', options: [2, 4, 6, 10].map((pullbackPct) => ({ pullbackPct })) },
  { name: 'no chasing', options: [0, 3, 5, 10, 20].map((maxChasePct) => ({ maxChasePct })) },
  { name: 'confirmation', options: (['upDay', 'downDay', 'aboveSma5', 'belowSma5', 'aboveSma20', 'rsiUnder50', 'rsiOver50', 'macdUp'] as const).map((confirm) => ({ confirm })) },
  { name: 'top ranked only', options: [1, 3, 5, 10].map((topN) => ({ topN })) },
  { name: 'min rank score', options: [60, 70, 80, 90].map((minScore) => ({ minScore })) },
];
const r1 = (x: number) => Math.round(x * 10) / 10;
const apply = (r: Rules, p: Patch): Rules => ({ ...r, entry: { ...r.entry, ...p } });
const label = (r: Rules) => describeEntry(r.entry);
const patchLabel = (p: Patch) => describeEntry({ minScore: 0, timing: 'nextOpen', ...p }).replace(/ ?·? ?buy at next open$/, '') || describeEntry({ minScore: 0, ...p });
interface Score { total: number; thirds: number[]; dd: number; trades: number; win: number }

export async function runEntryLab(ctx: Ctx, opts: { start: string; fresh?: boolean }) {
  const { days, ser, spy } = await loadReplay(ctx, opts.start, !!opts.fresh);
  const cal = spy.dates;
  const cfgRules = { ...DEFAULT_RULES, ...(ctx.cfg.picks ?? {}), exit: { ...DEFAULT_RULES.exit, ...(ctx.cfg.picks?.exit ?? {}) } } as Rules;
  const sameDay: Rules = { ...cfgRules, entry: { minScore: 0, timing: 'close' } };
  const base: Rules = { ...cfgRules, entry: { minScore: 0, timing: 'nextOpen' } };

  const scoreOn = (r: Rules, d: DayRank[]): Score => {
    const sim = simulate(d, ser, r, cal), v = sim.value, n = v.length, a = Math.floor(n / 3), b = Math.floor((2 * n) / 3);
    let peak = -Infinity, dd = 0;
    for (const x of v) { peak = Math.max(peak, x); dd = Math.max(dd, 1 - x / peak); }
    return { total: r1((v[n - 1] / 100 - 1) * 100), thirds: [v[a] / 100 - 1, v[b] / v[a] - 1, v[n - 1] / v[b] - 1].map((x) => r1(x * 100)), dd: r1(dd * 100), trades: sim.trades.length,
      win: sim.trades.length ? r1((sim.trades.filter((t) => t.ret > 0).length / sim.trades.length) * 100) : 0 };
  };
  const spyOn = (d: DayRank[]) => { const at = (x: string) => spy.close[upto(spy, x)]; return r1((at(d.at(-1)!.date) / at(d[0].date) - 1) * 100); };
  const better = (s: Score, cur: Score) => s.total >= cur.total + 1 && s.thirds.filter((x, i) => x > cur.thirds[i]).length >= 2 && s.trades >= 30;

  const greedy = (start: Rules, d: DayRank[], log: Array<Record<string, unknown>>) => {
    let cur = start, curS = scoreOn(cur, d);
    for (let round = 1; round <= 10; round++) {
      let best: { r: Rules; s: Score; dim: string; p: Patch } | null = null;
      const tried: Array<{ change: string; total: number }> = [];
      for (const dim of DIMENSIONS) for (const p of dim.options) {
        const r = apply(cur, p);
        if (label(r) === label(cur)) continue;
        const s = scoreOn(r, d);
        tried.push({ change: `${dim.name}: ${patchLabel(p)}`, total: s.total });
        if (better(s, curS) && (!best || s.total > best.s.total)) best = { r, s, dim: dim.name, p };
      }
      tried.sort((a, b) => b.total - a.total);
      if (!best) { log.push({ round, kept: null, bestTried: tried.slice(0, 4) }); break; }
      log.push({ round, kept: `${best.dim}: ${patchLabel(best.p)}`, from: curS.total, to: best.s.total, thirds: best.s.thirds });
      cur = best.r; curS = best.s;
    }
    return { rules: cur, score: curS };
  };

  ctx.log('entry lab: one-at-a-time effects…');
  const baseS = scoreOn(base, days), sameS = scoreOn(sameDay, days);
  const alone = DIMENSIONS.flatMap((dim) => dim.options.map((p) => { const s = scoreOn(apply(base, p), days); return { dim: dim.name, change: patchLabel(p), ...s, helps: better(s, baseS) }; }));

  ctx.log('entry lab: greedy build…');
  const log: Array<Record<string, unknown>> = [];
  const g = greedy(base, days, log);

  ctx.log('entry lab: honest check…');
  const cut = Math.floor(days.length * 0.6), train = days.slice(0, cut), test = days.slice(cut);
  const trainLog: Array<Record<string, unknown>> = [];
  const t = greedy(base, train, trainLog);
  const holdout = { from: test[0].date, to: test.at(-1)!.date, chosenOnTrain: label(t.rules), trainLog, chosen: scoreOn(t.rules, test), fullGreedy: scoreOn(g.rules, test), baseline: scoreOn(base, test), sameDay: scoreOn(sameDay, test), spy: spyOn(test) };

  // Does the winning entry still help under other exits? (An entry edge that only exists with one exit is fragile.)
  const exits: Array<[string, Partial<ExitRule>]> = [['never sell', { trailPct: null, maxHoldDays: null }], ['max 20 sessions only', { trailPct: null }], ['max 60 sessions', { maxHoldDays: 60 }]];
  const otherExits = exits.map(([name, x]) => { const ex = { ...base.exit, ...x }; return { exit: name, baseline: scoreOn({ ...base, exit: ex }, days).total, greedy: scoreOn({ ...g.rules, exit: ex }, days).total }; });

  ctx.log('entry lab: random combinations…');
  let seed = 777;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const seen = new Set<string>(), random: Array<{ rule: string; total: number; train: number; test: number; trades: number }> = [];
  for (let i = 0; i < 2500; i++) {
    let r = base;
    for (const dim of DIMENSIONS) if (rnd() < 0.3) r = apply(r, dim.options[Math.floor(rnd() * dim.options.length)]);
    if (seen.has(label(r))) continue;
    seen.add(label(r));
    const s = scoreOn(r, days);
    if (s.trades < 30) continue;
    random.push({ rule: label(r), total: s.total, trades: s.trades, train: scoreOn(r, train).total, test: scoreOn(r, test).total });
  }
  random.sort((a, b) => b.total - a.total);
  const med = (xs: number[]) => { const v = [...xs].sort((a, b) => a - b); return v[Math.floor(v.length / 2)]; };
  const byTest = [...random].sort((a, b) => b.test - a.test), bestTrain = [...random].sort((a, b) => b.train - a.train)[0];

  const result = {
    generatedAt: new Date().toISOString(), start: days[0].date, end: days.at(-1)!.date, tradingDays: days.length, exit: describeExit(base.exit), spy: spyOn(days),
    sameDayClose: { rule: label(sameDay), ...sameS }, baseline: { rule: label(base), ...baseS }, alone,
    greedy: { rule: label(g.rules), entry: g.rules.entry, ...g.score, log }, holdout, otherExits,
    random: { n: random.length, median: med(random.map((x) => x.total)), beatBaseline: random.filter((x) => x.total > baseS.total).length, medianTest: med(random.map((x) => x.test)),
      top: random.slice(0, 10).map((x) => ({ ...x, testRank: byTest.indexOf(x) + 1 })), bestOnTrain: bestTrain },
  };
  writeFileSync(join(ctx.cfg.dataDir, `entry-lab-${result.generatedAt.slice(0, 10)}.json`), JSON.stringify(result, null, 2));
  ctx.db.kvSet('strategy:entrylab', result);
  return result;
}
