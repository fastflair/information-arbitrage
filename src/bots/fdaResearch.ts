/**
 * FDA candidates for the dashboard: every clearance in FDA's current file whose applicant maps to a listed company,
 * including the baseline (already-public) ones, researched in the background and on demand.
 *
 * These are for reading only: they never alert and are never paper-traded (that is reserved for newly published
 * records, whose first-seen time is real). Research results are cached in kv for 24 hours.
 */
import type { Ctx } from '../context.ts';
import type { Signal } from '../types.ts';
import { analyzeRecord, confirmMatch, listedCompanies, matchApplicant, type FdaRecord } from './fda.ts';
import { scoreSignal } from './convergence.ts';

const DAY = 86_400_000;
const RESEARCH_TTL = DAY;

export interface Candidate { k: string; ticker: string; company: string; applicant: string; device: string; type: string; decisionDate: string; firstSeen: string; baseline: boolean; match: string }

/** The dashboard's view of one researched clearance (also used for live signals). */
export function fdaView(s: { id: string; ticker: string | null; actor: string; subject: string; link: string; detectedAt?: string; data: Record<string, any> }, score: number, reasons: string[], alerted = false) {
  const d = s.data;
  return {
    id: s.id, ticker: s.ticker, company: s.actor, device: s.subject, score, alerted, at: s.detectedAt ?? d.firstSeen, link: s.link, reasons,
    k: d.k, type: d.clearanceType, kind: d.kind, brand: d.brand, significance: d.significance, significanceReason: d.significanceReason, decisionDate: d.decisionDate, firstSeen: d.firstSeen, category: d.category,
    disclosed: d.disclosed, edgar: d.edgar ?? [], news: d.news ?? [], lastPrice: d.last ?? null, movePct: d.movePct, excessPct: d.excessPct, thresholdPct: d.thresholdPct, volumeSpike: d.volumeSpike,
    advUsd: d.advUsd, marketCap: d.marketCap, runwayMonths: d.runwayMonths, match: d.match, applicant: d.applicant, specialty: d.specialty, productName: d.productName, priorSameCode: d.priorSameCode,
    researchedAt: d.researchedAt ?? null, baseline: !!d.baseline,
  };
}
export type FdaView = ReturnType<typeof fdaView>;

/** Match every stored clearance to a listed company; cached until the stored count changes. */
export async function refreshCandidates(ctx: Ctx): Promise<Candidate[]> {
  const rows = ctx.db.raw.prepare('SELECT k, first_seen, decision_date, applicant, device, type, product_code, baseline FROM fda_seen ORDER BY decision_date DESC').all() as Array<Record<string, any>>;
  const cached = ctx.db.kvGet<{ n: number; v?: number; list: Candidate[] }>('fda:candidates');
  if (cached && cached.n === rows.length && cached.v === 2) return cached.list;
  const listed = await listedCompanies(ctx);
  const list: Candidate[] = [];
  for (const r of rows) {
    const m = await confirmMatch(ctx, matchApplicant(r.applicant, listed, ctx.cfg.fda.applicantMap));
    if (m) list.push({ k: r.k, ticker: m.ticker, company: m.title, applicant: r.applicant, device: r.device, type: r.type, decisionDate: r.decision_date, firstSeen: r.first_seen, baseline: !!r.baseline, match: m.confidence });
  }
  ctx.db.kvSet('fda:candidates', { n: rows.length, v: 2, list });
  return list;
}

const recordOf = (ctx: Ctx, k: string): FdaRecord | null => {
  const r = ctx.db.raw.prepare('SELECT * FROM fda_seen WHERE k = ?').get(k) as Record<string, any> | undefined;
  return r ? { k: r.k, applicant: r.applicant, device: r.device, decisionDate: r.decision_date, received: '', decision: 'SESE', type: r.type, productCode: r.product_code, panel: '', country: '', thirdParty: false } : null;
};

/** Full research for one clearance (cached 24 h unless `force`). */
export async function researchOne(ctx: Ctx, k: string, force = false): Promise<FdaView | null> {
  const key = `fda:research:${k}`;
  if (!force) { const hit = ctx.db.kvGet<FdaView>(key, RESEARCH_TTL); if (hit) return hit; }
  const rec = recordOf(ctx, k);
  if (!rec) return null;
  const seen = ctx.db.raw.prepare('SELECT first_seen, baseline FROM fda_seen WHERE k = ?').get(k) as { first_seen: string; baseline: number };
  const sig = await analyzeRecord(ctx, rec, await listedCompanies(ctx));
  if (!sig) return null;
  Object.assign(sig.data, { firstSeen: seen.first_seen, baseline: !!seen.baseline, researchedAt: new Date().toISOString() });
  const { score, reasons } = scoreSignal(sig as Signal, { related: [], prioritySectors: ctx.cfg.prioritySectors, clusterDays: ctx.cfg.form4.clusterDays });
  const view = fdaView({ ...sig, id: `fda-candidate:${k}` }, score, seen.baseline ? [...reasons, '+0 already public when the scanner started (no first-seen edge; never alerted or paper-traded)'] : reasons);
  ctx.db.kvSet(key, view);
  return view;
}

/** Background: research up to `max` not-yet-researched candidates, newest decisions first. */
export async function researchSome(ctx: Ctx, max = 2): Promise<number> {
  const list = await refreshCandidates(ctx);
  let n = 0;
  for (const c of list) {
    if (n >= max) break;
    const hit = ctx.db.kvGet<FdaView>(`fda:research:${c.k}`, RESEARCH_TTL);
    // Redo rule-based ratings (LLM budget was spent) after 6 hours; otherwise keep for a day.
    if (hit && !(String(hit.significanceReason).startsWith('rule-based') && Date.now() - Date.parse(hit.researchedAt ?? '') > 6 * 3_600_000 && ctx.llm.available)) continue;
    try { await researchOne(ctx, c.k, true); } catch (e) { ctx.log(`fda research ${c.k}: ${(e as Error).message}`); ctx.db.kvSet(`fda:research:${c.k}`, null); }
    n++;
  }
  return n;
}

/** For the state snapshot (sync): candidates with whatever research is cached. */
export function candidatesForState(ctx: Ctx) {
  const list = ctx.db.kvGet<{ n: number; list: Candidate[] }>('fda:candidates')?.list ?? [];
  return list.map((c) => ({ ...c, research: ctx.db.kvGet<FdaView>(`fda:research:${c.k}`, RESEARCH_TTL) ?? null }));
}
