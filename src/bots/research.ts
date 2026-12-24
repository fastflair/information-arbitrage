/**
 * Research check for Polymarket bets (Best trades and Potential bets).
 *
 * Two independent views of the side we'd buy, next to the Polymarket price:
 *   1. Sportsbooks: for games ESPN covers, the no-margin probability from its pick-center odds (DraftKings).
 *      Books are the sharpest public price for major sports, so buying well above their fair price is a bad bet
 *      however good the wallet is. This can veto a BUY (research.bookVeto).
 *   2. Analyst: the LLM (local by default) reads a fact sheet (ESPN records, recent form, injuries, leaders,
 *      season series; or the market's rules for non-sports events) plus recent web results (DDGS) and gives its own
 *      probability, the factors it weighed, and the risks. It never sees the market or book price, so its number is
 *      an independent read. It is shown and scored (Brier score vs the market once settled); it vetoes only when
 *      research.llmVeto is on, which it shouldn't be until its record beats the market's.
 */
import { execFile, execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Ctx } from '../context.ts';
import { getJson } from '../lib/http.ts';
import type { BestBet } from './bestBets.ts';
import { bookProbFor, findGame, gameFacts, namesTeam, parseGameSlug } from '../data/espn.ts';
import { cachedStatus, outcomeWon, refreshMarketStatus } from '../data/marketStatus.ts';

export const RESEARCH_DEFAULTS = { enabled: true, search: true, bookVeto: true, bookMinEdge: -0.02, llmVeto: false, llmMinEdge: -0.08, llmMaxPerPass: 3, llmRefreshHours: 6, bookRefreshMinutes: 20 };
export type ResearchOpts = typeof RESEARCH_DEFAULTS;
export const researchOpts = (ctx: Ctx): ResearchOpts => ({ ...RESEARCH_DEFAULTS, ...((ctx.cfg.whales as { best?: { research?: Partial<ResearchOpts> } }).best?.research ?? {}) });

export interface Factor { factor: string; weight?: number; favors: 'side' | 'other' | 'neutral'; note: string }
export interface Research {
  tokenId: string; conditionId: string; title: string; outcome: string; slug: string; kind: 'game' | 'event';
  at: string; price: number | null; bookProb: number | null; bookSrc: string | null; bookMarket: string | null; bookAt: string | null;
  llmProb: number | null; llmConf: string | null; llmSummary: string | null; llmFactors: Factor[]; llmRisks: string | null; llmModel: string | null; llmAt: string | null;
  sources: Array<{ title: string; url: string; date?: string | null }>; error: string | null; won: boolean | null;
}
const fromRow = (r: any): Research => ({
  tokenId: r.token_id, conditionId: r.condition_id, title: r.title, outcome: r.outcome, slug: r.slug, kind: r.kind, at: r.at, price: r.price,
  bookProb: r.book_prob, bookSrc: r.book_src, bookMarket: r.book_market, bookAt: r.book_at, llmProb: r.llm_prob, llmConf: r.llm_conf, llmSummary: r.llm_summary,
  llmFactors: JSON.parse(r.llm_factors ?? '[]'), llmRisks: r.llm_risks, llmModel: r.llm_model, llmAt: r.llm_at, sources: JSON.parse(r.sources ?? '[]'), error: r.error,
  won: r.won == null ? null : r.won === 1,
});
export const getResearch = (ctx: Ctx, tokenId: string): Research | null => {
  const r = ctx.db.raw.prepare('SELECT * FROM poly_research WHERE token_id = ?').get(tokenId);
  return r ? fromRow(r) : null;
};
function save(ctx: Ctx, r: Research) {
  ctx.db.raw.prepare(`INSERT INTO poly_research (token_id, condition_id, title, outcome, slug, kind, at, price, book_prob, book_src, book_market, book_at, llm_prob, llm_conf, llm_summary, llm_factors, llm_risks, llm_model, llm_at, sources, error, won)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(token_id) DO UPDATE SET at = excluded.at, price = excluded.price, book_prob = excluded.book_prob,
    book_src = excluded.book_src, book_market = excluded.book_market, book_at = excluded.book_at, llm_prob = excluded.llm_prob, llm_conf = excluded.llm_conf, llm_summary = excluded.llm_summary,
    llm_factors = excluded.llm_factors, llm_risks = excluded.llm_risks, llm_model = excluded.llm_model, llm_at = excluded.llm_at, sources = excluded.sources, error = excluded.error`)
    .run(r.tokenId, r.conditionId, r.title, r.outcome, r.slug, r.kind, r.at, r.price, r.bookProb, r.bookSrc, r.bookMarket, r.bookAt, r.llmProb, r.llmConf, r.llmSummary,
      JSON.stringify(r.llmFactors), r.llmRisks, r.llmModel, r.llmAt, JSON.stringify(r.sources), r.error, r.won == null ? null : r.won ? 1 : 0);
}

export interface Verdict { book: 'supports' | 'neutral' | 'against' | null; bookEdge: number | null; llm: 'supports' | 'neutral' | 'against' | null; llmEdge: number | null; veto: string | null }
/** Pure: how each view compares with the Polymarket price, and whether the BUY is vetoed. */
export function verdict(r: Pick<Research, 'bookProb' | 'llmProb' | 'bookSrc'> | null, price: number, o: Pick<ResearchOpts, 'bookVeto' | 'bookMinEdge' | 'llmVeto' | 'llmMinEdge'>): Verdict {
  const bookEdge = r?.bookProb == null ? null : r.bookProb - price, llmEdge = r?.llmProb == null ? null : r.llmProb - price;
  const label = (e: number | null, min: number) => (e == null ? null : e < min ? 'against' as const : e >= 0.01 ? 'supports' as const : 'neutral' as const);
  const book = label(bookEdge, o.bookMinEdge), llm = label(llmEdge, o.llmMinEdge);
  const pts = (e: number) => `${(e * 100).toFixed(1)} pts`;
  const veto = o.bookVeto && book === 'against' ? `${r?.bookSrc ?? 'sportsbook'} fair price ${(r!.bookProb! * 100).toFixed(1)}% is ${pts(-bookEdge!)} below the ${(price * 100).toFixed(1)}% Polymarket price`
    : o.llmVeto && llm === 'against' ? `analyst estimate ${(r!.llmProb! * 100).toFixed(0)}% is ${pts(-llmEdge!)} below the ${(price * 100).toFixed(1)}% Polymarket price` : null;
  return { book, bookEdge, llm, llmEdge, veto };
}

// ---- web search (DDGS, via scripts/websearch.py) ----
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'websearch.py');
let python: string | null | undefined;
function findPython(): string | null {
  if (python !== undefined) return python;
  const home = process.env.HOME ?? '';
  for (const p of [process.env.RESEARCH_PYTHON, 'python3', `${home}/anaconda3/bin/python3`, `${home}/miniconda3/bin/python3`, '/usr/bin/python3'].filter(Boolean) as string[]) {
    try { execFileSync(p, ['-I', '-c', 'import ddgs'], { stdio: 'ignore', timeout: 20_000 }); return (python = p); } catch { /* next */ }
  }
  return (python = null);
}
export function webSearch(q: string, n = 6, timelimit: 'd' | 'w' | 'm' | 'a' = 'w'): Promise<Array<{ title: string; url: string; snippet: string; date: string | null; source: string | null }>> {
  const py = findPython();
  if (!py) return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(py, ['-I', SCRIPT, q, String(n), timelimit], { timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 2_000_000 }, (err, out) => {
      if (err) return resolve([]);
      try { resolve(JSON.parse(String(out))); } catch { resolve([]); }
    });
  });
}

const SYSTEM = `You are a careful, calibrated analyst forecasting one Polymarket market for a trader.
Use only the FACTS and NEWS given; news snippets can be stale or wrong, so prefer the most recent and say when facts are thin. Never invent statistics.
For a game weigh: confirmed starters (goalie / pitcher / quarterback) and injuries, offense, defense, recent form, home advantage, rest and schedule, coaching, head-to-head.
For any other event weigh: the people or company involved and their management or track record, relevant statistics and base rates, trends, recent events, and the exact resolution rules and deadline.
Every probability, factor and note is about SIDE (the outcome named in SIDE), never its opponent; "favors": "side" means the factor helps SIDE.
Estimate the probability that SIDE happens (for games include overtime / extra time only if the rules count it). Be calibrated: single games between pro teams are usually 35–65%; use low confidence when evidence is weak.
Work in this order: list the factors, write the summary, then give the probability that follows from them. If your summary says SIDE is the favorite, the probability must be above 0.5; if it says SIDE is the underdog, below 0.5. Handicaps and totals are different from winning outright: a team must win by more than the handicap.
Return JSON with keys in this order: {"factors": [{"factor": string, "weight": number 0-1, "favors": "side"|"other"|"neutral", "note": string}], "summary": "2-3 sentences", "risks": "1 sentence", "confidence": "low"|"medium"|"high", "probability": number 0-1 for SIDE}`;

/** Research one market side: book odds always (cheap), the analyst when asked and stale. */
export async function researchItem(ctx: Ctx, item: Pick<BestBet, 'tokenId' | 'conditionId' | 'title' | 'outcome' | 'slug' | 'price' | 'endDate'>, opt: { llm: boolean; force?: boolean } = { llm: true }): Promise<Research> {
  const o = researchOpts(ctx);
  const now = new Date();
  const prev = getResearch(ctx, item.tokenId);
  const ageMin = (iso: string | null) => (iso ? (now.getTime() - Date.parse(iso)) / 60_000 : Infinity);
  const needBook = opt.force || !prev || ageMin(prev.bookAt ?? prev.at) >= o.bookRefreshMinutes;
  const needLlm = opt.llm && ctx.llm.available && (opt.force || !prev?.llmAt || ageMin(prev.llmAt) >= o.llmRefreshHours * 60);
  if (prev && !needBook && !needLlm) return prev;

  const r: Research = prev ? { ...prev, at: now.toISOString(), price: item.price, error: null } : {
    tokenId: item.tokenId, conditionId: item.conditionId, title: item.title, outcome: item.outcome, slug: item.slug, kind: parseGameSlug(item.slug) ? 'game' : 'event',
    at: now.toISOString(), price: item.price, bookProb: null, bookSrc: null, bookMarket: null, bookAt: null, llmProb: null, llmConf: null, llmSummary: null, llmFactors: [],
    llmRisks: null, llmModel: null, llmAt: null, sources: [], error: null, won: null,
  };
  try {
    let facts = '', query = item.title, sideNote = '';
    const sources: Research['sources'] = [];
    const game = r.kind === 'game' ? await findGame(item.slug, item.title) : null;
    if (game && game.state !== 'pre') throw new Error(`game ${game.state === 'in' ? 'under way' : 'over'} (${game.status}): research is pre-game only`);
    if (game) {
      const gf = await gameFacts(game);
      const b = bookProbFor(item.title, item.outcome, game.teams, gf.pickcenter);
      if (needBook) { r.bookProb = b?.prob ?? null; r.bookSrc = b?.src ?? null; r.bookMarket = b ? `${b.market}${b.line != null ? ` ${b.line}` : ''}` : null; r.bookAt = now.toISOString(); }
      facts = gf.facts;
      sources.push(...gf.sources.map((url) => ({ title: `ESPN: ${game.name}`, url })));
      query = `${game.teams.map((t) => t.display).join(' vs ')} ${game.date.slice(0, 10)} preview injuries starting lineup`;
      const side = game.teams.find((t) => namesTeam(item.outcome, t)), other = side && game.teams.find((t) => t !== side);
      if (side && other) sideNote = ` (= ${side.display}, ${side.homeAway}; opponent ${other.display})`;
      else if (/^(over|under)$/i.test(item.outcome)) sideNote = ' (the combined score goes ' + item.outcome.toLowerCase() + ' the line in the market title)';
    } else {
      if (needBook) r.bookAt = now.toISOString();
      const m = (await getJson<any[]>(`https://gamma-api.polymarket.com/markets?condition_ids=${item.conditionId}`, { retries: 1 }).catch(() => []))?.[0];
      facts = [`Market question: ${m?.question ?? item.title}`, `Deadline: ${m?.endDate ?? item.endDate ?? '?'}`, `Resolution rules: ${String(m?.description ?? '').slice(0, 2000)}`].join('\n');
      query = item.title.replace(/\?$/, '');
    }
    if (needLlm) {
      const news = o.search ? await webSearch(query, 8, 'w') : [];
      const extra = o.search && !game ? await webSearch(`${query} latest news analysis`, 5, 'm') : [];
      const all = [...news, ...extra].filter((x, i, a) => x.url && a.findIndex((y) => y.url === x.url) === i).slice(0, 10);
      const user = [
        `Today: ${now.toISOString()}`, `MARKET: ${item.title}`, `SIDE: ${item.outcome}${sideNote}`, `Ends / starts: ${item.endDate ?? '?'}`,
        `\nFACTS:\n${facts || '(none)'}`,
        `\nNEWS (web search):\n${all.map((x, i) => `[${i + 1}] ${x.date ? x.date.slice(0, 10) + ' ' : ''}${x.source ? x.source + ': ' : ''}${x.title} — ${(x.snippet ?? '').slice(0, 300)}`).join('\n') || '(none)'}`,
      ].join('\n');
      const j = await ctx.llm.json<{ probability: number; confidence: string; factors: Factor[]; summary: string; risks: string }>(SYSTEM, user, 4000, 'low', 'low'); // local model thinks at low; the cap covers its thinking too
      const p = Number(j.probability);
      r.llmProb = Number.isFinite(p) ? Math.min(0.99, Math.max(0.01, p > 1 ? p / 100 : p)) : null;
      r.llmConf = ['low', 'medium', 'high'].includes(j.confidence) ? j.confidence : 'low';
      r.llmFactors = (Array.isArray(j.factors) ? j.factors : []).slice(0, 8).map((f) => ({ factor: String(f.factor ?? ''), weight: Number(f.weight) || undefined, favors: (['side', 'other', 'neutral'].includes(f.favors) ? f.favors : 'neutral') as Factor['favors'], note: String(f.note ?? '') }));
      r.llmSummary = String(j.summary ?? '').slice(0, 800); r.llmRisks = String(j.risks ?? '').slice(0, 400);
      r.llmModel = ctx.llm.model; r.llmAt = now.toISOString();
      sources.push(...all.slice(0, 6).map((x) => ({ title: x.title, url: x.url, date: x.date })));
      r.sources = sources;
    } else if (!r.sources.length) r.sources = sources;
  } catch (e) {
    r.error = (e as Error).message.slice(0, 300);
  }
  save(ctx, r);
  return r;
}

/** Background pass: refresh book odds for every listed bet, run the analyst on a few, and record settled results. */
export async function researchPass(ctx: Ctx): Promise<{ books: number; analyst: number; settled: number }> {
  const o = researchOpts(ctx);
  if (!o.enabled) return { books: 0, analyst: 0, settled: 0 };
  const best = ctx.db.kvGet<{ list: BestBet[]; watch?: { list: BestBet[] } }>('polybest', 30 * 60_000);
  const items = [...(best?.list ?? []), ...(best?.watch?.list ?? [])].filter((x, i, a) => a.findIndex((y) => y.tokenId === x.tokenId) === i).slice(0, 20);
  let books = 0, analyst = 0;
  for (const it of items) {
    const before = getResearch(ctx, it.tokenId);
    const r = await researchItem(ctx, it, { llm: analyst < o.llmMaxPerPass });
    if (r.bookAt !== before?.bookAt) books++;
    if (r.llmAt !== before?.llmAt) analyst++;
  }
  // Settle: record which researched sides won, for the scorecard.
  const open = ctx.db.raw.prepare('SELECT token_id, condition_id, outcome FROM poly_research WHERE won IS NULL ORDER BY at DESC LIMIT 200').all() as Array<{ token_id: string; condition_id: string; outcome: string }>;
  if (open.length) await refreshMarketStatus(ctx, open.map((x) => x.condition_id)).catch(() => 0);
  let settled = 0;
  for (const x of open) {
    const st = cachedStatus(ctx, x.condition_id);
    if (!st?.closed) continue;
    const won = outcomeWon(st, x.outcome);
    if (won === null) continue;
    ctx.db.raw.prepare('UPDATE poly_research SET won = ? WHERE token_id = ?').run(won ? 1 : 0, x.token_id); settled++;
  }
  return { books, analyst, settled };
}

/** Pure: Brier scores of the analyst and the books against the Polymarket price on the same settled markets. */
export function scorecard(rows: Array<Pick<Research, 'price' | 'bookProb' | 'llmProb' | 'won'>>) {
  const sc = (pick: (r: (typeof rows)[number]) => number | null) => {
    const s = rows.filter((r) => r.won != null && r.price != null && pick(r) != null);
    if (!s.length) return { n: 0, brier: null as number | null, market: null as number | null };
    const b = (p: number, w: boolean) => (p - (w ? 1 : 0)) ** 2;
    return { n: s.length, brier: s.reduce((a, r) => a + b(pick(r)!, r.won!), 0) / s.length, market: s.reduce((a, r) => a + b(r.price!, r.won!), 0) / s.length };
  };
  return { analyst: sc((r) => r.llmProb), books: sc((r) => r.bookProb) };
}

/** Dashboard view: research per token for the listed bets, plus the scorecard. */
export function researchView(ctx: Ctx, items: Array<{ tokenId: string; price: number }>) {
  const o = researchOpts(ctx);
  const byToken: Record<string, Research & { verdict: Verdict }> = {};
  for (const it of items) {
    const r = getResearch(ctx, it.tokenId);
    if (r) byToken[it.tokenId] = { ...r, verdict: verdict(r, it.price, o) };
  }
  const rows = (ctx.db.raw.prepare('SELECT price, book_prob, llm_prob, won FROM poly_research WHERE won IS NOT NULL').all() as any[]).map((r) => ({ price: r.price, bookProb: r.book_prob, llmProb: r.llm_prob, won: r.won === 1 }));
  return { opts: { bookVeto: o.bookVeto, bookMinEdge: o.bookMinEdge, llmVeto: o.llmVeto, llmMinEdge: o.llmMinEdge }, byToken, scorecard: scorecard(rows) };
}
