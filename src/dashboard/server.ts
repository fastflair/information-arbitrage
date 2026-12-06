/**
 * Local live dashboard: GET / (page), GET /api/state (snapshot), GET /api/wallet?address=0x… (drill-down), GET /api/events (Server-Sent Events tailing the
 * shared event log). Reads SQLite only, so it works beside `run`, `serve` or cron. Binds to 127.0.0.1 by default.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import type { Ctx } from '../context.ts';
import { buildState } from './state.ts';
import { isWallet, walletDetail } from './wallet.ts';
import { tagRecentMarkets } from '../data/marketTags.ts';
import { reviewSignal } from '../data/relatedMarkets.ts';
import { researchOne, researchSome } from '../bots/fdaResearch.ts';

export function startDashboard(ctx: Ctx, port = ctx.cfg.dashboard?.port ?? 8788, host = ctx.cfg.dashboard?.host ?? '127.0.0.1') {
  const page = new URL('./index.html', import.meta.url);
  createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(await readFile(page));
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
      if (url.pathname === '/api/fda') {
        const k = (url.searchParams.get('k') ?? '').toUpperCase();
        if (!/^(K|DEN)\d{6}$/.test(k)) { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('k must be a K or DEN number'); }
        const view = await researchOne(ctx, k, url.searchParams.get('refresh') === '1');
        if (!view) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not a stored clearance from a listed company'); }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(view));
      }
      if (url.pathname === '/api/events') {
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
  }).listen(port, host, () => ctx.log(`dashboard: http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`));
  // Topic tags for the stocks/crypto panel: a few free Gamma lookups per minute, only for events not seen before.
  let tagging = false;
  const tag = async () => { if (tagging) return; tagging = true; try { await tagRecentMarkets(ctx); } catch { /* next pass */ } finally { tagging = false; } };
  void tag(); setInterval(tag, 60_000).unref();
  // FDA candidates: match stored clearances to listed companies and research two a minute in the background.
  let researching = false;
  const research = async () => { if (researching || !ctx.cfg.fda?.enabled) return; researching = true; try { await researchSome(ctx, 2); } catch { /* next pass */ } finally { researching = false; } };
  setTimeout(research, 5_000).unref(); setInterval(research, 60_000).unref();
}
