/**
 * Public read-only mode: requests that arrive through a Cloudflare tunnel (they carry `cf-connecting-ip`) can view
 * everything already computed, but cannot start new AI research (LLM spend), and live look-ups (trade review, wallet
 * drill-down) share a small hourly budget. Local requests (no such header) keep every feature.
 *
 * Local live dashboard: GET / (page), GET /api/state (snapshot), GET /api/wallet?address=0x… (drill-down), GET /api/events (Server-Sent Events tailing the
 * shared event log). Reads SQLite only, so it works beside `run`, `serve` or cron. Binds to 127.0.0.1 by default.
 */
import { flushTelegramOutbox } from '../lib/telegram.ts';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import type { Ctx } from '../context.ts';
import { buildState } from './state.ts';
import { isWallet, walletDetail } from './wallet.ts';
import { tagRecentMarkets } from '../data/marketTags.ts';
import { refreshDashboardMarkets } from '../data/marketStatus.ts';
import { refreshBestBets } from '../bots/bestBets.ts';
import { refreshCopyClv } from '../bots/clv.ts';
import { trackPolyBets } from '../bots/polyBets.ts';
import { researchPass } from '../bots/research.ts';
import { refreshUsIndex } from '../data/polyUs.ts';
import { reviewSignal } from '../data/relatedMarkets.ts';
import { researchOne, researchSome } from '../bots/fdaResearch.ts';
import { cachedResearch, researchStock } from '../bots/stockResearch.ts';
import type { Highlight } from '../bots/highlights.ts';

/** `publicOnly`: every request is treated as public and no background jobs run (for a second, internet-facing instance). */
export function startDashboard(ctx: Ctx, port = ctx.cfg.dashboard?.port ?? 8788, host = ctx.cfg.dashboard?.host ?? '127.0.0.1', publicOnly = false) {
  const page = new URL('./index.html', import.meta.url);
  // Public visitors: live look-ups share PUBLIC_LOOKUPS_PER_HOUR; at most PUBLIC_STREAMS open event streams.
  const PUBLIC_LOOKUPS_PER_HOUR = 60, PUBLIC_STREAMS = 40;
  let lookups: number[] = [], streams = 0;
  const lookupAllowed = () => { const now = Date.now(); lookups = lookups.filter((t) => now - t < 3_600_000); if (lookups.length >= PUBLIC_LOOKUPS_PER_HOUR) return false; lookups.push(now); return true; };
  createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const isPublic = publicOnly || !!req.headers['cf-connecting-ip'];
      const deny = (code: number, msg: string) => { res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); return res.end(msg); };
      if (isPublic && (url.pathname === '/api/review' || url.pathname === '/api/wallet') && !lookupAllowed())
        return deny(429, 'The public page has used its live look-ups for this hour. Try again later.');
      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
        const html = await readFile(page, 'utf8');
        return res.end(isPublic ? html.replace("<script>\n'use strict';", "<script>\n'use strict';\nwindow.PUBLIC_VIEW = true;") : html);
      }
      if (url.pathname === '/api/state') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(buildState(ctx)));
      }
      if (url.pathname === '/api/wallet') {
        const address = url.searchParams.get('address') ?? '';
        if (!isWallet(address)) { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('address must be a 0x wallet'); }
        const body = JSON.stringify(await walletDetail(ctx, address, url.searchParams.get('cursor') ?? undefined));
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(body);
      }
      if (url.pathname === '/api/trades') {
        const ticker = (url.searchParams.get('ticker') ?? '').toUpperCase().trim();
        if (!/^[A-Z][A-Z0-9.\-]{0,9}$/.test(ticker)) { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('ticker required'); }
        const rows = ctx.db.raw.prepare("SELECT id, source, actor, role, event_date, filed_date, usd_min, usd_max, score, side FROM signals WHERE ticker = ? AND source IN ('house', 'senate', 'form4') ORDER BY event_date DESC LIMIT 100").all(ticker);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(rows));
      }
      if (url.pathname === '/api/review') {
        const s = ctx.db.getSignal(url.searchParams.get('id') ?? '');
        if (!s || !s.ticker) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('no stock signal with that id'); }
        const body = JSON.stringify(await reviewSignal(ctx, s));
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(body);
      }
      if (url.pathname === '/api/stock') {
        const t = (url.searchParams.get('t') ?? '').toUpperCase();
        const h = ctx.db.kvGet<{ list: Highlight[] }>('highlights')?.list.find((x) => x.ticker === t);
        if (!h) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not a ranked stock'); }
        if (isPublic) { const hit = cachedResearch(ctx, t); if (!hit) return deny(403, 'Research runs on the private dashboard only.'); res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); return res.end(JSON.stringify(hit)); }
        const body = JSON.stringify(await researchStock(ctx, h, url.searchParams.get('refresh') === '1'));
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(body);
      }
      if (url.pathname === '/api/fda') {
        const k = (url.searchParams.get('k') ?? '').toUpperCase();
        if (!/^(K|DEN)\d{6}$/.test(k)) { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('k must be a K or DEN number'); }
        const view = isPublic ? ctx.db.kvGet<Awaited<ReturnType<typeof researchOne>>>(`fda:research:${k}`, 86_400_000) : await researchOne(ctx, k, url.searchParams.get('refresh') === '1');
        if (!view && isPublic) return deny(403, 'Not researched yet: new research runs on the private dashboard only.');
        if (!view) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not a stored clearance from a listed company'); }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(view));
      }
      if (url.pathname === '/api/events') {
        if (isPublic && streams >= PUBLIC_STREAMS) return deny(503, 'Too many viewers right now.');
        if (isPublic) { streams++; req.on('close', () => streams--); }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        let last = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? ctx.db.maxEventId() - 60);
        const tick = () => {
          for (const e of ctx.db.eventsAfter(last, 300)) { last = e.id; res.write(`id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); }
        };
        tick();
        const timer = setInterval(tick, 1000), ping = setInterval(() => res.write(': ping\n\n'), 15_000);
        req.on('close', () => { clearInterval(timer); clearInterval(ping); });
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not found');
    } catch (e) {
      res.writeHead(500, { 'content-type': 'text/plain' }); res.end((e as Error).message);
    }
  }).listen(port, host, () => ctx.log(`dashboard${publicOnly ? ' (public, read-only)' : ''}: http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`));
  if (publicOnly) return; // the main instance does the background work
  // Topic tags for the stocks/crypto panel: a few free Gamma lookups per minute, only for events not seen before.
  let tagging = false;
  // Then market status (open / ended / resolved), so finished Polymarket events leave the live panels.
  const tag = async () => { if (tagging) return; tagging = true; try { await tagRecentMarkets(ctx); await refreshDashboardMarkets(ctx); } catch { /* next pass */ } finally { tagging = false; } };
  void tag(); setInterval(tag, 60_000).unref();
  // Polymarket US event index (links go to polymarket.us), every 30 minutes.
  const usIndex = () => refreshUsIndex(ctx.db).catch(() => 0);
  void usIndex(); setInterval(usIndex, 30 * 60_000).unref();
  // Best Polymarket trades: skilled wallets' open positions, every 5 minutes.
  let ranking = false;
  const best = async () => { if (ranking) return; ranking = true; try { await refreshBestBets(ctx); } catch { /* next pass */ } finally { ranking = false; } };
  setTimeout(best, 10_000).unref(); setInterval(best, 5 * 60_000).unref();
  // Copy closing-line value of every watched wallet (the Best trades gate), every 6 hours.
  let scoring = false;
  const clvPass = async () => { if (scoring) return; scoring = true; try { const r = await refreshCopyClv(ctx); ctx.log(`clv: ${Object.keys(r.wallets).length} wallets scored`); await best(); } catch (e) { ctx.log(`clv: ${(e as Error).message}`); } finally { scoring = false; } };
  setTimeout(clvPass, 2 * 60_000).unref(); setInterval(clvPass, 6 * 3_600_000).unref();
  // Telegram resend queue (failed BUY / SELL / RESULT messages), every minute.
  const flush = () => flushTelegramOutbox(ctx).catch(() => undefined);
  setInterval(flush, 60_000).unref();
  // Bet tracker: BUY alerts for new Best trades, SELL / RESULT alerts for open ones, every minute (game time included).
  let tracking = false;
  const track = async () => { if (tracking) return; tracking = true; try { await trackPolyBets(ctx); } catch (e) { ctx.log(`polybets: ${(e as Error).message}`); } finally { tracking = false; } };
  setTimeout(track, 20_000).unref(); setInterval(track, 60_000).unref();
  // Research check (sportsbook odds + analyst) for Best trades, Potential bets and open bets, every 5 minutes.
  let checking = false;
  const check = async () => { if (checking) return; checking = true; try { const r = await researchPass(ctx); if (r.analyst || r.settled) ctx.log(`research: ${r.books} book checks, ${r.analyst} analyst reports, ${r.settled} settled`); } catch (e) { ctx.log(`research: ${(e as Error).message}`); } finally { checking = false; } };
  setTimeout(check, 45_000).unref(); setInterval(check, 5 * 60_000).unref();
  // FDA candidates: match stored clearances to listed companies and research two a minute in the background.
  let researching = false;
  const research = async () => { if (researching || !ctx.cfg.fda?.enabled) return; researching = true; try { await researchSome(ctx, 2); } catch { /* next pass */ } finally { researching = false; } };
  setTimeout(research, 5_000).unref(); setInterval(research, 60_000).unref();
}
