/**
 * Bot 5 — BRIEF. Five clean lines per 80+ alert: who & role, exact size, entry vs current price,
 * the cluster/committee/whale signal, and the official filing link. Telegram if configured, else console.
 */
import type { Ctx } from '../context.ts';
import type { Scored } from '../types.ts';
import { closeOn, currentPrice } from '../data/prices.ts';
import { getJson } from '../lib/http.ts';
import { sendTelegram, telegramOn } from '../lib/telegram.ts';
import { comEventSlug, usLink } from '../data/polyUs.ts';

const usd = (n: number) => (n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${Math.round(n / 1e3)}K` : `$${Math.round(n)}`);
const pct = (a: number, b: number) => `${b >= a ? '+' : ''}${(((b - a) / a) * 100).toFixed(1)}%`;

async function polyMid(tokenId: string): Promise<number | null> {
  try { const j = await getJson<{ mid: string }>(`https://clob.polymarket.com/midpoint?token_id=${tokenId}`, { retries: 1 }); return Number(j.mid) || null; } catch { return null; }
}

type Prices = { now: (t: string) => Promise<number | null>; on: (t: string, d: string) => Promise<number | null>; mid: (tok: string) => Promise<number | null> };
const LIVE: Prices = { now: currentPrice, on: closeOn, mid: polyMid };
type Parts = { tag: string; score: number; line1: string; line2: string; line3: string; signal: string; link: string; linkLabel: string };

export async function formatBrief(s: Scored, prices: Prices = LIVE): Promise<string> {
  return single(await briefParts(s, prices));
}
const single = (p: Parts) => [`🔔 ${p.tag} ${p.score}/100 · ${p.line1}`, p.line2, p.line3, `Signal: ${p.signal}`, `${p.linkLabel}: ${p.link}`].join('\n');

async function briefParts(s: Scored, prices: Prices): Promise<Parts> {
  const kind = s.data.kind as string | undefined;
  const tag = s.source === 'form4' ? 'FORM 4' : s.source === 'whale' ? (kind === 'conviction' ? 'WHALE BET' : kind === 'fresh' ? 'NEW WALLET' : 'WHALES') : s.source === 'dip' ? 'DIP SETUP' : s.source === 'fda' ? 'FDA' : s.source === 'house' ? 'HOUSE' : 'SENATE';
  const signal = s.reasons.filter((r) => !/open-market buy|range|combined|top wallets entered|one big bet|large bet|now trading below/.test(r)).slice(0, 3).join('; ') || s.reasons[0] || '';
  let line1: string, line2: string, line3: string;
  if (s.source === 'whale') {
    const mid = await prices.mid(String(s.data.tokenId));
    line1 = `${s.actor} (${s.role}) bought ${s.subject}`;
    line2 = kind === 'consensus' || !kind ? `Size: ${usd(s.usdMin)} combined in ${Math.round((Date.now() - Date.parse(s.eventDate)) / 60000)} min` : `Size: ${usd(s.usdMin)} at ${s.price?.toFixed(3)}`;
    line3 = `Entry ${s.price?.toFixed(3)} → now ${mid?.toFixed(3) ?? 'n/a'}${mid && s.price ? ` (${pct(s.price, mid)})` : ''}`;
  } else if (s.source === 'fda') {
    const d = s.data as Record<string, any>;
    const kind = d.clearanceType === 'De Novo' ? 'De Novo' : `${d.clearanceType} 510(k)`;
    line1 = `$${s.ticker} ${String(s.actor).replace(/ \([A-Z.]+\)$/, '')}: ${kind} ${d.k} for ${d.brand || s.subject.slice(0, 60)} (${d.kind}, ${d.significance}/10)`;
    line2 = `Decided ${d.decisionDate}, first seen ${String(d.firstSeen).slice(0, 16).replace('T', ' ')} UTC · ${d.disclosed ? 'already announced' : 'no announcement found'} · ${d.movePct === null ? 'price n/a' : `${d.movePct > 0 ? '+' : ''}${d.movePct}% since decision (${d.excessPct > 0 ? '+' : ''}${d.excessPct}% vs ETF, abnormal beyond ±${d.thresholdPct}%)`}`;
    line3 = `${d.marketCap ? `Cap $${Math.round(d.marketCap / 1e6)}M` : 'Cap n/a'} · ${d.advUsd ? `$${(d.advUsd / 1e6).toFixed(1)}M/day` : 'volume n/a'} · runway ${d.runwayMonths ?? 'n/a'} mo · match: ${d.match}${d.match === 'name' ? ' (verify)' : ''} · UNVALIDATED`;
  } else if (s.source === 'dip') {
    const now = s.ticker ? await prices.now(s.ticker) : null;
    const entry = s.data.entry as number;
    line1 = `$${s.ticker} ${s.data.drawdownPct}% below ${s.actor}'s entry (${s.role}, bought ${s.data.originalTradeDate})`;
    line2 = `Their size: ${s.usdMin === s.usdMax ? usd(s.usdMin) : `${usd(s.usdMin)}–${usd(s.usdMax)}`} · original score ${s.data.originalScore}`;
    line3 = `Their entry $${entry.toFixed(2)} → now ${now ? `$${now.toFixed(2)}` : `$${s.price?.toFixed(2)}`} · +${s.data.reboundPct}% off 5-day low`;
  } else {
    const now = s.ticker ? await prices.now(s.ticker) : null;
    const entry = s.price ?? (s.ticker && s.eventDate ? await prices.on(s.ticker, s.eventDate) : null);
    line1 = `${s.actor} — ${s.role} — ${s.side === 'buy' ? 'BOUGHT' : 'SOLD'} $${s.ticker} (${s.subject})`;
    line2 = `Size: ${s.usdMin === s.usdMax ? usd(s.usdMin) : `${usd(s.usdMin)}–${usd(s.usdMax)}`} on ${s.eventDate}, filed ${s.filedDate}`;
    line3 = `Entry ${entry ? `$${entry.toFixed(2)}${s.price ? '' : ' (close that day)'}` : 'n/a'} → now ${now ? `$${now.toFixed(2)}` : 'n/a'}${entry && now ? ` (${pct(entry, now)})` : ''}`;
  }
  return { tag, score: s.score, line1, line2, line3, signal, link: s.link, linkLabel: s.source === 'whale' ? 'Polymarket US' : 'Filing' };
}

const TELEGRAM_MAX = 4096;

/**
 * One message for several alerts on the same ticker (e.g. two directors' buys both turning into dip setups).
 * Lines every alert shares (typically "entry → now") are printed once under the header; each alert then gets
 * its own numbered block. Over Telegram's 4096-character limit, the blocks are split across messages.
 */
export async function formatGroup(group: Scored[], prices: Prices = LIVE): Promise<string[]> {
  return (await buildGroup(group, prices)).messages;
}

/** The message(s) for a group, plus each alert's own five-line text (for the dashboard's event log). */
async function buildGroup(group: Scored[], prices: Prices): Promise<{ messages: string[]; singles: Map<string, string> }> {
  const items = [...group].sort((a, b) => b.score - a.score);
  const parts = await Promise.all(items.map((s) => briefParts(s, prices)));
  const singles = new Map(items.map((s, i) => [s.id, single(parts[i])]));
  if (items.length === 1) return { messages: [singles.get(items[0].id)!], singles };
  const ticker = items[0].ticker, tags = [...new Set(parts.map((p) => p.tag))], mixed = tags.length > 1;
  const shared = (k: 'line2' | 'line3' | 'signal') => parts.every((p) => p[k] === parts[0][k]);
  const s2 = shared('line2'), s3 = shared('line3'), sSig = shared('signal');
  const strip = (l: string) => (ticker ? l.replace(new RegExp(`^\\$${ticker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+`), '') : l);
  const head = [`🔔 $${ticker} · ${parts.length} ${tags.join(' + ')} alerts · top ${parts[0].score}/100`, ...(s2 ? [parts[0].line2] : []), ...(s3 ? [parts[0].line3] : []), ...(sSig ? [`Signal: ${parts[0].signal}`] : [])].join('\n');
  const blocks = parts.map((p, i) => [
    `${i + 1}) ${mixed ? p.tag + ' ' : ''}${p.score}/100 · ${strip(p.line1)}`,
    ...(s2 ? [] : [`   ${p.line2}`]), ...(s3 ? [] : [`   ${p.line3}`]), ...(sSig ? [] : [`   Signal: ${p.signal}`]),
    `   ${p.linkLabel}: ${p.link}`,
  ].join('\n'));
  const out: string[] = []; let cur = head;
  for (const b of blocks) {
    if (cur.length + 2 + b.length > TELEGRAM_MAX) { out.push(cur); cur = `🔔 $${ticker} (continued)`; }
    cur += `\n\n${b}`;
  }
  out.push(cur);
  return { messages: out, singles };
}

/** Alerts on the same ticker within one batch travel together; tickerless alerts (whales) stay one per message. */
export function groupByTicker(hits: Scored[]): Scored[][] {
  const groups = new Map<string, Scored[]>();
  for (const s of hits) { const k = s.ticker ? `t:${s.ticker.toUpperCase()}` : `id:${s.id}`; (groups.get(k) ?? groups.set(k, []).get(k)!).push(s); }
  return [...groups.values()];
}

/**
 * Deliver alerts. Stock buy filings wait for the entry rule (see `atEntry`). `alerts.digestOnlySources` sends those sources to the morning brief instead of Telegram;
 * `alerts.groupWindowSeconds` > 0 holds stock alerts that long (persisted, so a restart does not drop them) so
 * same-ticker alerts from separate passes travel together. Both are off by default.
 */
export async function sendBriefs(ctx: Ctx, hits: Scored[]): Promise<number> {
  hits = hits.map((s) => s.source === 'whale' ? { ...s, link: usLink(ctx.db, comEventSlug(s.link), s.subject.replace(/ — [^—]*$/, '')).url } : s);
  const a = ctx.cfg.alerts ?? {}, digestOnly = new Set(a.digestOnlySources ?? []), win = a.groupWindowSeconds ?? 0;
  // alerts.buyAlertAt 'entry' (default): a stock BUY filing is not pushed when it arrives; the consolidated BUY SIGNAL from the
  // picks bot is sent when the entry rule is met, and the filing goes to the morning brief. 'filing' = the old behaviour.
  const atEntry = (a.buyAlertAt ?? 'entry') === 'entry' && ctx.cfg.picks?.enabled !== false;
  const quiet = (s: Scored) => digestOnly.has(s.source) || (atEntry && !!s.ticker && s.side === 'buy' && ['form4', 'house', 'senate', 'dip', 'fda'].includes(s.source));
  const toDigest = hits.filter(quiet);
  if (toDigest.length) {
    const held = ctx.db.kvGet<Array<Record<string, unknown>>>('digest:held') ?? [];
    for (const s of toDigest) {
      held.push({ id: s.id, ticker: s.ticker, source: s.source, score: s.score, text: await formatBrief(s) });
      ctx.db.markAlerted(s.id);
      ctx.db.emit('alert', { id: s.id, source: s.source, score: s.score, text: held.at(-1)!.text, telegram: false, digest: true });
    }
    ctx.db.kvSet('digest:held', held.slice(-200));
    ctx.log(`brief: ${toDigest.length} alert(s) held for the morning brief`);
  }
  let now = hits.filter((s) => !quiet(s));
  if (win > 0) {
    const held = ctx.db.kvGet<Array<{ id: string; ticker: string; until: number }>>('alerts:held') ?? [];
    for (const s of now) if (s.ticker && !held.some((h) => h.id === s.id)) held.push({ id: s.id, ticker: s.ticker.toUpperCase(), until: Date.now() + win * 1000 });
    ctx.db.kvSet('alerts:held', held);
    now = now.filter((s) => !s.ticker);
  }
  return (await deliver(ctx, now)) + (win > 0 ? await flushHeldAlerts(ctx) : 0);
}

/** Send held stock alerts whose window has passed, grouped by ticker (called on a 30 s timer and after each pass). */
export async function flushHeldAlerts(ctx: Ctx): Promise<number> {
  const held = ctx.db.kvGet<Array<{ id: string; ticker: string; until: number }>>('alerts:held') ?? [];
  if (!held.length) return 0;
  const due = new Set(held.filter((h) => h.until <= Date.now()).map((h) => h.ticker));
  if (!due.size) return 0;
  const go = held.filter((h) => due.has(h.ticker));
  ctx.db.kvSet('alerts:held', held.filter((h) => !due.has(h.ticker)));
  return deliver(ctx, go.map((h) => ctx.db.getSignal(h.id)).filter((s): s is Scored => !!s && !ctx.db.isAlerted(s.id)));
}

async function deliver(ctx: Ctx, hits: Scored[]): Promise<number> {
  const { db, log } = ctx;
  const telegram = telegramOn(ctx);
  let sent = 0, messages = 0;
  groups: for (const group of groupByTicker(hits)) {
    const { messages: texts, singles } = await buildGroup(group, LIVE);
    for (const text of texts) {
      if (!(await sendTelegram(ctx, text))) continue groups;
      messages++;
    }
    for (const s of group) {
      db.markAlerted(s.id);
      db.emit('alert', { id: s.id, source: s.source, score: s.score, text: singles.get(s.id), telegram, grouped: group.length });
      sent++;
    }
  }
  if (hits.length) log(`brief: ${sent}/${hits.length} alerts delivered in ${messages} message${messages === 1 ? '' : 's'}${telegram ? ' to Telegram' : ' to console'}`);
  return sent;
}
