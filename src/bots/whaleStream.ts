/**
 * Real-time Polymarket trades from the free public RTDS WebSocket (wss://ws-live-data.polymarket.com, no key).
 * One connection carries every trade on Polymarket (~15/s), so any number of watched wallets costs nothing extra;
 * polling the same wallets would take one request per wallet per cycle.
 *
 * - Trades by watched wallets are stored and checked for consensus/conviction on that token immediately.
 * - Large BUYs by wallets with almost no history ("fresh wallets") are checked once via the data API: a new
 *   account placing a big bet on a niche market is a classic informed-trader pattern.
 */
import type { Ctx } from '../context.ts';
import type { Signal } from '../types.ts';
import { getJson } from '../lib/http.ts';
import { DATA_API, detectWhaleSignals, loadWatchlist, noiseMarket, storeTrade, whaleSignal, type WhaleTrade } from './whales.ts';
import { usLink } from '../data/polyUs.ts';

const RTDS = 'wss://ws-live-data.polymarket.com';

export interface StreamTrade { proxyWallet: string; asset: string; conditionId: string; outcome: string; side: 'BUY' | 'SELL'; size: number; price: number; timestamp: number; title: string; slug: string; eventSlug: string; transactionHash: string; name?: string; pseudonym?: string }

export const toWhaleTrade = (p: StreamTrade): WhaleTrade => ({
  tx: p.transactionHash || `${p.proxyWallet}:${p.asset}:${p.timestamp}`, tokenId: p.asset, wallet: p.proxyWallet.toLowerCase(), conditionId: p.conditionId,
  outcome: p.outcome, side: p.side, size: Number(p.size), price: Number(p.price), ts: Number(p.timestamp), title: p.title, slug: p.slug, eventSlug: p.eventSlug ?? '',
});

/** Cheap pre-filter for fresh-wallet bets (before any API call). */
export function freshCandidate(t: WhaleTrade, o: Ctx['cfg']['whales']['fresh'], excludeSlugPrefixes: string[]): boolean {
  if (!o.enabled || t.side !== 'BUY' || t.size * t.price < o.minUsd || t.price > o.maxPrice || t.price < 0.02) return false;
  return !noiseMarket(t, excludeSlugPrefixes);
}

export function startWhaleStream(ctx: Ctx, onSignals: (s: Signal[]) => Promise<void>, onTrade?: (t: WhaleTrade) => void): { stop: () => void } {
  const { cfg, db, log } = ctx;
  let watched = new Set<string>();
  const reloadWatch = () => { watched = new Set(loadWatchlist(db).map((w) => w.wallet)); };
  reloadWatch();
  const watchTimer = setInterval(reloadWatch, 10 * 60_000); // pick up watchlist refreshes without restarting

  const checked = new Map<string, number>(); // wallet → prior trade count (cache)
  const pending = new Set<string>();
  let flushTimer: NodeJS.Timeout | null = null;
  let ws: WebSocket | null = null, stopped = false, backoff = 1000, pingTimer: NodeJS.Timeout | null = null, received = 0;
  let lastMsgAt = 0, connectStartedAt = 0;
  let downSince = new Date().toISOString(); // when the current outage began ('' while connected)
  let connected = false, since = '', minuteSeen = 0, minuteWatched = 0, tradesPerMin = 0, unflushedSeen = 0, unflushedWatched = 0;
  const label = new Map<string, string>();
  const reloadLabels = () => { for (const w of loadWatchlist(db)) label.set(w.wallet, w.name || w.wallet.slice(0, 10)); };
  reloadLabels();
  // Heartbeat for the dashboard: status + trades/min, and counters flushed to SQLite every 10 s.
  const statusTimer = setInterval(() => {
    db.bump('poly:trades', unflushedSeen); db.bump('poly:watched', unflushedWatched); unflushedSeen = unflushedWatched = 0;
    db.kvSet('stream:status', { connected, since, downSince, tradesPerMin, watched: watched.size, received, at: new Date().toISOString() });
  }, 10_000);
  const minuteTimer = setInterval(() => { tradesPerMin = minuteSeen; minuteSeen = minuteWatched = 0; reloadLabels(); }, 60_000);

  const flush = () => {
    flushTimer = null;
    const tokens = new Set(pending); pending.clear();
    const sigs = detectWhaleSignals(ctx, Math.floor(Date.now() / 1000), tokens);
    if (sigs.length) void onSignals(sigs);
  };

  const inflight = new Set<string>();
  async function checkFresh(t: WhaleTrade) {
    const key = `${t.wallet}:${t.tokenId}`;
    if (inflight.has(key)) return;
    inflight.add(key);
    try { await checkFreshInner(t); } finally { inflight.delete(key); }
  }
  async function checkFreshInner(t: WhaleTrade) {
    let prior = checked.get(t.wallet);
    if (prior === undefined) {
      try {
        const j = await getJson<{ data: unknown[]; pagination?: { has_more: boolean } }>(`${DATA_API}/activity?user=${t.wallet}&limit=${cfg.whales.fresh.maxPriorTrades + 1}`, { retries: 1 });
        prior = j.pagination?.has_more ? Infinity : (j.data ?? []).length;
      } catch { return; }
      checked.set(t.wallet, prior);
      if (checked.size > 50_000) checked.clear();
    }
    if (prior > cfg.whales.fresh.maxPriorTrades) return;
    const id = `whale-f:${t.wallet}:${t.tokenId}`;
    if (db.raw.prepare("SELECT 1 FROM signals WHERE id LIKE ?").get(`${id}%`)) return;
    const g = { tokenId: t.tokenId, conditionId: t.conditionId, outcome: t.outcome, title: t.title, slug: t.slug, eventSlug: t.eventSlug, wallets: [{ wallet: t.wallet, usd: Math.round(t.size * t.price), shares: t.size, avgPrice: t.price }], usd: t.size * t.price, avgPrice: t.price, firstTs: t.ts };
    await onSignals([whaleSignal('fresh', `${id}:${t.ts}`, g, (w) => ({ name: w.slice(0, 10), rank: null }), { priorTrades: prior })]);
  }

  // Watchdog: Node's WebSocket has no handshake timeout, so a connect attempt made while the network is down (e.g. at
  // boot) can sit in CONNECTING forever without firing onclose — and reconnects only happen from onclose. Likewise a
  // half-open socket can stay OPEN while delivering nothing. Either way, abandon the socket and reconnect.
  const CONNECT_TIMEOUT = 120_000, SILENCE_TIMEOUT = 300_000;
  const watchdog = setInterval(() => {
    if (stopped || !ws) return;
    const now = Date.now();
    const stuck = ws.readyState === WebSocket.CONNECTING && now - connectStartedAt > CONNECT_TIMEOUT;
    const silent = ws.readyState === WebSocket.OPEN && now - lastMsgAt > SILENCE_TIMEOUT;
    if (!stuck && !silent) return;
    log(`whales(stream): ${stuck ? `no connection after ${CONNECT_TIMEOUT / 1000}s` : `no data for ${SILENCE_TIMEOUT / 1000}s`}, reconnecting`);
    abandon();
    connect();
  }, 10_000);

  function abandon() {
    const old = ws; ws = null; connected = false; downSince ||= new Date().toISOString();
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    if (!old) return;
    old.onopen = old.onmessage = old.onclose = old.onerror = null;
    try { old.close(); } catch { /* already closing */ }
  }

  function connect() {
    if (stopped) return;
    connectStartedAt = Date.now();
    ws = new WebSocket(RTDS);
    ws.onopen = () => {
      backoff = 1000; connected = true; since = new Date().toISOString(); downSince = ''; lastMsgAt = Date.now();
      ws!.send(JSON.stringify({ action: 'subscribe', subscriptions: [{ topic: 'activity', type: 'trades' }] }));
      pingTimer = setInterval(() => { if (ws?.readyState === WebSocket.OPEN) ws.send('PING'); }, 5000);
      log(`whales(stream): connected, watching ${watched.size} wallets + fresh-wallet bets ≥ $${cfg.whales.fresh.minUsd.toLocaleString()}`);
    };
    ws.onmessage = (e) => {
      lastMsgAt = Date.now();
      const s = String(e.data);
      if (!s.startsWith('{')) return;
      let m: { topic?: string; payload?: StreamTrade };
      try { m = JSON.parse(s); } catch { return; }
      if (m.topic !== 'activity' || !m.payload?.proxyWallet) return;
      received++; minuteSeen++; unflushedSeen++;
      const t = toWhaleTrade(m.payload);
      onTrade?.(t);
      if (watched.has(t.wallet)) {
        minuteWatched++; unflushedWatched++;
        if (t.size * t.price >= 100) db.emit('trade', { wallet: t.wallet, name: label.get(t.wallet) ?? t.wallet.slice(0, 10), side: t.side, usd: Math.round(t.size * t.price), price: t.price, outcome: t.outcome, title: t.title, url: usLink(db, t.eventSlug, t.title).url });
        if (storeTrade(db, t) && t.side === 'BUY') { pending.add(t.tokenId); flushTimer ??= setTimeout(flush, 2000); }
      } else if (freshCandidate(t, cfg.whales.fresh, cfg.whales.excludeSlugPrefixes)) void checkFresh(t);
    };
    ws.onclose = () => {
      connected = false; ws = null; downSince ||= new Date().toISOString();
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      if (stopped) return;
      log(`whales(stream): disconnected after ${received} trades, reconnecting in ${backoff / 1000}s`);
      setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 60_000);
    };
    ws.onerror = () => { /* onclose follows */ };
  }
  connect();
  return { stop: () => { stopped = true; clearInterval(watchdog); clearInterval(watchTimer); clearInterval(statusTimer); clearInterval(minuteTimer); if (pingTimer) clearInterval(pingTimer); ws?.close(); } };
}
