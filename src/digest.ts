/** The product sold on CAPPZ: a scored digest (last N hours) or a ticker dossier, with an optional LLM summary. */
import { alertBar } from './bots/convergence.ts';
import type { Ctx } from './context.ts';
import { isoDaysAgo } from './context.ts';
import type { Scored } from './types.ts';

export type DigestInput = { kind?: 'digest'; hours?: number; minScore?: number } | { kind: 'ticker'; ticker: string; days?: number };

const publicView = (s: Scored) => ({
  score: s.score, source: s.source, kind: (s.data.kind as string | undefined) ?? undefined, who: s.actor, role: s.role, ticker: s.ticker, market: s.marketId ? s.subject : undefined,
  subject: s.subject, side: s.side, usdMin: s.usdMin, usdMax: s.usdMax, price: s.price, tradeDate: s.eventDate, filedDate: s.filedDate,
  sector: s.sector, reasons: s.reasons, link: s.link,
});

export async function buildDigest(ctx: Ctx, raw: unknown, opts: { includeCongress: boolean; summarize: boolean }) {
  const input = (typeof raw === 'string' ? (/^[A-Za-z.]{1,6}$/.test(raw.trim()) ? { kind: 'ticker', ticker: raw.trim() } : { kind: 'digest' }) : raw ?? {}) as DigestInput;
  const sources = opts.includeCongress ? ['form4', 'whale', 'dip', 'house', 'senate'] : ['form4', 'whale'];
  let items: Scored[];
  let scope: string;
  if (input.kind === 'ticker') {
    const t = String(input.ticker ?? '').toUpperCase().trim();
    if (!/^[A-Z][A-Z0-9.\-]{0,6}$/.test(t)) throw new Error('Send {"kind":"ticker","ticker":"NVDA"} with a valid symbol.');
    const days = Math.min(Math.max(Number(input.days) || 90, 1), 365);
    items = ctx.db.tickerBuys(t, isoDaysAgo(days)).filter((s) => sources.includes(s.source)).sort((a, b) => b.score - a.score);
    scope = `${t}, last ${days} days`;
  } else {
    const hours = Math.min(Math.max(Number(input.hours) || 24, 1), 24 * 30);
    const minScore = Math.min(Math.max(Number(input.minScore ?? ctx.cfg.minScore), 0), 100);
    items = ctx.db.recent(new Date(Date.now() - hours * 3_600_000).toISOString(), minScore, sources)
      .filter((x) => !String(x.data.kind ?? '').startsWith('military-')) // the owner's own alerts, not part of the paid product
      .filter((x) => !x.reasons.some((r) => r.startsWith('+0 not alerted')) && (input.minScore !== undefined || x.score >= alertBar(x, ctx.cfg)));
    scope = `last ${hours}h, score ≥ ${minScore}`;
  }
  const alerts = items.slice(0, 50).map(publicView);
  let summary = alerts.length ? '' : 'No qualifying events in this window.';
  if (opts.summarize && alerts.length && ctx.llm.available) {
    try {
      const r = await ctx.llm.json<{ summary: string }>(
        'You summarize scored public-filing alerts for a trader. Plain English, max 120 words, no hype, no advice. Mention the 3 strongest items and what made them strong. Return {"summary": string}.',
        JSON.stringify(alerts.slice(0, 15)), 2000, 'none');
      summary = r.summary;
    } catch (e) { summary = `(summary unavailable: ${(e as Error).message})`; }
  }
  return {
    generatedAt: new Date().toISOString(), scope, sources, count: alerts.length, summary, alerts,
    disclaimer: `Derived from public SEC filings${opts.includeCongress ? ', congressional periodic transaction reports' : ''} and public Polymarket data. Information only, not investment advice. Past signals do not predict returns.`,
  };
}
