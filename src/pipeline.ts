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
  const alerts = await sendBriefs(ctx, hits);
  ctx.db.kvSet(`bot:${bot}`, { at: new Date().toISOString(), events: signals.length, alerts, ok: true });
  ctx.db.kvSet(`botok:${bot}`, { at: new Date().toISOString() });
  return { events: signals.length, alerts };
}

/** Run forever: each enabled bot on its own interval, never overlapping itself. */
export async function runForever(ctx: Ctx): Promise<never> {
  const bots = BOTS.filter((b) => botEnabled(ctx, b));
  ctx.log(`monitor up: ${bots.map((b) => `${b}/${botIntervalMs(ctx, b) / 60_000}m`).join(', ')} · min score ${ctx.cfg.minScore} · LLM ${ctx.llm.available ? ctx.llm.model : 'off'} · Telegram ${ctx.secrets.telegramToken ? 'on' : 'off (console)'}`);
  if (ctx.cfg.whales.enabled && ctx.cfg.whales.realtime) {
    await refreshWatchlist(ctx).catch((e) => ctx.log(`whales: watchlist refresh failed: ${(e as Error).message}`));
    startWhaleStream(ctx, async (sigs) => { await sendBriefs(ctx, await converge(ctx, sigs)); });
  }
  for (const [i, b] of bots.entries()) {
    // A poll that never settles (a request that hangs past its timeouts) must not stop the bot for good: stop waiting
    // after max(10 min, 2 × interval) and keep the schedule. The slow poll is not cancelled, so the next one is skipped
    // until it finishes: overlapping polls would each redo the same work (a 300-page House PTR read chunk by chunk by
    // the local LLM) and compete for the model.
    let busy = false;
    const loop = async () => {
      const every = botIntervalMs(ctx, b), limitMs = Math.max(10 * 60_000, 2 * every);
      if (busy) { ctx.log(`${b}: previous poll still running: skipping this one`); setTimeout(loop, every); return; }
      let timer: ReturnType<typeof setTimeout> | undefined;
      busy = true;
      const run = runBot(ctx, b).finally(() => { busy = false; });
      try {
        await Promise.race([run, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`poll still running after ${Math.round(limitMs / 60_000)} min: left to finish in the background`)), limitMs); })]);
      } catch (e) {
        ctx.log(`${b}: ${(e as Error).message}`);
        try { ctx.db.kvSet(`bot:${b}`, { at: new Date().toISOString(), events: 0, alerts: 0, ok: false, error: (e as Error).message }); } catch { /* db busy */ }
      } finally {
        clearTimeout(timer);
        setTimeout(loop, every);
      }
    };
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
