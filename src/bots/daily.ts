/**
 * MORNING BRIEF + HEALTH WATCHDOG.
 *   brief   once a day at `digest.hour` (machine-local time; weekdays by default): the picks portfolio, yesterday's
 *           buys and sells, the top 10 buy candidates as a copy-ready line and what changed in it, the last day's
 *           alerts (plus any held back for the digest), the alert track record, and open health problems.
 *   health  every 10 min: a source that has not completed a poll in max(3 × its interval, 12 hours), or a whale stream
 *           down for 60+ min, gets one Telegram notice; another when it recovers. Brief stream reconnects (the
 *           server drops it every couple of hours) never reach the hour, so they send nothing; nor do
 *           slow or abandoned polls (a House pass stuck on the local LLM) that recover within 12 hours.
 */
import type { Ctx } from '../context.ts';
import { sendTelegram } from '../lib/telegram.ts';
import { picksView } from './picks.ts';
import { refreshTrackRecord } from '../trackRecord.ts';
import { topBuyTickers } from './highlights.ts';

const pct = (x: number | null | undefined, digits = 1) => (x === null || x === undefined ? 'n/a' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(digits)}%`);
const pp = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : `${x >= 0 ? '+' : ''}${x}%`);
const localDay = () => new Date().toLocaleDateString('en-CA');

// ── health ─────────────────────────────────────────────────────────────────────────────────────────────────────
const STREAM_OUTAGE_MS = 60 * 60_000, SOURCE_OUTAGE_MS = 12 * 60 * 60_000;

export interface HealthIssue { key: string; text: string }

export function healthIssues(ctx: Ctx, bots: Array<{ name: string; everyMs: number }>, startedAt: number, now = Date.now()): HealthIssue[] {
  const out: HealthIssue[] = [];
  for (const b of bots) {
    const ok = ctx.db.kvGet<{ at: string }>(`botok:${b.name}`), last = ctx.db.kvGet<{ error?: string }>(`bot:${b.name}`);
    const since = Math.max(ok ? Date.parse(ok.at) : 0, startedAt), limit = Math.max(3 * b.everyMs, SOURCE_OUTAGE_MS);
    if (now - since > limit) out.push({ key: b.name, text: `${b.name} has not completed a poll since ${new Date(since).toLocaleString()}${last?.error ? ` (last error: ${last.error.slice(0, 120)})` : ''}` });
  }
  if (ctx.cfg.whales.enabled && ctx.cfg.whales.realtime) {
    // Down since: the outage start the stream recorded, or its last status write if it stopped reporting (never
    // earlier than this process's start). Alert only when the outage has lasted an hour.
    const s = ctx.db.kvGet<{ connected: boolean; at: string; downSince?: string }>('stream:status');
    const at = s ? Date.parse(s.at) : 0, stale = !s || now - at > 15 * 60_000;
    const down = stale ? Math.max(at, startedAt) : s.connected ? null : Math.max(s.downSince ? Date.parse(s.downSince) : at, startedAt);
    if (down !== null && now - down >= STREAM_OUTAGE_MS)
      out.push({ key: 'stream', text: `Polymarket trade stream has been down since ${new Date(down).toLocaleString()} (10-min polling still runs as backup)` });
  }
  return out;
}

export async function checkHealth(ctx: Ctx, bots: Array<{ name: string; everyMs: number }>, startedAt: number): Promise<void> {
  if (ctx.cfg.health?.enabled === false) return;
  const issues = healthIssues(ctx, bots, startedAt), flagged = ctx.db.kvGet<Record<string, string>>('health:flagged') ?? {};
  for (const i of issues) if (!flagged[i.key]) { flagged[i.key] = new Date().toISOString(); await sendTelegram(ctx, `⚠️ HEALTH: ${i.text}`); ctx.log(`health: ${i.text}`); }
  for (const k of Object.keys(flagged)) if (!issues.some((i) => i.key === k)) { await sendTelegram(ctx, `✅ HEALTH: ${k} is working again (down since ${new Date(flagged[k]).toLocaleString()})`); delete flagged[k]; }
  ctx.db.kvSet('health:flagged', flagged);
  ctx.db.kvSet('health:issues', { at: new Date().toISOString(), issues });
}

// ── morning brief ──────────────────────────────────────────────────────────────────────────────────────────────
export async function buildMorningBrief(ctx: Ctx, commit = true): Promise<string> {
  const { db } = ctx, since = Date.now() - 24 * 3_600_000;
  const lines: string[] = [`☀️ MORNING BRIEF · ${new Date().toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}`];

  const pv = picksView(ctx);
  if (pv.started) {
    const s = pv.summary;
    lines.push('', `PICKS ${pct(s.valuePct)} since ${pv.started.day} (SPY ${pct(s.spyPct)}) · ${s.open}/${s.maxPositions} open · ${s.closed} sold${s.winRate !== null ? `, ${Math.round(s.winRate * 100)}% winners, avg ${pct(s.avgClosed)}` : ''}`);
    if (pv.open.length) lines.push(`Open: ${[...pv.open].sort((a, b) => b.gain - a.gain).map((p) => `${p.ticker} ${pct(p.gain)}`).join(' · ')}`);
    const sold = pv.closed.filter((p) => Date.parse(p.exit_at!) >= since), bought = pv.open.filter((p) => Date.parse(p.found_at) >= since);
    if (bought.length) lines.push(`Bought: ${bought.map((p) => `${p.ticker} @ $${p.entry_price.toFixed(2)}`).join(', ')}`);
    if (sold.length) lines.push(`Sold: ${sold.map((p) => `${p.ticker} ${pct(p.ret)} (${p.exit_reason})`).join(', ')}`);
    const warn = pv.open.filter((p) => p.notes.some((n: { date: string }) => Date.parse(n.date) >= since - 3 * 86_400_000));
    if (warn.length) lines.push(`⚠️ Recent insider sales in: ${warn.map((p) => p.ticker).join(', ')}`);
    lines.push(`Sell rule: ${pv.describe}`);
  } else lines.push('', 'PICKS: the portfolio starts at the first check during market hours.');

  const hl = db.kvGet<{ list: Array<{ ticker: string; assessment: string }> }>('highlights');
  if (hl) {
    const top = topBuyTickers(hl.list, 10), prev = db.kvGet<string[]>('digest:top10') ?? [];
    lines.push('', `TOP 10 BUY CANDIDATES (copy): ${top.join(',') || '—'}`);
    const added = top.filter((t) => !prev.includes(t)), dropped = prev.filter((t) => !top.includes(t));
    if (prev.length && (added.length || dropped.length)) lines.push(`New: ${added.join(', ') || '—'} · Dropped: ${dropped.join(', ') || '—'}`);
    if (commit) db.kvSet('digest:top10', top);
  }

  const sent = db.raw.prepare(`SELECT ticker, source FROM signals WHERE alerted_at >= ? AND json_extract(data, '$.backfill') IS NULL ORDER BY score DESC`).all(new Date(since).toISOString()) as Array<{ ticker: string | null; source: string }>;
  const held = db.kvGet<Array<{ ticker: string | null; source: string; text: string }>>('digest:held') ?? [];
  const tally = (xs: Array<{ ticker: string | null; source: string }>) => [...xs.reduce((m, x) => { const k = x.ticker ? `$${x.ticker}` : x.source; return m.set(k, (m.get(k) ?? 0) + 1); }, new Map<string, number>())]
    .map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)).join(', ');
  lines.push('', `ALERTS (24 h): ${sent.length ? `${sent.length} sent · ${tally(sent)}` : 'none sent'}`);
  if (held.length) { lines.push(`Held for this brief: ${tally(held)}`); for (const h of held.slice(0, 8)) lines.push(`· ${h.text.split('\n')[0].replace(/^🔔 /, '')}`); if (commit) db.kvSet('digest:held', []); }

  const tr = await refreshTrackRecord(ctx).catch(() => null);
  if (tr?.all) {
    lines.push('', `TRACK RECORD (${tr.all.n} stock alerts): avg ${pp(tr.all.toDate)} since sent, ${pp(tr.all.toDateExcess)} vs SPY, ${tr.all.beat}% beat SPY${tr.all.n20 ? ` · after 20 sessions ${pp(tr.all.x20)} vs SPY (n=${tr.all.n20})` : ''}`);
    lines.push(tr.bySource.map((g) => `${g.key} ${pp(g.toDateExcess)} vs SPY (n=${g.n})`).join(' · '));
  }

  const issues = db.kvGet<{ issues: HealthIssue[] }>('health:issues')?.issues ?? [];
  if (issues.length) lines.push('', ...issues.map((i) => `⚠️ ${i.text}`));
  return lines.join('\n');
}

export async function maybeMorningBrief(ctx: Ctx): Promise<void> {
  const d = ctx.cfg.digest ?? {};
  if (d.enabled === false) return;
  const now = new Date(), day = localDay();
  if (now.getHours() < (d.hour ?? 8) || ctx.db.kvGet<string>('digest:lastDay') === day) return;
  if ((d.weekdaysOnly ?? true) && [0, 6].includes(now.getDay())) return;
  ctx.db.kvSet('digest:lastDay', day); // before sending: a failure must not resend every 10 minutes
  await sendTelegram(ctx, await buildMorningBrief(ctx));
  ctx.log('digest: morning brief sent');
}
