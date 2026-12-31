/**
 * The dashboard: a public, read-only site (info.stocksignal.cc, through a Cloudflare tunnel). It shows what `run` has already
 * computed and starts no work of its own: no AI research (LLM spend), and live look-ups (trade review, wallet drill-down)
 * share a small hourly budget.
 *
 * GET / (page), GET /api/state (snapshot), GET /api/open-picks (open paper positions, for followers), GET /api/wallet?address=0x…
 * (drill-down), GET /api/events (Server-Sent Events tailing the shared event log). Reads the shared SQLite file. Binds to 127.0.0.1.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import type { Ctx } from '../context.ts';
import { buildState } from './state.ts';
import { isWallet, walletDetail } from './wallet.ts';
import { reviewSignal } from '../data/relatedMarkets.ts';
import { openPicksApi } from '../bots/picks.ts';

export function startDashboard(ctx: Ctx, port = ctx.cfg.dashboard.port, host = ctx.cfg.dashboard.host) {
  const page = new URL('./index.html', import.meta.url);
  // Live look-ups share PUBLIC_LOOKUPS_PER_HOUR; at most PUBLIC_STREAMS open event streams.
  const PUBLIC_LOOKUPS_PER_HOUR = 60, PUBLIC_STREAMS = 40;
  let lookups: number[] = [], streams = 0;
  const lookupAllowed = () => { const now = Date.now(); lookups = lookups.filter((t) => now - t < 3_600_000); if (lookups.length >= PUBLIC_LOOKUPS_PER_HOUR) return false; lookups.push(now); return true; };
  createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const deny = (code: number, msg: string) => { res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); return res.end(msg); };
      if ((url.pathname === '/api/review' || url.pathname === '/api/wallet') && !lookupAllowed())
        return deny(429, 'The public page has used its live look-ups for this hour. Try again later.');
      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
        return res.end(await readFile(page, 'utf8'));
      }
      if (url.pathname === '/api/state') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(buildState(ctx)));
      }
      if (url.pathname === '/api/open-picks') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(openPicksApi(ctx)));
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
      if (url.pathname === '/api/events') {
        if (streams >= PUBLIC_STREAMS) return deny(503, 'Too many viewers right now.');
        streams++; req.on('close', () => streams--);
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
  }).listen(port, host, () => ctx.log(`dashboard (public, read-only): http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`));
}
