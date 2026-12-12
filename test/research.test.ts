import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bookProbFor, devig, impliedProb, namesTeam, parseGameSlug, type Team } from '../src/data/espn.ts';
import { RESEARCH_DEFAULTS, scorecard, verdict } from '../src/bots/research.ts';
import { researchLines } from '../src/bots/polyBets.ts';

const DET: Team = { id: '5', abbr: 'DET', name: 'Red Wings', short: 'Red Wings', location: 'Detroit', display: 'Detroit Red Wings', homeAway: 'home' };
const NYR: Team = { id: '13', abbr: 'NYR', name: 'Rangers', short: 'Rangers', location: 'New York', display: 'New York Rangers', homeAway: 'away' };
// ESPN pick center for Rangers @ Red Wings, Dec 11 2026 (DraftKings).
const PC = { provider: { name: 'DraftKings' }, overUnder: 6.5, spread: -1.5, overOdds: 110, underOdds: -130,
  homeTeamOdds: { moneyLine: -135, spreadOdds: 195 }, awayTeamOdds: { moneyLine: 114, spreadOdds: -238 } };

test('game slugs map to ESPN leagues', () => {
  assert.deepEqual(parseGameSlug('nhl-nyr-det-2026-12-11'), { league: 'nhl', path: 'hockey/nhl', codes: ['nyr', 'det'], date: '2026-12-11' });
  assert.equal(parseGameSlug('cs2-one-fur-2026-12-11'), null);
  assert.equal(parseGameSlug('will-the-panthers-make-the-playoffs'), null);
});

test('American odds to no-margin probabilities', () => {
  assert.ok(Math.abs(impliedProb(-135)! - 0.5745) < 1e-3);
  assert.ok(Math.abs(impliedProb('+114')! - 0.4673) < 1e-3);
  const [h, a] = devig([impliedProb(-135), impliedProb(114)]);
  assert.ok(Math.abs(h! + a! - 1) < 1e-9 && Math.abs(h! - 0.5514) < 1e-3);
});

test('team names match outcomes', () => {
  assert.ok(namesTeam('Red Wings', DET) && !namesTeam('Red Wings', NYR));
  assert.ok(namesTeam('Detroit', DET) && namesTeam('NYR', NYR));
});

test('book probability for moneyline, spread, total; null for halves and other lines', () => {
  assert.ok(Math.abs(bookProbFor('Rangers vs. Red Wings', 'Red Wings', [DET, NYR], PC)!.prob - 0.5514) < 1e-3);
  assert.ok(Math.abs(bookProbFor('Rangers vs. Red Wings', 'Rangers', [DET, NYR], PC)!.prob - 0.4486) < 1e-3);
  const sp = bookProbFor('Spread: Red Wings (-1.5)', 'Rangers', [DET, NYR], PC)!;
  assert.equal(sp.market, 'spread'); assert.ok(sp.prob > 0.6);
  assert.equal(bookProbFor('Spread: Red Wings (-2.5)', 'Red Wings', [DET, NYR], PC), null);
  assert.equal(bookProbFor('Rangers vs. Red Wings: O/U 6.5', 'Over', [DET, NYR], PC)!.market, 'total');
  assert.equal(bookProbFor('Rangers vs. Red Wings: O/U 5.5', 'Over', [DET, NYR], PC), null);
  assert.equal(bookProbFor('Rangers vs. Red Wings: 1H O/U 3.5', 'Over', [DET, NYR], PC), null);
  assert.ok(Math.abs(bookProbFor('Will Detroit Red Wings win on 2026-12-11?', 'No', [DET, NYR], PC)!.prob - 0.4486) < 1e-3);
});

test('verdict: books veto when their fair price is 2+ pts below Polymarket; analyst never by default', () => {
  const o = RESEARCH_DEFAULTS;
  assert.equal(verdict({ bookProb: 0.551, llmProb: 0.30, bookSrc: 'DraftKings' }, 0.535, o).veto, null); // the Red Wings BUY: books +1.6
  assert.equal(verdict({ bookProb: 0.551, llmProb: 0.30, bookSrc: 'DraftKings' }, 0.535, o).book, 'supports');
  assert.equal(verdict({ bookProb: 0.551, llmProb: 0.30, bookSrc: 'DraftKings' }, 0.535, o).llm, 'against');
  assert.match(verdict({ bookProb: 0.50, llmProb: null, bookSrc: 'DraftKings' }, 0.535, o).veto!, /DraftKings fair price 50\.0%/);
  assert.match(verdict({ bookProb: null, llmProb: 0.30, bookSrc: null }, 0.535, { ...o, llmVeto: true }).veto!, /analyst/);
  assert.equal(verdict(null, 0.5, o).veto, null);
});

test('scorecard compares Brier scores on settled markets', () => {
  const c = scorecard([{ price: 0.6, bookProb: 0.65, llmProb: 0.4, won: true }, { price: 0.5, bookProb: 0.45, llmProb: null, won: false }, { price: 0.5, bookProb: 0.5, llmProb: 0.5, won: null }]);
  assert.equal(c.books.n, 2); assert.equal(c.analyst.n, 1);
  assert.ok(c.books.brier! < c.books.market!);
  assert.ok(c.analyst.brier! > c.analyst.market!);
});

test('BUY message research lines', () => {
  const lines = researchLines({ bookProb: 0.551, bookSrc: 'DraftKings', bookMarket: 'moneyline', llmProb: 0.46, llmConf: 'low', llmSummary: 'Close game.', llmRisks: 'Goalie news.',
    llmFactors: [{ factor: 'Goaltending', favors: 'side', note: 'Tarasov .909' }, { factor: 'Form', favors: 'other', note: '5 straight losses' }, { factor: 'Coaching', favors: 'neutral', note: '' }] } as any, 0.535);
  assert.match(lines[0], /Books \(DraftKings, moneyline\): fair 55\.1% vs 53\.5% here, \+1\.6 pts/);
  assert.match(lines[1], /Analyst \(low confidence\): 46%, -7\.5 pts/);
  assert.equal(lines.filter((l) => l.startsWith('  ')).length, 2);
});
