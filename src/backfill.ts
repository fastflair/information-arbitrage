/**
 * Load historical House PTRs (whole years) so the backtest has a sample and the dip watcher has history.
 * Backfilled events are scored but never alerted. Cost: ~2–8K gpt-6-luna tokens per PTR (~500 PTRs per year).
 */
import type { Ctx } from './context.ts';
import { createLlm } from './lib/llm.ts';
import { houseIndex, readHousePtr } from './bots/congress.ts';
import { loadMembers, type Member } from './data/committees.ts';
import { scoreSignal } from './bots/convergence.ts';

export async function backfillHouse(ctx0: Ctx, years: number[], opts: { limit: number; concurrency: number; budget?: number }): Promise<void> {
  const ctx: Ctx = opts.budget ? { ...ctx0, llm: createLlm({ apiKey: ctx0.secrets.openaiKey, model: ctx0.secrets.openaiModel, db: ctx0.db, dailyTokenBudget: opts.budget }) } : ctx0;
  const { db, log } = ctx;
  if (!ctx.llm.available) throw new Error('OPENAI_API_KEY is not set.');
  const members = await loadMembers(db).catch(() => [] as Member[]);
  const todo = (await Promise.all(years.map(houseIndex))).flat().filter((f) => !db.isSeen('house-read', f.docId)).slice(0, opts.limit);
  const tokens0 = db.tokensToday();
  log(`backfill: ${todo.length} House PTRs to read (${years.join(', ')}), concurrency ${opts.concurrency}`);
  let done = 0, trades = 0, failed = 0, stop = false;
  const worker = async () => {
    while (todo.length && !stop) {
      const f = todo.shift()!;
      try {
        const sigs = (await readHousePtr(ctx, f, members)) ?? [];
        for (const s of sigs) {
          s.detectedAt = `${s.filedDate}T12:00:00.000Z`; // as if seen on the day it was published
          s.data.backfill = true;
          if (s.ticker && !s.sector) s.sector = await ctx.sec.sectorForTicker(s.ticker).catch(() => null);
          if (!db.addSignal(s)) continue;
          const related = db.tickerBuys(s.ticker!, new Date(Date.parse(s.filedDate) - 30 * 86_400_000).toISOString()).filter((x) => x.id !== s.id && x.filedDate <= s.filedDate);
          const { score, reasons } = scoreSignal(s, { related, prioritySectors: ctx.cfg.prioritySectors, clusterDays: ctx.cfg.form4.clusterDays });
          db.setScore(s.id, score, reasons);
          db.markAlerted(s.id); // history: never alert
          trades++;
        }
      } catch (e) {
        failed++;
        log(`backfill: ${f.docId} failed: ${(e as Error).message}`);
        if (/budget/.test((e as Error).message)) stop = true;
      }
      if (++done % 25 === 0) log(`backfill: ${done} read, ${trades} trades, ${failed} failed, ${db.tokensToday() - tokens0} tokens`);
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency }, worker));
  log(`backfill done: ${done} PTRs, ${trades} qualifying trades stored, ${failed} failed, ${db.tokensToday() - tokens0} LLM tokens`);
}
