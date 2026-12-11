import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gameParts, matchUs, properWords, usEventUrl, usSearchUrl, words, type UsEvent } from '../src/data/polyUs.ts';

const ev = (s: string, title: string): UsEvent => ({ s, w: [...new Set(words(title))].join(' '), p: properWords(title).join(' '), ...(gameParts(s) ?? {}), seen: 0 });
const EVENTS = [
  ev('nhl-sj-la-2026-12-09', 'SJS Sharks vs. LAK Kings'),
  ev('cs2-envy-js-2026-12-10', 'Envy vs. Johnny Speeds'),
  ev('temp-nychigh-2026-12-10', 'Highest temperature in NYC on December 10?'),
  ev('tpoy-single-2026-12-10', 'Will a single person become TIME Person of the Year 2026?'),
  ev('kimpow-nvda-vp', 'Kimberly Powell Announced Out as NVIDIA VP of Healthcare?'),
];

test('games match on league, date and team codes (prefixes, either order)', () => {
  assert.equal(matchUs(EVENTS, 'nhl-sj-lak-2026-12-09', 'Sharks vs. Kings')?.s, 'nhl-sj-la-2026-12-09');
  assert.equal(matchUs(EVENTS, 'nhl-lak-sj-2026-12-09', 'Spread: Kings (-1.5)')?.s, 'nhl-sj-la-2026-12-09');
  assert.equal(matchUs(EVENTS, 'cs2-envy-js1-2026-12-10', 'Counter-Strike: Envy vs Johnny Speeds - Map 2 Winner')?.s, 'cs2-envy-js-2026-12-10');
  assert.equal(matchUs(EVENTS, 'nhl-sj-lak-2026-12-10', 'Sharks vs. Kings'), null); // other day
  assert.equal(matchUs(EVENTS, 'nba-sj-lak-2026-12-09', 'x'), null); // other league
});

test('other events: exact slug, or close title with the same names and numbers', () => {
  assert.equal(matchUs(EVENTS, 'kimpow-nvda-vp', 'anything')?.s, 'kimpow-nvda-vp');
  assert.equal(matchUs(EVENTS, 'will-a-single-person-become-times-2026-person-of-the-year', "Will a single person become TIME's 2026 Person of the Year?")?.s, 'tpoy-single-2026-12-10');
  assert.equal(matchUs(EVENTS, 'highest-temperature-in-shanghai-on-december-10-2026', 'Will the highest temperature in Shanghai be 9°C on December 10?'), null);
});

test('urls: games under /sports/<league>, others under /event, search fallback', () => {
  assert.equal(usEventUrl(EVENTS[0]), 'https://polymarket.us/sports/nhl/nhl-sj-la-2026-12-09');
  assert.equal(usEventUrl(EVENTS[4]), 'https://polymarket.us/event/kimpow-nvda-vp');
  assert.equal(usSearchUrl('Will Bitcoin dip to $35,000 by December 31, 2026?'), 'https://polymarket.us/search?q=Bitcoin%20dip%20to%20%2435%2C000%20by%20December%2031%2C%202026');
  assert.equal(usSearchUrl('Spread: Kings (-1.5)'), 'https://polymarket.us/search?q=Kings');
  assert.equal(usSearchUrl('Zuffa Boxing Special Event: Fury vs. Joshua (Heavyweight, Main)'), 'https://polymarket.us/search?q=Fury%20vs.%20Joshua');
});
