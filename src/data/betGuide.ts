/**
 * Plain-English "how to place this bet" lines for Telegram posts. Polymarket titles name the market
 * type in a compact form ("Sharks vs. Kings: O/U 7.5", "Spread: Texans (-3.5)", "Map 2 Winner"), which is
 * hard to find on polymarket.us without knowing which tab and line to pick. Pure: title + outcome in, text out.
 */

export interface BetGuide {
  /** Short name of the market type. */
  kind: 'winner' | 'total' | 'spread' | 'draw' | 'segment' | 'combo' | 'yesno';
  /** Where to find it and what to pick. */
  find: string;
  /** When the bet wins. */
  wins: string;
}

const SEGMENT = /\b(1h|2h|1st half|2nd half|first half|second half|q[1-4]|1st quarter|period|p[1-3]|inning|f5|map \d|game \d|set \d)\b/i;

function segmentOf(t: string): string | null {
  const m = SEGMENT.exec(t);
  if (!m) return null;
  const s = m[1].toLowerCase();
  if (s === '1h' || /1st half|first half/.test(s)) return '1st half';
  if (s === '2h' || /2nd half|second half/.test(s)) return '2nd half';
  return m[1].replace(/^./, (c) => c.toUpperCase());
}

/** "Sharks vs. Kings: O/U 7.5" → ["Sharks", "Kings"]. */
function teamsOf(t: string): [string, string] | null {
  const m = /^(?:[^:]*:\s*(?=.*\bvs\b))?(.+?)\s+vs\.?\s+(.+?)(?:\s+-\s|:|\s\(|$)/i.exec(t);
  return m ? [m[1].trim(), m[2].trim()] : null;
}

export function betGuide(title: string, outcome: string): BetGuide {
  const t = title.trim(), o = outcome.trim();
  const seg = segmentOf(t);
  const segNote = seg ? ` (${seg} only)` : '';

  if (/\bAND\b/.test(t)) {
    return { kind: 'combo', find: 'This is a multi-leg combo (parlay) market. polymarket.us usually does not list these: skip it unless you find the exact same combo.', wins: 'Wins only if every leg wins.' };
  }

  const total = /\bO\/U\s*(\d+(?:\.\d+)?)|over\/under\s*(\d+(?:\.\d+)?)|total[^0-9]*(\d+(?:\.\d+)?)/i.exec(t);
  if (total && /^(over|under)$/i.test(o)) {
    const line = Number(total[1] ?? total[2] ?? total[3]);
    const what = /games total/i.test(t) ? 'number of maps/games played' : 'total score (both teams added together)';
    const under = Math.floor(line), over = Math.ceil(line);
    const isHalf = line % 1 !== 0;
    const wins = /^over$/i.test(o)
      ? (isHalf ? `Wins if the ${what} is ${over} or more${segNote}.` : `Wins if the ${what} is over ${line}${segNote}; exactly ${line} follows the market's rules.`)
      : (isHalf ? `Wins if the ${what} is ${under} or less${segNote}.` : `Wins if the ${what} is under ${line}${segNote}; exactly ${line} follows the market's rules.`);
    return {
      kind: 'total',
      find: `Totals (Over/Under) market${segNote}: on the game page open Totals / O/U, find the ${line} line and pick ${o.toUpperCase()} ${line}. Other lines (e.g. ${line - 1} or ${line + 1}) are different bets: if ${line} isn't listed, skip it.`,
      wins,
    };
  }

  const spread = /spread:?\s*(.+?)\s*\(([+-]?\d+(?:\.\d+)?)\)/i.exec(t);
  if (spread) {
    const named = spread[1].trim(), n = Math.abs(Number(spread[2]));
    const fav = Number(spread[2]) < 0;
    const pickNamed = o.toLowerCase() === named.toLowerCase();
    const pickLine = pickNamed ? `${named} ${fav ? '-' : '+'}${n}` : `${o} ${fav ? '+' : '-'}${n}`;
    const margin = Math.floor(n) + 1;
    const wins = (pickNamed === fav)
      ? `Wins if ${pickNamed ? named : o} win${n % 1 ? ` by ${margin} or more` : ` by more than ${n}`}${segNote}. A narrower win loses.`
      : `Wins if ${pickNamed ? named : o} win outright, or lose by ${n % 1 ? `${Math.floor(n)} or fewer` : `less than ${n}`}${segNote}.`;
    return { kind: 'spread', find: `Spread (handicap) market${segNote}: on the game page open Spread, find the ${n} line and pick ${pickLine}. A different line is a different bet: if ${n} isn't listed, skip it.`, wins };
  }

  if (/draw/i.test(t) && /^(yes|no)$/i.test(o)) {
    const tm = teamsOf(t.replace(/^will\s+/i, '').replace(/\s+end in a draw\??$/i, ''));
    const game = tm ? `${tm[0]} vs. ${tm[1]}` : 'the match';
    return {
      kind: 'draw',
      find: `Match result (3-way) market: on the ${game} page pick ${/^yes$/i.test(o) ? 'DRAW (Yes)' : '"No" on Draw'}${segNote}.`,
      wins: /^yes$/i.test(o) ? `Wins if the match ends level after regular time (no extra time or penalties).` : `Wins if either team wins in regular time.`,
    };
  }

  if (/^(yes|no)$/i.test(o)) {
    return { kind: 'yesno', find: `Yes/No market: open the market and buy ${o.toUpperCase()}${segNote}.`, wins: `Wins if the answer to "${t}" is ${o}.` };
  }

  const tm = teamsOf(t);
  if (seg) {
    return { kind: 'segment', find: `${seg} winner market: on the ${tm ? `${tm[0]} vs. ${tm[1]}` : 'game'} page find the ${seg} winner market and pick ${o}. Only ${seg} counts, not the full game/series.`, wins: `Wins if ${o} win ${seg}.` };
  }
  return {
    kind: 'winner',
    find: `Game winner (moneyline): on the ${tm ? `${tm[0]} vs. ${tm[1]}` : 'game'} page pick ${o} to win.`,
    wins: `Wins if ${o} win the game (overtime/extra-time counts as Polymarket's rules for the market say).`,
  };
}

/** Telegram lines: what to pick, when it wins, and the order. */
export function howToBetLines(title: string, outcome: string, price: number): string[] {
  const g = betGuide(title, outcome);
  const c = (price * 100).toFixed(1).replace(/\.0$/, '');
  const shares = Math.floor(100 / price);
  return [
    `How to bet: ${g.find}`,
    `${g.wins} Each share pays $1 if it wins, $0 if not.`,
    `Price: buy at up to ${c}¢ (e.g. $100 ≈ ${shares} shares → $${shares} if it wins, $0 if it loses).`,
  ];
}

/** Telegram line for a SELL. */
export function howToSellLine(title: string, outcome: string, price: number): string {
  const g = betGuide(title, outcome);
  const c = (price * 100).toFixed(1).replace(/\.0$/, '');
  const what = g.kind === 'total' ? `your ${outcome} ${/O\/U\s*(\d+(?:\.\d+)?)/i.exec(title)?.[1] ?? ''}`.trim() : g.kind === 'spread' ? 'your spread' : `your ${outcome}`;
  return `How to sell: on polymarket.us open ${what} position and place a limit sell at about ${c}¢ (or sell at the best bid).`;
}
