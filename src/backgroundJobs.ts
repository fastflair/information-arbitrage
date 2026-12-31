/** Work that `run` and `serve` do beside the filing bots: everything the dashboard shows that no bot produces, plus bet alerts. */
import type { Ctx } from './context.ts';
import { flushTelegramOutbox } from './lib/telegram.ts';
import { tagRecentMarkets } from './data/marketTags.ts';
import { refreshDashboardMarkets } from './data/marketStatus.ts';
import { refreshUsIndex } from './data/polyUs.ts';
import { refreshSilver } from './data/silver.ts';
import { refreshBestBets } from './bots/bestBets.ts';
import { refreshCopyClv } from './bots/clv.ts';
import { trackPolyBets } from './bots/polyBets.ts';
import { researchPass } from './bots/research.ts';

export function startBackgroundJobs(ctx: Ctx) {
  // Each background loop skips a pass while its last one is still running. A request that never settles must not
  // stop a loop for good (Dec 13: Best trades, the bet tracker and research all froze), so a pass is abandoned
  // after `limitMs` and the next one runs.
  const guarded = (name: string, limitMs: number, fn: () => Promise<unknown>, quiet = false) => {
    let busy = false;
    return async () => {
      if (busy) return;
      busy = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([fn(), new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`pass still running after ${Math.round(limitMs / 60_000)} min: abandoned`)), limitMs); })]);
      } catch (e) { if (!quiet || /abandoned/.test((e as Error).message)) ctx.log(`${name}: ${(e as Error).message}`); }
      finally { clearTimeout(timer); busy = false; }
    };
  };
  // Topic tags for the stocks/crypto panel, then market status (open / ended / resolved), so finished Polymarket events leave the live panels.
  const tag = guarded('tags', 15 * 60_000, async () => { await tagRecentMarkets(ctx); await refreshDashboardMarkets(ctx); }, true);
  void tag(); setInterval(tag, 60_000).unref();
  // Polymarket US event index (links go to polymarket.us), every 30 minutes.
  const usIndex = guarded('polyus index', 20 * 60_000, () => refreshUsIndex(ctx.db), true);
  void usIndex(); setInterval(usIndex, 30 * 60_000).unref();
  // Best Polymarket trades: skilled wallets' open positions, every 5 minutes.
  const best = guarded('best trades', 10 * 60_000, () => refreshBestBets(ctx), true);
  setTimeout(best, 10_000).unref(); setInterval(best, 5 * 60_000).unref();
  // Copy closing-line value of every watched wallet (the Best trades gate), every 6 hours.
  const clvPass = guarded('clv', 2 * 3_600_000, async () => { const r = await refreshCopyClv(ctx); ctx.log(`clv: ${Object.keys(r.wallets).length} wallets scored`); await best(); });
  setTimeout(clvPass, 2 * 60_000).unref(); setInterval(clvPass, 6 * 3_600_000).unref();
  // Telegram resend queue (failed BUY / SELL / RESULT messages), every minute.
  const flush = guarded('telegram outbox', 10 * 60_000, () => flushTelegramOutbox(ctx), true);
  setInterval(flush, 60_000).unref();
  // Bet tracker: BUY alerts for new Best trades, RESULT (and SELL) alerts for open ones, every minute (game time included).
  const track = guarded('polybets', 15 * 60_000, () => trackPolyBets(ctx));
  setTimeout(track, 20_000).unref(); setInterval(track, 60_000).unref();
  // Silver panel: each source has its own interval (spot 5 min, stocks 6-24 h).
  if (ctx.cfg.silver?.enabled !== false) {
    const silver = guarded('silver', 10 * 60_000, () => refreshSilver(ctx));
    setTimeout(silver, 5_000).unref(); setInterval(silver, 5 * 60_000).unref();
  }
  // Research check (sportsbook odds + analyst) for Best trades, Potential bets and open bets, every 5 minutes.
  const check = guarded('research', 30 * 60_000, async () => { const r = await researchPass(ctx); if (r.analyst || r.settled) ctx.log(`research: ${r.books} book checks, ${r.analyst} analyst reports, ${r.settled} settled`); });
  setTimeout(check, 45_000).unref(); setInterval(check, 5 * 60_000).unref();
}
