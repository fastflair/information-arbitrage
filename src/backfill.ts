/**
 * Load historical House PTRs (whole years) so the backtest has a sample and the dip watcher has history.
 * Backfilled events are scored but never alerted. PDFs are read by the rule-based parser (the LLM only for layouts it
 * cannot read). `reread` reads filings already read once more (e.g. by the old LLM reader) and stores only trades not
 * already stored for that filing: matched on date, side, amount and ticker (the filed or the corrected one), as many
 * times as each occurs, since the new parser numbers rows differently.
 */
import type { Ctx } from './context.ts';
import type { Signal } from './types.ts';
import { createLlm } from './lib/llm.ts';
import { houseIndex, readHousePtr } from './bots/congress.ts';
import { loadMembers, type Member } from './data/committees.ts';
import { scoreSignal } from './bots/convergence.ts';
import { form4Rejects, form4Signal, parseForm4 } from './bots/form4.ts';
import { getText } from './lib/http.ts';

/** Pure: a stored-trade key for matching re-read rows to trades already stored for the same filing. */
export const tradeKey = (docId: string, date: string, side: string, amount: string, ticker: string) =>
  `${docId}|${date}|${side}|${amount.replace(/\s+/g, ' ').replace(/\s*-\s*/, ' - ').trim()}|${ticker.toUpperCase().replace(/[.\-]/g, '')}`;

export async function backfillHouse(ctx0: Ctx, years: number[], opts: { limit: number; concurrency: number; budget?: number; reread?: boolean }): Promise<void> {
  const ctx: Ctx = opts.budget ? { ...ctx0, llm: createLlm({ apiKey: ctx0.secrets.openaiKey, model: ctx0.secrets.openaiModel, db: ctx0.db, dailyTokenBudget: opts.budget, localUrl: ctx0.secrets.llmBaseUrl, localModel: ctx0.secrets.llmModel, localKey: ctx0.secrets.llmKey }) } : ctx0;
  const { db, log } = ctx;
  const members = await loadMembers(db).catch(() => [] as Member[]);
  const todo = (await Promise.all(years.map(houseIndex))).flat().filter((f) => opts.reread || !db.isSeen('house-read', f.docId)).slice(0, opts.limit);
  // Trades already stored, counted per key (re-read mode skips that many matching rows of the same filing).
  const stored = new Map<string, number>();
  if (opts.reread) for (const r of db.raw.prepare("SELECT ticker, side, event_date, json_extract(data, '$.docId') doc, json_extract(data, '$.amount') amount FROM signals WHERE source = 'house'").all() as Array<Record<string, string>>)
    stored.set(tradeKey(r.doc, r.event_date, r.side, r.amount ?? '', r.ticker), (stored.get(tradeKey(r.doc, r.event_date, r.side, r.amount ?? '', r.ticker)) ?? 0) + 1);
  const already = (s: Signal) => {
    for (const t of new Set([s.ticker!, String(s.data.filedTicker ?? s.ticker)])) {
      const k = tradeKey(String(s.data.docId), s.eventDate, s.side, String(s.data.amount ?? ''), t), n = stored.get(k) ?? 0;
      if (n > 0) { stored.set(k, n - 1); return true; }
    }
    return false;
  };
  const tokens0 = db.tokensToday();
  log(`backfill: ${todo.length} House PTRs to read (${years.join(', ')}), concurrency ${opts.concurrency}`);
  let done = 0, trades = 0, failed = 0, stop = false;
  const worker = async () => {
    while (todo.length && !stop) {
      const f = todo.shift()!;
      try {
        const sigs = (await readHousePtr(ctx, f, members)) ?? [];
        for (const s of sigs) {
          if (opts.reread && already(s)) continue;
          if (opts.reread) s.id = `${s.id}:r`; // the new parser's row numbers can collide with the old reader's ids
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

/** Pure: the Form 4 filings in one EDGAR daily form index (`form.YYYYMMDD.idx`), one per accession. */
export function parseFormIndex(idx: string): Array<{ accession: string; cik: string; date: string; path: string }> {
  const out = new Map<string, { accession: string; cik: string; date: string; path: string }>();
  for (const line of idx.split('\n')) {
    const m = /^4\s+.*?\s(\d+)\s+(\d{8})\s+(edgar\/data\/\d+\/(\d{10}-\d{2}-\d{6})\.txt)/.exec(line);
    if (m) out.set(m[4], { accession: m[4], cik: m[1], date: `${m[2].slice(0, 4)}-${m[2].slice(4, 6)}-${m[2].slice(6)}`, path: m[3] });
  }
  return [...out.values()];
}

/**
 * Form 4 history: every Form 4 filed in the last `days`, newest day first, through the same filters as the live bot.
 * Kept buys are stored as backfill (scored, never alerted). Resumable: filings already read are skipped.
 * About 1,000 Form 4s a day at ~4 requests a second: ~4–5 minutes per day of history.
 */
export async function backfillForm4(ctx: Ctx, days: number): Promise<void> {
  const { db, sec, log, cfg } = ctx;
  if (!sec.enabled) throw new Error('SEC_USER_AGENT is not set (SEC blocks undeclared tools).');
  const ua = { userAgent: sec.userAgent, retries: 2 };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let read = 0, kept = 0;
  for (let d = 0; d <= days; d++) {
    const day = new Date(Date.now() - d * 86_400_000);
    const dow = day.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const ymd = day.toISOString().slice(0, 10).replace(/-/g, '');
    let list: ReturnType<typeof parseFormIndex>;
    try { list = parseFormIndex(await getText(`https://www.sec.gov/Archives/edgar/daily-index/${ymd.slice(0, 4)}/QTR${Math.floor((day.getUTCMonth()) / 3) + 1}/form.${ymd}.idx`, ua)); }
    catch { continue; } // holiday, or not published yet
    const todo = list.filter((f) => !db.isSeen('form4', f.accession));
    let dayKept = 0;
    for (const f of todo) {
      try {
        const txt = await getText(`https://www.sec.gov/Archives/${f.path}`, ua);
        await sleep(100); // ~4 req/s, leaving room for the live service under SEC's 10/s
        const xml = /<XML>([\s\S]*?)<\/XML>/i.exec(txt)?.[1] ?? '';
        const p = xml ? parseForm4(xml) : null;
        read++;
        if (p && !form4Rejects(p, cfg.form4).length) {
          const indexUrl = `https://www.sec.gov/Archives/edgar/data/${f.cik}/${f.accession.replace(/-/g, '')}/${f.accession}-index.htm`;
          const s = form4Signal(p, f.accession, indexUrl, f.date, await sec.sectorForCik(p.issuerCik).catch(() => null));
          s.detectedAt = `${f.date}T12:00:00.000Z`;
          s.data.backfill = true;
          if (db.addSignal(s)) {
            const related = db.tickerBuys(s.ticker!, new Date(Date.parse(s.filedDate) - 30 * 86_400_000).toISOString()).filter((x) => x.id !== s.id && x.filedDate <= s.filedDate);
            const { score, reasons } = scoreSignal(s, { related, prioritySectors: cfg.prioritySectors, clusterDays: cfg.form4.clusterDays });
            db.setScore(s.id, score, reasons);
            db.markAlerted(s.id); // history: never alert
            kept++; dayKept++;
          }
        }
        db.markSeen('form4', f.accession);
      } catch (e) { log(`form4 backfill: ${f.accession} failed: ${(e as Error).message}`); }
    }
    log(`form4 backfill: ${ymd} · ${list.length} Form 4s (${todo.length} unread) · ${dayKept} open-market buys kept · total ${read} read, ${kept} kept`);
  }
  log(`form4 backfill done: ${read} filings read, ${kept} open-market buys stored`);
}
