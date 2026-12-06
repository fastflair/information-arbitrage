/**
 * Bot 5 — BRIEF. Five clean lines per 80+ alert: who & role, exact size, entry vs current price,
 * the cluster/committee/whale signal, and the official filing link. Telegram if configured, else console.
 */
import type { Ctx } from '../context.ts';
import type { Scored } from '../types.ts';
import { closeOn, currentPrice } from '../data/prices.ts';
import { getJson, httpFetch } from '../lib/http.ts';

const usd = (n: number) => (n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${Math.round(n / 1e3)}K` : `$${Math.round(n)}`);
const pct = (a: number, b: number) => `${b >= a ? '+' : ''}${(((b - a) / a) * 100).toFixed(1)}%`;

async function polyMid(tokenId: string): Promise<number | null> {
  try { const j = await getJson<{ mid: string }>(`https://clob.polymarket.com/midpoint?token_id=${tokenId}`, { retries: 1 }); return Number(j.mid) || null; } catch { return null; }
}

export async function formatBrief(s: Scored, prices: { now: (t: string) => Promise<number | null>; on: (t: string, d: string) => Promise<number | null>; mid: (tok: string) => Promise<number | null> } = { now: currentPrice, on: closeOn, mid: polyMid }): Promise<string> {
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
  return [
    `🔔 ${tag} ${s.score}/100 · ${line1}`,
    line2,
    line3,
    `Signal: ${signal}`,
    `Filing: ${s.link}`,
  ].join('\n');
}

export async function sendBriefs(ctx: Ctx, hits: Scored[]): Promise<number> {
  const { secrets, db, log } = ctx;
  let sent = 0;
  for (const s of hits) {
    const text = await formatBrief(s);
    if (secrets.telegramToken && secrets.telegramChatId) {
      const res = await httpFetch(`https://api.telegram.org/bot${secrets.telegramToken}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: secrets.telegramChatId, text, disable_web_page_preview: true }),
      });
      if (!res.ok) { log(`brief: Telegram refused (${res.status}) ${(await res.text()).slice(0, 160)}`); continue; }
    } else {
      console.log(`\n${text}\n`);
    }
    db.markAlerted(s.id);
    db.emit('alert', { id: s.id, source: s.source, score: s.score, text, telegram: !!(secrets.telegramToken && secrets.telegramChatId) });
    sent++;
  }
  if (hits.length) log(`brief: ${sent}/${hits.length} alerts delivered${secrets.telegramToken ? ' to Telegram' : ' to console'}`);
  return sent;
}
