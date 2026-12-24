import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePtrText } from '../src/bots/congress.ts';
import { checkTicker, checkWithSearch, checkWithSec, nameScore, tickersInText } from '../src/data/tickerCheck.ts';
import { openDb } from '../src/db.ts';

// House PTR text as pdftotext -layout prints it (rows from real filings): wrapped names and amounts, a row split by a page break.
const PTR = `ID        Owner Asset                                        Transaction Date             Notification Amount                 Cap.
                                                             Type                         Date                                Gains >
                                                                                                                              $200?

          JT          ASML Holding N.V. - New York           S (partial)    12/15/2026 12/18/2026        $15,001 -
                      Registry Shares (ASML) [ST]                                                        $50,000
                      F      S     : New
                      S           O : Hern Family Foundation

          SP          3M Company Common Stock (MMM) P                       05/03/2023 05/31/2023         $1,001 - $15,000
                      [ST]
                      F      S     : New

           Franco-Nevada Corporation (FNV)        P                  01/27/2026 02/11/2026     $15,001 -
\fID   Owner Asset                                   Transaction Date                Notification Amount             Cap.
                                                   Type                            Date                            Gains >
                                                                                                                   $200?
           [ST]                                                                                 $50,000
           F       S    : New
`;

test('House PTR parser: wrapped names and amounts, owners, page breaks inside a row', () => {
  const { transactions: t, unparsed } = parsePtrText(PTR);
  assert.equal(unparsed, 0);
  assert.equal(t.length, 3);
  assert.deepEqual(t[0], { owner: 'JT', asset: 'ASML Holding N.V. - New York Registry Shares (ASML)', ticker: 'ASML', assetType: 'ST', type: 'S (partial)', date: '2026-12-15', notified: '2026-12-18', amount: '$15,001 - $50,000' });
  assert.equal(t[1].owner, 'SP'); assert.equal(t[1].ticker, 'MMM'); assert.equal(t[1].type, 'P'); assert.equal(t[1].amount, '$1,001 - $15,000');
  assert.equal(t[2].ticker, 'FNV'); assert.equal(t[2].assetType, 'ST'); assert.equal(t[2].amount, '$15,001 - $50,000'); // continued after the page header
  assert.equal(parsePtrText('Some other layout 01/02/2026 01/05/2026 maybe').unparsed, 1); // unknown layout → the LLM reads it
});

const SEC = [
  { ticker: 'TRV', cik: 86312, title: 'TRAVELERS COMPANIES, INC.' }, { ticker: 'UNH', cik: 731766, title: 'UNITEDHEALTH GROUP INC' },
  { ticker: 'GOOGL', cik: 1652044, title: 'Alphabet Inc.' }, { ticker: 'SCHW', cik: 316709, title: 'SCHWAB CHARLES CORP' },
  { ticker: 'XOM', cik: 34088, title: 'ExxonMobil Holdings Corp' }, { ticker: 'BNY', cik: 1390777, title: 'Bank of New York Mellon Corp' },
  { ticker: 'MCD', cik: 63908, title: 'MCDONALDS CORP' }, { ticker: 'BRK-B', cik: 1067983, title: 'BERKSHIRE HATHAWAY INC' },
];

test('ticker check: names compared by whole words in any order; SEC confirms, never corrects on a name alone', () => {
  assert.equal(nameScore('The Travelers Companies, Inc. Common Stock (TRV) [ST]', 'TRAVELERS COMPANIES, INC.'), 1);
  assert.equal(nameScore('Charles Schwab Corporation', 'SCHWAB CHARLES CORP'), 1);
  assert.equal(nameScore('Exxon Mobil Corporation Common Stock', 'ExxonMobil Holdings Corp'), 1);
  assert.equal(nameScore("McDonald's Corporation Common Stock", 'MCDONALDS CORP'), 1);
  assert.equal(nameScore('United States Steel Corporation', 'UNITEDHEALTH GROUP INC'), 0); // no prefix matches
  assert.equal(checkWithSec('TRV', 'The Travelers Companies, Inc. Common Stock', SEC)?.status, 'ok');
  assert.equal(checkWithSec('GOOG', 'Alphabet Inc. - Class C Capital Stock', SEC)?.status, 'ok'); // a share class
  assert.equal(checkWithSec('BRK.B', 'Berkshire Hathaway Inc. New', SEC)?.status, 'ok');
  assert.equal(checkWithSec('TRY', 'The Travelers Companies, Inc. Common Stock', SEC), null); // OCR misread: to the web
  assert.equal(checkWithSec('X', 'United States Steel Corporation Common Stock', SEC), null); // delisted: not "corrected" to UNH
});

test('ticker check: web results correct a misread ticker only to an SEC-listed one with a matching name; cached', async () => {
  assert.deepEqual(tickersInText(['The Travelers Companies (NYSE: TRV) reported…', 'TRV stock (TRV) XNYS', 'Listed on NYSE (NYSE)']), ['TRV']);
  const fixed = checkWithSearch('TRY', 'The Travelers Companies, Inc. Common Stock', ['The Travelers Companies, Inc. (NYSE: TRV) is an insurer'], SEC);
  assert.equal(fixed?.status, 'corrected'); assert.equal(fixed?.ticker, 'TRV');
  assert.equal(checkWithSearch('BK', 'The Bank of New York Mellon Corporation', ['BNY (NYSE: BNY), formerly BK'], SEC)?.ticker, 'BNY');
  assert.equal(checkWithSearch('ARIS', 'Aris Water Solutions, Inc.', ['Aris Water Solutions (NYSE: ARIS) agreed to be acquired'], SEC)?.status, 'ok');
  assert.equal(checkWithSearch('X', 'United States Steel', ['Nippon Steel completes U.S. Steel deal (UNH)'], SEC), null); // never to an unrelated name
  const db = openDb(':memory:'); let searches = 0;
  const search = async () => { searches++; return [{ title: 'Travelers (NYSE: TRV)', snippet: '' }]; };
  assert.equal((await checkTicker(db, 'TRY', 'The Travelers Companies, Inc.', SEC, search)).ticker, 'TRV');
  await checkTicker(db, 'TRY', 'The Travelers Companies, Inc.', SEC, search);
  assert.equal(searches, 1); // cached
  assert.equal((await checkTicker(db, 'MCD', "McDonald's Corporation", SEC, search)).via, 'sec'); // no search when SEC confirms
  assert.equal(searches, 1);
  assert.equal((await checkTicker(db, 'ZZZ', 'Unknown Holdings', SEC, async () => [])).status, 'unverified'); // kept, never dropped
});

test('backfill re-read: a stored trade matches its re-read copy despite spacing and ticker punctuation', async () => {
  const { tradeKey } = await import('../src/backfill.ts');
  assert.equal(tradeKey('20030891', '2024-11-07', 'buy', '$100,001 -  $250,000', 'BRK.B'), tradeKey('20030891', '2024-11-07', 'buy', '$100,001 - $250,000', 'brkb'));
  assert.notEqual(tradeKey('20030891', '2024-11-07', 'buy', '$15,001 - $50,000', 'NVDA'), tradeKey('20030891', '2024-11-07', 'buy', '$50,001 - $100,000', 'NVDA'));
});
