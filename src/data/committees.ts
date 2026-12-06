/** Current members of Congress and their committee seats (public-domain @unitedstates/congress-legislators data). */
import type { DB } from '../db.ts';
import { getJson } from '../lib/http.ts';

const BASE = 'https://unitedstates.github.io/congress-legislators';
const DAY = 86_400_000;

export interface Member { bioguide: string; first: string; last: string; chamber: 'rep' | 'sen'; state: string; committees: string[]; committeeNames: string[] }

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, '');

export async function loadMembers(db: DB): Promise<Member[]> {
  const cached = db.kvGet<Member[]>('congress:members', DAY);
  if (cached) return cached;
  const [legislators, membership, committees] = await Promise.all([
    getJson<any[]>(`${BASE}/legislators-current.json`),
    getJson<Record<string, Array<{ bioguide: string }>>>(`${BASE}/committee-membership-current.json`),
    getJson<any[]>(`${BASE}/committees-current.json`),
  ]);
  const names = new Map<string, string>();
  for (const c of committees) {
    names.set(c.thomas_id, c.name);
    for (const s of c.subcommittees ?? []) names.set(c.thomas_id + s.thomas_id, `${c.name}: ${s.name}`);
  }
  const seats = new Map<string, string[]>();
  for (const [cid, list] of Object.entries(membership)) for (const m of list) seats.set(m.bioguide, [...(seats.get(m.bioguide) ?? []), cid]);
  const members: Member[] = legislators.map((l) => {
    const term = l.terms.at(-1);
    const committeesOf = seats.get(l.id.bioguide) ?? [];
    return {
      bioguide: l.id.bioguide, first: l.name.first, last: l.name.last, chamber: term.type, state: term.state,
      committees: committeesOf, committeeNames: committeesOf.filter((c) => c.length === 4).map((c) => names.get(c) ?? c),
    };
  });
  db.kvSet('congress:members', members);
  return members;
}

/** Match a filer by last name (+ state when known, + first-name prefix to break ties). */
export function findMember(members: Member[], q: { first: string; last: string; state?: string; chamber?: 'rep' | 'sen' }): Member | null {
  const last = norm(q.last), first = norm(q.first);
  let cands = members.filter((m) => norm(m.last) === last || norm(m.last).endsWith(last) || last.endsWith(norm(m.last)));
  if (q.chamber) cands = cands.filter((m) => m.chamber === q.chamber);
  if (q.state && cands.length > 1) { const s = cands.filter((m) => m.state === q.state); if (s.length) cands = s; }
  if (cands.length > 1 && first) { const f = cands.filter((m) => norm(m.first).startsWith(first.slice(0, 3)) || first.startsWith(norm(m.first).slice(0, 3))); if (f.length) cands = f; }
  return cands.length === 1 ? cands[0] : null;
}
