/** Wires the five bots together: sources → convergence → brief. */
import { loadConfig, loadSecrets } from './config.ts';
import type { Ctx } from './context.ts';
import { openDb } from './db.ts';
import { createLlm } from './lib/llm.ts';
import { createSec } from './data/sec.ts';
import { runForm4 } from './bots/form4.ts';
import { runCongress } from './bots/congress.ts';
import { refreshWatchlist, runWhales } from './bots/whales.ts';
import { startWhaleStream } from './bots/whaleStream.ts';
import { createMilitaryWatch, militaryOpts } from './bots/military.ts';
import { runDips } from './bots/dips.ts';
import { converge } from './bots/convergence.ts';
import { flushHeldAlerts, sendBriefs } from './bots/brief.ts';
import { checkHealth, maybeMorningBrief } from './bots/daily.ts';
import type { Signal } from './types.ts';

export type BotName = 'form4' | 'house' | 'senate' | 'whales' | 'dips';
export const BOTS: BotName[] = ['form4', 'house', 'senate', 'whales', 'dips'];

export function buildCtx(): Ctx {
  const cfg = loadConfig();
  const secrets = loadSecrets();
  const db = openDb(cfg.dataDir);
  const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
  return {
    cfg, secrets, db,
    llm: createLlm({ apiKey: secrets.openaiKey, model: secrets.openaiModel, db, dailyTokenBudget: cfg.llm.dailyTokenBudget, localUrl: secrets.llmBaseUrl, localModel: secrets.llmModel, localKey: secrets.llmKey }),
    sec: createSec(db, secrets.secUserAgent),
    log: (m) => { console.log(`[${stamp()}] ${m}`); try { db.emit('log', { msg: m }); } catch { /* db closed */ } },
  };
}

export function botEnabled(ctx: Ctx, bot: BotName): boolean {
  const c = ctx.cfg;
  return bot === 'form4' ? c.form4.enabled : bot === 'house' ? c.congress.house.enabled : bot === 'senate' ? c.congress.senate.enabled : bot === 'dips' ? c.dips.enabled : c.whales.enabled;
}

export function botIntervalMs(ctx: Ctx, bot: BotName): number {
  const c = ctx.cfg;
  const m = bot === 'form4' ? c.form4.intervalMinutes : bot === 'house' ? c.congress.house.intervalMinutes : bot === 'senate' ? c.congress.senate.intervalMinutes : bot === 'dips' ? c.dips.intervalMinutes : c.whales.intervalMinutes;
  return m * 60_000;
}

/** One pass of one source bot, then convergence and brief on whatever it found. */
export async function runBot(ctx: Ctx, bot: BotName): Promise<{ events: number; alerts: number }> {
  let signals: Signal[] = [];
  try {
    signals = bot === 'form4' ? await runForm4(ctx) : bot === 'whales' ? await runWhales(ctx) : bot === 'dips' ? await runDips(ctx) : await runCongress(ctx, bot);
  } catch (e) {
    ctx.log(`${bot}: poll failed: ${(e as Error).message}`);
    ctx.db.kvSet(`bot:${bot}`, { at: new Date().toISOString(), events: 0, alerts: 0, ok: false, error: (e as Error).message });
    return { events: 0, alerts: 0 };
  }
  const hits = await converge(ctx, signals);
  for (const s of signals) if (s.source === 'form4') ctx.db.markSeen('form4', String(s.data.accession)); // only once stored
  const alerts = await sendBriefs(ctx, hits);
  ctx.db.kvSet(`bot:${bot}`, { at: new Date().toISOString(), events: signals.length, alerts, ok: true });
  ctx.db.kvSet(`botok:${bot}`, { at: new Date().toISOString() });
  return { events: signals.length, alerts };
}

/**
 * How long to wait for a poll (`limitMs`) and when to give up on one that is still running (`giveUpMs`).
 * House and Senate get hours: reading a 300-page scanned PTR with the local LLM is slow but does finish.
 */
export function pollLimits(bot: BotName, everyMs: number): { limitMs: number; giveUpMs: number } {
  const limitMs = Math.max(10 * 60_000, 2 * everyMs);
  return { limitMs, giveUpMs: Math.max(bot === 'house' || bot === 'senate' ? 6 * 3_600_000 : 30 * 60_000, 3 * everyMs) };
}

/**
 * One bot's schedule. A slow poll keeps running in the background and the next ones are skipped, so polls never redo
 * each other's work or compete for the local LLM. A poll still running after `giveUpMs` is hung: it is written off and
 * polling resumes (Dec 24 2026: one hung request blocked Form 4 until a manual restart).
 */
export function pollLoop(o: { name: string; everyMs: number; limitMs: number; giveUpMs: number; run: () => Promise<unknown>; log: (m: string) => void; onFail: (error: string) => void }): () => Promise<void> {
  let current: { at: number } | null = null;
  const mins = (ms: number) => Math.round(ms / 60_000);
  const loop = async () => {
    if (current) {
      const age = Date.now() - current.at;
      if (age < o.giveUpMs) { o.log(`${o.name}: previous poll still running: skipping this one`); setTimeout(loop, o.everyMs); return; }
      o.log(`${o.name}: previous poll hung for ${mins(age)} min: giving up on it and polling again`);
    }
    const me = { at: Date.now() };
    current = me;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = o.run().finally(() => { if (current === me) current = null; }); // a written-off poll must not release its successor
    try {
      await Promise.race([run, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`poll still running after ${mins(o.limitMs)} min: left to finish in the background`)), o.limitMs); })]);
    } catch (e) {
      o.log(`${o.name}: ${(e as Error).message}`);
      try { o.onFail((e as Error).message); } catch { /* db busy */ }
    } finally {
      clearTimeout(timer);
      setTimeout(loop, o.everyMs);
    }
  };
  return loop;
}

/** Run forever: each enabled bot on its own interval (pollLoop). */
export async function runForever(ctx: Ctx): Promise<never> {
  const bots = BOTS.filter((b) => botEnabled(ctx, b));
  ctx.log(`monitor up: ${bots.map((b) => `${b}/${botIntervalMs(ctx, b) / 60_000}m`).join(', ')} · min score ${ctx.cfg.minScore} · LLM ${ctx.llm.available ? ctx.llm.model : 'off'} · Telegram ${ctx.secrets.telegramToken ? 'on' : 'off (console)'}`);
  if (ctx.cfg.whales.enabled && ctx.cfg.whales.realtime) {
    await refreshWatchlist(ctx).catch((e) => ctx.log(`whales: watchlist refresh failed: ${(e as Error).message}`));
    const deliver = async (sigs: Signal[]) => { await sendBriefs(ctx, await converge(ctx, sigs)); };
    const military = militaryOpts(ctx).enabled ? createMilitaryWatch(ctx, deliver) : null;
    startWhaleStream(ctx, deliver, military?.onTrade);
    if (military) { // the scan fills the window at start-up, then hourly catches what the stream missed
      const scan = (): Promise<unknown> => military.scan().catch((e) => ctx.log(`military: scan failed: ${(e as Error).message}`)).finally(() => setTimeout(scan, 3_600_000));
      void scan();
    }
  }
  for (const [i, b] of bots.entries()) {
    const every = botIntervalMs(ctx, b);
    const loop = pollLoop({
      name: b, everyMs: every, ...pollLimits(b, every), run: () => runBot(ctx, b), log: ctx.log,
      onFail: (error) => ctx.db.kvSet(`bot:${b}`, { at: new Date().toISOString(), events: 0, alerts: 0, ok: false, error }),
    });
    setTimeout(loop, i * 5_000); // stagger the first polls
  }
  // Health watchdog + morning brief every 10 min; held alerts (alerts.groupWindowSeconds) every 30 s.
  const startedAt = Date.now(), watched = bots.map((b) => ({ name: b, everyMs: botIntervalMs(ctx, b) }));
  const tick = async () => {
    await checkHealth(ctx, watched, startedAt).catch((e) => ctx.log(`health: ${(e as Error).message}`));
    await maybeMorningBrief(ctx).catch((e) => ctx.log(`digest: ${(e as Error).message}`));
  };
  setInterval(tick, 10 * 60_000); setTimeout(tick, 60_000);
  if ((ctx.cfg.alerts?.groupWindowSeconds ?? 0) > 0) setInterval(() => { flushHeldAlerts(ctx).catch((e) => ctx.log(`brief: ${(e as Error).message}`)); }, 30_000);
  return new Promise<never>(() => {});
}
