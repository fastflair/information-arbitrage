import { test } from 'node:test';
import assert from 'node:assert/strict';
import { betGuide, howToBetLines, howToSellLine } from '../src/data/betGuide.ts';

test('totals: line, side and winning score', () => {
  const g = betGuide('Oilers vs. Senators: O/U 6.5', 'Under');
  assert.equal(g.kind, 'total');
  assert.match(g.find, /UNDER 6\.5/);
  assert.match(g.wins, /6 or less/);
  assert.match(betGuide('Rockets vs. Clippers: 1H O/U 113.5', 'Over').wins, /114 or more \(1st half only\)/);
});

test('spread: underdog and favourite sides', () => {
  const dog = betGuide('Spread: Iowa Hawkeyes (-2.5)', 'Iowa State Cyclones');
  assert.match(dog.find, /Iowa State Cyclones \+2\.5/);
  assert.match(dog.wins, /lose by 2 or fewer/);
  const fav = betGuide('Spread: Iowa Hawkeyes (-2.5)', 'Iowa Hawkeyes');
  assert.match(fav.find, /Iowa Hawkeyes -2\.5/);
  assert.match(fav.wins, /by 3 or more/);
});

test('draw, map, moneyline, combo', () => {
  assert.equal(betGuide('Will LD Alajuelense vs. Deportivo Saprissa end in a draw?', 'Yes').kind, 'draw');
  const map = betGuide('Counter-Strike: Voca vs Marsborne - Map 2 Winner', 'Voca');
  assert.equal(map.kind, 'segment');
  assert.match(map.wins, /Voca win Map 2/);
  assert.equal(betGuide('Rangers vs. Red Wings', 'Red Wings').kind, 'winner');
  assert.equal(betGuide('Spread: SC Freiburg (-1.5) AND Will Celtic FC win?', 'Yes').kind, 'combo');
});

test('order and sell lines', () => {
  const l = howToBetLines('Oilers vs. Senators: O/U 6.5', 'Under', 0.595);
  assert.match(l[2], /59\.5¢ or lower.*168 shares/);
  assert.match(howToSellLine('Oilers vs. Senators: O/U 6.5', 'Under', 0.62), /Under 6\.5 position.*62¢/);
});
