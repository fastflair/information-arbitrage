/** One JSON snapshot of everything the dashboard draws. Read-only queries over the shared SQLite file. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ctx } from '../context.ts';
import { loadWatchlist } from '../bots/whales.ts';
import { usLink } from '../data/polyUs.ts';
import { researchView } from '../bots/research.ts';
import type { MarketCategory } from '../data/marketTags.ts';
import { priceSource } from '../data/prices.ts';
import { paperSummary } from '../bots/fdaPaper.ts';
import { candidatesForState, fdaView } from '../bots/fdaResearch.ts';
import { cachedResearch } from '../bots/stockResearch.ts';
import { BOTS, botEnabled, botIntervalMs } from '../pipeline.ts';
import { picksView } from '../bots/picks.ts';
import { dipPaperView } from '../bots/dipPaper.ts';
import { polyBetsView } from '../bots/polyBets.ts';
import { cachedStatus, endedAt, outcomeWon, phaseOf } from '../data/marketStatus.ts';
import { signalUsUrl } from './wallet.ts';

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
export const family = (source: string) => (source === 'house' || source === 'senate' ? 'congress' : source);

export function buildState(ctx: Ctx) {
  const { db, cfg } = ctx;
  const q = <T>(sql: string, ...p: Array<string | number>) => db.raw.prepare(sql).all(...p) as T[];
  const day = new Date().toISOString().slice(0, 10);
  const counters = Object.fromEntries(db.counters(day).map((c) => [c.key, c.n]));
  const counters7 = Object.fromEntries(db.counters(iso(7 * 86_400_000).slice(0, 10)).map((c) => [c.key, c.n]));

  // Live signals only (backfilled history would swamp the live view; it lives in the backtest).
  const live = "COALESCE(json_extract(data, '$.backfill'), 0) = 0";
  const funnel = q<Record<string, any>>(`SELECT id, source, sector, score, alerted_at, ticker, subject, actor, role, usd_min, usd_max, price, detected_at, link, reasons, market_id, json_extract(data, '$.kind') kind, json_extract(data, '$.outcome') outcome
    FROM signals WHERE detected_at >= ? AND ${live} ORDER BY detected_at DESC LIMIT 700`, iso(7 * 86_400_000))
    .map((r) => ({ id: r.id, source: r.source, family: family(r.source), kind: r.kind, sector: r.sector ?? (r.source === 'whale' ? 'prediction markets' : 'unknown'), score: r.score ?? 0, alerted: !!r.alerted_at, ticker: r.ticker, subject: r.subject, actor: r.actor, role: r.role, usdMin: r.usd_min, usdMax: r.usd_max, price: r.price, at: r.detected_at, link: r.source === 'whale' ? signalUsUrl(ctx, r.link, r.subject) : r.link, marketId: r.market_id as string | null, outcome: r.outcome as string | null, reasons: JSON.parse(r.reasons ?? '[]') }));

  // Polymarket signals on markets that are over (past end date, or resolved) leave the live views for the history panel.
  const nowMs = Date.now();
  const allSignals = funnel.map((s) => {
    if (s.source !== 'whale') return s;
    const st = cachedStatus(ctx, s.marketId);
    return { ...s, phase: phaseOf(st, nowMs), endDate: endedAt(st), won: outcomeWon(st, s.outcome) };
  });
  const liveSignals = allSignals.filter((s) => !('phase' in s) || s.phase === 'live');
  const completed = allSignals.filter((s) => 'phase' in s && s.phase !== 'live')
    .sort((a: any, b: any) => (b.endDate ?? '').localeCompare(a.endDate ?? '')).slice(0, 300);

  const since24 = iso(86_400_000);
  const last24 = allSignals.filter((s) => s.at >= since24);
  // 48 half-hour buckets, stacked by family.
  const t0 = Math.floor((Date.now() - 86_400_000) / 1_800_000) * 1_800_000;
  const timeline = Array.from({ length: 49 }, (_, i) => ({ t: new Date(t0 + i * 1_800_000).toISOString(), form4: 0, congress: 0, whale: 0, dip: 0, alerts: 0 }));
  for (const s of last24) {
    const b = timeline[Math.floor((Date.parse(s.at) - t0) / 1_800_000)];
    if (b && s.family in b) { (b as any)[s.family]++; if (s.alerted) b.alerts++; }
  }
  // Sector × hour heatmap (24 hourly columns).
  const h0 = Math.floor((Date.now() - 23 * 3_600_000) / 3_600_000) * 3_600_000;
  const sectors = [...new Set(last24.map((s) => s.sector))].sort();
  const heat = sectors.map((sector) => ({ sector, cells: Array.from({ length: 24 }, (_, i) => last24.filter((s) => s.sector === sector && Date.parse(s.at) >= h0 + i * 3_600_000 && Date.parse(s.at) < h0 + (i + 1) * 3_600_000).length) }));

  const stream = db.kvGet<Record<string, unknown>>('stream:status', 60_000);
  const bots = BOTS.map((b) => ({ bot: b, enabled: botEnabled(ctx, b), everyMin: botIntervalMs(ctx, b) / 60_000, last: db.kvGet<Record<string, unknown>>(`bot:${b}`) }));
  bots.push({ bot: 'stream' as any, enabled: cfg.whales.enabled && cfg.whales.realtime, everyMin: 0, last: stream ? { at: stream.at, ok: !!stream.connected, events: stream.tradesPerMin, alerts: 0 } : null });

  const noise = {
    form4: { scanned: counters['form4:scanned'] ?? 0, kept: counters['form4:kept'] ?? 0, drops: Object.entries(counters).filter(([k]) => k.startsWith('form4:drop:')).map(([k, n]) => ({ reason: k.slice(11), n })).sort((a, b) => b.n - a.n) },
    house: { ptrs: counters['house:ptrs'] ?? 0, transactions: counters['house:transactions'] ?? 0, kept: counters['house:kept'] ?? 0 },
    poly: { trades: counters['poly:trades'] ?? 0, watched: counters['poly:watched'] ?? 0 },
    week: { form4Scanned: counters7['form4:scanned'] ?? 0, form4Kept: counters7['form4:kept'] ?? 0, polyTrades: counters7['poly:trades'] ?? 0 },
  };

  const whaleTrades = q<Record<string, any>>(`SELECT w.wallet, COALESCE(l.name, substr(w.wallet, 1, 10)) name, w.side, ROUND(w.size * w.price) usd, w.price, w.outcome, w.title, w.ts, w.event_slug, w.slug FROM whale_trades w LEFT JOIN watchlist l ON l.wallet = w.wallet WHERE w.ts >= ? ORDER BY w.ts DESC LIMIT 25`, Math.floor(Date.now() / 1000) - 3600)
    .map(({ event_slug, slug, ...t }) => ({ ...t, url: usLink(db, event_slug || slug, t.title).url }));
  const watchlist = loadWatchlist(db);
  const names = new Map(watchlist.map((w) => [w.wallet, w.name || w.wallet.slice(0, 10)]));

  // Whale bets on stock, crypto and macro markets (topics from Polymarket's event tags), last 7 days, per outcome.
  const tagOf = new Map<string, { category: MarketCategory; shortTerm?: boolean }>();
  for (const r of q<{ key: string; value: string }>("SELECT key, value FROM kv WHERE key LIKE 'mtag:%'")) tagOf.set(r.key.slice(5), JSON.parse(r.value));
  const finRows = q<Record<string, any>>(`SELECT wallet, token_id, condition_id, event_slug, slug, title, outcome, side, size, price, ts FROM whale_trades WHERE ts >= ? AND event_slug <> '' ORDER BY ts DESC`, Math.floor(Date.now() / 1000) - 7 * 86_400);
  const groups = new Map<string, any>();
  for (const t of finRows) {
    const tag = tagOf.get(t.event_slug);
    if (!tag || tag.category === 'other' || tag.shortTerm) continue;
    if (phaseOf(cachedStatus(ctx, t.condition_id), nowMs) !== 'live') continue; // market is over
    const g = groups.get(t.token_id) ?? { tokenId: t.token_id, category: tag.category, title: t.title, outcome: t.outcome, url: usLink(db, t.event_slug, t.title).url, buyUsd: 0, sellUsd: 0, buyShares: 0, wallets: new Set<string>(), lastTs: 0, trades: [] as any[] };
    const usdv = t.size * t.price;
    if (t.side === 'BUY') { g.buyUsd += usdv; g.buyShares += t.size; } else g.sellUsd += usdv;
    g.wallets.add(t.wallet); g.lastTs = Math.max(g.lastTs, t.ts);
    if (g.trades.length < 12) g.trades.push({ wallet: t.wallet, name: names.get(t.wallet) ?? t.wallet.slice(0, 10), side: t.side, usd: Math.round(usdv), price: t.price, ts: t.ts });
    groups.set(t.token_id, g);
  }
  const finMarkets = [...groups.values()].map((g) => ({ ...g, buyUsd: Math.round(g.buyUsd), sellUsd: Math.round(g.sellUsd), net: Math.round(g.buyUsd - g.sellUsd), avgBuy: g.buyShares ? Math.round((g.buyUsd / g.buyShares) * 1000) / 1000 : null, wallets: g.wallets.size, buyShares: undefined }))
    .sort((a, b) => b.lastTs - a.lastTs).slice(0, 60);
  const finTagged = [...tagOf.values()].length;

  // FDA early signals (last 45 days, live only) + paper-trading results.
  const fdaSignals = q<Record<string, any>>("SELECT id, ticker, actor, subject, score, alerted_at, detected_at, link, reasons, data FROM signals WHERE source = 'fda' AND detected_at >= ? ORDER BY detected_at DESC LIMIT 60", iso(45 * 86_400_000))
    .map((r) => fdaView({ id: r.id, ticker: r.ticker, actor: r.actor, subject: r.subject, link: r.link, detectedAt: r.detected_at, data: JSON.parse(r.data ?? '{}') }, r.score ?? 0, JSON.parse(r.reasons ?? '[]'), !!r.alerted_at));
  const fdaSeen = q<{ n: number; base: number; lastSeen: string | null }>('SELECT COUNT(*) n, SUM(baseline) base, MAX(CASE WHEN baseline = 0 THEN first_seen END) lastSeen FROM fda_seen')[0];
  const fda = { signals: fdaSignals, candidates: candidatesForState(ctx), paper: paperSummary(ctx), seen: fdaSeen, fileModified: db.kvGet<string>('fda:lastModified'), enabled: cfg.fda?.enabled ?? false,
    rules: cfg.fda ? { stopPct: cfg.fda.paper.stopPct, targetPct: cfg.fda.paper.targetPct, maxHoldDays: cfg.fda.paper.maxHoldDays, confirmPct: cfg.fda.paper.confirmPct, benchmark: cfg.fda.paper.benchmark, costBps: cfg.fda.paper.costBps } : null };

  let backtest: unknown = null;
  if (existsSync(cfg.dataDir)) {
    const f = readdirSync(cfg.dataDir).filter((x) => /^backtest-.*\.json$/.test(x)).sort().at(-1);
    if (f) backtest = JSON.parse(readFileSync(join(cfg.dataDir, f), 'utf8'));
  }
  const history = q<{ n: number; buys: number; tickers: number }>(`SELECT COUNT(*) n, SUM(side = 'buy') buys, COUNT(DISTINCT ticker) tickers FROM signals WHERE json_extract(data, '$.backfill') = 1`)[0];

  return {
    now: new Date().toISOString(),
    minScore: cfg.minScore,
    whaleMinScore: cfg.whales.minScore ?? cfg.minScore,
    whaleActivity: { minTrades: cfg.whales.minRecentTrades ?? 0, days: cfg.whales.recentTradeDays ?? 30 },
    header: {
      scanned24: (counters['form4:scanned'] ?? 0) + (counters['house:transactions'] ?? 0),
      signals24: last24.length, scored80: last24.filter((s) => !s.reasons.some((r: string) => r.startsWith('+0 not alerted')) && s.score >= (s.source === 'whale' ? cfg.whales.minScore ?? cfg.minScore : cfg.minScore)).length, alerts24: last24.filter((s) => s.alerted).length,
      polyTrades: noise.poly.trades, watched: watchlist.length, llmTokens: ctx.llm.local ? db.localTokensToday() : db.tokensToday(), llmOpenaiTokens: ctx.llm.local ? db.tokensToday() : 0, llmModel: ctx.llm.model,
      stream, telegram: !!(ctx.secrets.telegramToken && ctx.secrets.telegramChatId), sec: !!ctx.secrets.secUserAgent,
    },
    funnel: liveSignals, timeline, heat, noise, bots,
    congress: funnel.filter((s) => s.family === 'congress').slice(0, 14),
    dips: funnel.filter((s) => s.source === 'dip').slice(0, 10),
    highlights: (() => { const h = db.kvGet<{ list: Array<{ ticker: string }> }>('highlights'); return h ? { ...h, list: h.list.map((x) => ({ ...x, research: cachedResearch(ctx, x.ticker) })) } : null; })(),
    finance: { markets: finMarkets, taggedEvents: finTagged },
    fda,
    polyCompleted: completed,
    polyBets: polyBetsView(ctx),
    polyResearch: (() => {
      const b = db.kvGet<{ list: Array<{ tokenId: string; price: number }>; watch?: { list: Array<{ tokenId: string; price: number }> } }>('polybest');
      const open = (db.raw.prepare("SELECT token_id, entry FROM poly_bets WHERE status = 'open'").all() as Array<{ token_id: string; entry: number }>).map((r) => ({ tokenId: r.token_id, price: r.entry }));
      try { return researchView(ctx, [...(b?.list ?? []), ...(b?.watch?.list ?? []), ...open]); } catch { return null; }
    })(),
    polyBetSkips: db.kvGet<Record<string, { why: string; at: string }>>('polybets:skips') ?? {},
    polyBest: (() => { const b = db.kvGet<{ list: Array<{ slug: string; title: string }>; watch?: { list: Array<{ slug: string; title: string }> } }>('polybest'); const u = <T extends { slug: string; title: string }>(x: T) => ({ ...x, url: usLink(db, x.slug, x.title).url });
      return b ? { ...b, list: b.list.map(u), watch: b.watch ? { ...b.watch, list: b.watch.list.map(u) } : null } : null; })(),
    whales: { signals: liveSignals.filter((s) => s.source === 'whale').slice(0, 10), trades: whaleTrades, watchlist: watchlist.slice(0, 40).map((w) => ({ wallet: w.wallet, name: w.name, rank: w.rank, tags: w.tags, pnl: w.pnl, winRate: w.stats?.winRate ?? null, edge: w.stats?.edge ?? null, resolved: w.stats?.closed ?? null, expected: w.stats?.expectedWinRate ?? w.stats?.avgEntry ?? null, z: w.stats?.z ?? null, qualified: (w.stats as { qualified?: boolean } | null)?.qualified ?? false, edgeLow: w.stats?.edgeLow ?? null, recentTrades: w.recentTrades ?? null })) },
    alerts: db.lastEvents('alert', 8),
    log: db.lastEvents('log', 40),
    history, backtest,
    picks: picksView(ctx),
    dipPaper: dipPaperView(ctx),
    trackRecord: db.kvGet('trackrecord'),
    health: db.kvGet<{ issues: unknown[] }>('health:issues')?.issues ?? [],
    costs: [
      { feed: 'SEC EDGAR (Form 4)', cost: 0 }, { feed: 'House Clerk PTRs', cost: 0 }, { feed: 'Senate eFD', cost: 0 },
      { feed: 'Polymarket stream + API', cost: 0 }, { feed: priceSource() === 'alpaca' ? 'Alpaca stock prices' : 'Yahoo daily prices', cost: 0 }, { feed: 'congress-legislators', cost: 0 }, { feed: 'FDA 510(k) / De Novo file', cost: 0 },
    ],
  };
}
