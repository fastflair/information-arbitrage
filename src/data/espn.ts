/**
 * ESPN's public site API (no key): find the game behind a Polymarket sports market, its sportsbook odds
 * (DraftKings via ESPN's pick center) and a fact sheet for the research step: records, recent form,
 * injuries, stat leaders and the season series.
 *
 * Polymarket game slugs look like `nhl-nyr-det-2026-12-11`: league, two team codes, date.
 */
import { getJson } from '../lib/http.ts';

const BASE = 'https://site.api.espn.com/apis/site/v2/sports';
/** Polymarket slug prefix → ESPN sport/league path. */
export const ESPN_LEAGUES: Record<string, string> = {
  nhl: 'hockey/nhl', nba: 'basketball/nba', wnba: 'basketball/wnba', nfl: 'football/nfl', mlb: 'baseball/mlb',
  cbb: 'basketball/mens-college-basketball', cwbb: 'basketball/womens-college-basketball', cfb: 'football/college-football',
  epl: 'soccer/eng.1', lal: 'soccer/esp.1', es2: 'soccer/esp.2', sea: 'soccer/ita.1', bun: 'soccer/ger.1', fl1: 'soccer/fra.1',
  ucl: 'soccer/uefa.champions', uel: 'soccer/uefa.europa', mls: 'soccer/usa.1', mex: 'soccer/mex.1', por: 'soccer/por.1',
};

export interface GameRef { league: string; path: string; date: string; codes: [string, string] }
/** Pure: league, date and the two team codes of a game slug; null for anything else. */
export function parseGameSlug(slug: string): GameRef | null {
  const m = /^([a-z0-9]+)-([a-z0-9]+)-([a-z0-9]+)-(\d{4}-\d{2}-\d{2})/.exec(slug ?? '');
  if (!m || !ESPN_LEAGUES[m[1]]) return null;
  return { league: m[1], path: ESPN_LEAGUES[m[1]], codes: [m[2], m[3]], date: m[4] };
}

const norm = (s: string) => (s ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9 ]/g, ' ').replace(/\b(fc|afc|cf|sc|the)\b/g, ' ').replace(/\s+/g, ' ').trim();
export interface Team { id: string; abbr: string; name: string; short: string; location: string; display: string; homeAway: 'home' | 'away'; record?: string; homeRecord?: string; awayRecord?: string }
/** Pure: does a piece of text (an outcome, a title fragment) name this team? */
export function namesTeam(text: string, t: Pick<Team, 'abbr' | 'name' | 'short' | 'location' | 'display'>): boolean {
  const x = norm(text);
  if (!x) return false;
  return [t.display, t.name, t.short, `${t.location} ${t.name}`].map(norm).filter(Boolean).some((n) => n === x || n.includes(x) && x.length >= 4 || x.includes(n) && n.length >= 4)
    || norm(t.abbr) === x;
}
const codeMatch = (code: string, abbr: string) => { const a = abbr.toLowerCase(), c = code.toLowerCase(); return a === c || (c.length >= 2 && (a.startsWith(c) || c.startsWith(a))); };

const team = (c: any): Team => ({
  id: String(c.team?.id ?? c.id), abbr: c.team?.abbreviation ?? '', name: c.team?.name ?? c.team?.nickname ?? '', short: c.team?.shortDisplayName ?? '', location: c.team?.location ?? '',
  display: c.team?.displayName ?? '', homeAway: c.homeAway,
  record: c.records?.find((r: any) => r.type === 'total' || r.name === 'overall')?.summary ?? c.records?.[0]?.summary,
  homeRecord: c.records?.find((r: any) => r.type === 'home')?.summary, awayRecord: c.records?.find((r: any) => r.type === 'road' || r.type === 'away')?.summary,
});

export interface EspnGame { id: string; path: string; name: string; date: string; status: string; /** pre | in | post */ state: string; teams: Team[] }
/** Find the ESPN game for a game slug, matching team codes or names in the market title. */
export async function findGame(slug: string, title = ''): Promise<EspnGame | null> {
  const ref = parseGameSlug(slug);
  if (!ref) return null;
  const d = new Date(`${ref.date}T12:00:00Z`);
  const days = [0, -1, 1].map((k) => new Date(d.getTime() + k * 86_400_000).toISOString().slice(0, 10).replace(/-/g, ''));
  const words = title.split(/\s+vs\.?\s+|:|\(|\)/i).map((s) => s.replace(/^will\s+|\s+win.*$/gi, '').trim()).filter((s) => s.length >= 3);
  let best: { g: EspnGame; score: number } | null = null;
  for (const day of days) {
    const extra = ref.path.includes('college') ? '&groups=50&limit=500' : '&limit=300';
    const j = await getJson<any>(`${BASE}/${ref.path}/scoreboard?dates=${day}${extra}`, { retries: 1 }).catch(() => null);
    for (const e of j?.events ?? []) {
      const comp = e.competitions?.[0];
      const teams: Team[] = (comp?.competitors ?? []).map(team);
      if (teams.length !== 2) continue;
      let score = 0;
      for (const code of ref.codes) if (teams.some((t) => codeMatch(code, t.abbr))) score++;
      for (const w of words) if (teams.some((t) => namesTeam(w, t))) score++;
      if (score >= 2 && (!best || score > best.score)) best = { score, g: { id: String(e.id), path: ref.path, name: e.name, date: e.date, status: e.status?.type?.shortDetail ?? '', state: e.status?.type?.state ?? 'pre', teams } };
    }
    if (best && best.score >= 3) break;
  }
  return best?.g ?? null;
}

/** Pure: American odds → implied probability (with the bookmaker's margin). */
export function impliedProb(american: number | string | null | undefined): number | null {
  const a = typeof american === 'string' ? Number(american.replace(/[^\d.+-]/g, '')) : american;
  if (a == null || !Number.isFinite(a) || a === 0) return null;
  return a < 0 ? -a / (-a + 100) : 100 / (a + 100);
}
/** Pure: remove the margin from a set of implied probabilities (proportional). */
export function devig(ps: Array<number | null>): Array<number | null> {
  if (ps.some((p) => p == null)) return ps.map(() => null);
  const s = (ps as number[]).reduce((a, b) => a + b, 0);
  return (ps as number[]).map((p) => p / s);
}

export interface BookLine { src: string; prob: number; line?: number | null; market: 'moneyline' | 'draw' | 'spread' | 'total' }
/**
 * Pure: the sportsbook's no-margin probability for the Polymarket side, or null when the market type or line
 * doesn't match what the book quotes. Handles "A vs. B" (outcome = a team), "Will X win…" (Yes / No),
 * "…end in a draw?", "Spread: X (-1.5)" and full-game "O/U 6.5" markets.
 */
export function bookProbFor(title: string, outcome: string, teams: Team[], pc: any): BookLine | null {
  if (!pc) return null;
  const src: string = pc.provider?.name ?? 'sportsbook';
  const home = teams.find((t) => t.homeAway === 'home'), away = teams.find((t) => t.homeAway === 'away');
  if (!home || !away) return null;
  const t = title.trim(), o = outcome.trim().toLowerCase();
  const segment = /\b(1h|2h|1st|2nd|first half|second half|q[1-4]|quarter|period|p[1-3]|inning|set|map|game \d|f5)\b/i.test(t);
  const ml = devig([impliedProb(pc.homeTeamOdds?.moneyLine), impliedProb(pc.awayTeamOdds?.moneyLine), pc.drawOdds?.moneyLine != null ? impliedProb(pc.drawOdds.moneyLine) : null].filter((_, i) => i < 2 || pc.drawOdds?.moneyLine != null));
  const pHome = ml[0], pAway = ml[1], pDraw = ml.length > 2 ? ml[2] : null;
  const yesNo = o === 'yes' || o === 'no';
  const flip = (p: number | null) => (p == null ? null : o === 'no' ? 1 - p : p);

  if (/^spread\b/i.test(t) && !segment) {
    const m = /spread:?\s*(.+?)\s*\(([+-]?\d+(?:\.\d+)?)\)/i.exec(t);
    if (!m || pc.spread == null) return null;
    const named = namesTeam(m[1], home) ? home : namesTeam(m[1], away) ? away : null;
    const line = Number(m[2]);
    if (!named) return null;
    const bookLine = named === home ? Number(pc.spread) : -Number(pc.spread);
    if (Math.abs(bookLine - line) > 1e-9) return null;
    const [ph, pa] = devig([impliedProb(pc.homeTeamOdds?.spreadOdds), impliedProb(pc.awayTeamOdds?.spreadOdds)]);
    const pNamed = named === home ? ph : pa;
    if (pNamed == null) return null;
    const outcomeIsNamed = namesTeam(outcome, named) || o === 'yes';
    return { src, market: 'spread', line, prob: outcomeIsNamed ? pNamed : 1 - pNamed };
  }
  if (/\bO\/U\b|over\/under|total/i.test(t) && !segment) {
    const m = /(\d+(?:\.\d+)?)\s*$/.exec(t.replace(/\?$/, ''));
    if (!m || pc.overUnder == null || Number(m[1]) !== Number(pc.overUnder)) return null;
    const [pOver, pUnder] = devig([impliedProb(pc.overOdds), impliedProb(pc.underOdds)]);
    if (pOver == null || pUnder == null) return null;
    if (o === 'over') return { src, market: 'total', line: Number(m[1]), prob: pOver };
    if (o === 'under') return { src, market: 'total', line: Number(m[1]), prob: pUnder };
    return null;
  }
  if (segment || /:/.test(t) && !/^will\b/i.test(t)) return null; // props, halves, maps…
  if (/draw/i.test(t) && yesNo) return pDraw == null ? null : { src, market: 'draw', prob: flip(pDraw)! };
  if (/^will\b/i.test(t) && yesNo) {
    const who = t.replace(/^will\s+/i, '').replace(/\s+win\b.*$/i, '');
    const p = namesTeam(who, home) ? pHome : namesTeam(who, away) ? pAway : null;
    return p == null ? null : { src, market: 'moneyline', prob: flip(p)! };
  }
  if (/\bvs\.?\b/i.test(t)) {
    const p = namesTeam(outcome, home) ? pHome : namesTeam(outcome, away) ? pAway : null;
    return p == null ? null : { src, market: 'moneyline', prob: p };
  }
  return null;
}

const score = (c: any) => Number(c?.score?.value ?? c?.score?.displayValue ?? c?.score ?? NaN);
/** Last N completed games of a team: "W 4-2 vs NJ" lines, oldest first. */
async function recentForm(path: string, teamId: string, n = 10): Promise<string[]> {
  const j = await getJson<any>(`${BASE}/${path}/teams/${teamId}/schedule`, { retries: 1 }).catch(() => null);
  const done = (j?.events ?? []).filter((e: any) => e.competitions?.[0]?.status?.type?.completed).slice(-n);
  return done.map((e: any) => {
    const cs = e.competitions[0].competitors;
    const me = cs.find((c: any) => String(c.team?.id ?? c.id) === teamId), op = cs.find((c: any) => c !== me);
    if (!me || !op) return '';
    const a = score(me), b = score(op);
    return `${e.date.slice(0, 10)} ${me.winner ? 'W' : a === b ? 'T' : 'L'} ${a}-${b} ${me.homeAway === 'home' ? 'vs' : '@'} ${op.team?.abbreviation ?? '?'}`;
  }).filter(Boolean);
}

export interface GameFacts { game: EspnGame; pickcenter: any | null; facts: string; sources: string[] }
/** Fact sheet for one game (all public ESPN data), plus its pick-center odds. */
export async function gameFacts(g: EspnGame): Promise<GameFacts> {
  const s = await getJson<any>(`${BASE}/${g.path}/summary?event=${g.id}`, { retries: 1 }).catch(() => null);
  const pc = s?.pickcenter?.[0] ?? null;
  const lines: string[] = [`Game: ${g.name} · ${g.date} · status ${g.status}`];
  for (const t of g.teams) {
    lines.push(`\n${t.display} (${t.homeAway === 'home' ? 'HOME' : 'AWAY'}) · record ${t.record ?? '?'}${t.homeRecord ? ` · home ${t.homeRecord}` : ''}${t.awayRecord ? ` · away ${t.awayRecord}` : ''}`);
    const form = await recentForm(g.path, t.id);
    if (form.length) {
      const w = form.filter((x) => x.split(' ')[1] === 'W').length;
      lines.push(`  Last ${form.length}: ${w}-${form.length - w} · ${form.join(' | ')}`);
    }
    const inj = (s?.injuries ?? []).find((x: any) => String(x.team?.id) === t.id)?.injuries ?? [];
    if (inj.length) lines.push(`  Injuries: ${inj.slice(0, 12).map((x: any) => `${x.athlete?.displayName} (${x.athlete?.position?.abbreviation ?? x.athlete?.position?.displayName ?? '?'}) ${x.status}${x.details?.type ? ` – ${x.details.type}` : ''}`).join('; ')}`);
    const ld = (s?.leaders ?? []).find((x: any) => String(x.team?.id) === t.id)?.leaders ?? [];
    const lead = ld.slice(0, 5).map((c: any) => `${c.displayName}: ${c.leaders?.[0]?.athlete?.displayName ?? '?'} ${c.leaders?.[0]?.displayValue ?? ''}`).filter((x: string) => !/\?\s*$/.test(x));
    if (lead.length) lines.push(`  Leaders: ${lead.join('; ')}`);
  }
  const ss = s?.seasonseries?.[0];
  if (ss?.summary) lines.push(`\nSeason series: ${ss.summary}`);
  const prob = (s?.header?.competitions?.[0]?.competitors ?? []).flatMap((c: any) => (c.probables ?? []).map((p: any) => `${c.team?.abbreviation} ${p.displayName ?? p.shortDisplayName}: ${p.athlete?.displayName ?? '?'}`));
  if (prob.length) lines.push(`Probable starters: ${prob.join('; ')}`);
  return { game: g, pickcenter: pc, facts: lines.join('\n'), sources: [`https://www.espn.com/${g.path.startsWith('soccer') ? 'soccer' : g.path.split('/')[1]}/game/_/gameId/${g.id}`] };
}
