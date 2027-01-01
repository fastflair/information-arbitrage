/** Local SQLite (node:sqlite, no native deps): seen ids, signals, whale trades, caches, LLM usage. */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Scored, Signal } from './types.ts';

export type DB = ReturnType<typeof openDb>;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 10000;
CREATE TABLE IF NOT EXISTS seen (source TEXT NOT NULL, id TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (source, id));
CREATE TABLE IF NOT EXISTS signals (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, detected_at TEXT NOT NULL, event_date TEXT, filed_date TEXT,
  actor TEXT, role TEXT, ticker TEXT, market_id TEXT, subject TEXT, side TEXT, usd_min REAL, usd_max REAL,
  price REAL, sector TEXT, link TEXT, data TEXT, score INTEGER, reasons TEXT, alerted_at TEXT
);
CREATE INDEX IF NOT EXISTS signals_ticker ON signals (ticker, detected_at);
CREATE INDEX IF NOT EXISTS signals_detected ON signals (detected_at);
CREATE TABLE IF NOT EXISTS whale_trades (
  tx TEXT NOT NULL, token_id TEXT NOT NULL, wallet TEXT NOT NULL, condition_id TEXT, outcome TEXT, side TEXT,
  size REAL, price REAL, ts INTEGER, title TEXT, slug TEXT, event_slug TEXT, PRIMARY KEY (tx, token_id, wallet)
);
CREATE INDEX IF NOT EXISTS whale_trades_ts ON whale_trades (ts);
CREATE TABLE IF NOT EXISTS military_bets (wallet TEXT NOT NULL, token_id TEXT NOT NULL, condition_id TEXT NOT NULL, title TEXT, outcome TEXT, slug TEXT, event_slug TEXT,
  theater TEXT NOT NULL, direction TEXT NOT NULL, usd REAL NOT NULL, shares REAL NOT NULL, first_ts INTEGER NOT NULL, last_ts INTEGER NOT NULL, age_hours REAL NOT NULL, PRIMARY KEY (wallet, token_id));
CREATE INDEX IF NOT EXISTS military_bets_ts ON military_bets (last_ts);
CREATE TABLE IF NOT EXISTS watchlist (wallet TEXT PRIMARY KEY, rank INTEGER, pnl REAL, volume REAL, name TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS llm_usage (day TEXT PRIMARY KEY, tokens INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS counters (day TEXT NOT NULL, key TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, key));
CREATE TABLE IF NOT EXISTS dip_paper (id TEXT PRIMARY KEY, ticker TEXT NOT NULL, signal_id TEXT NOT NULL, source TEXT, seen_at TEXT NOT NULL, status TEXT NOT NULL,
  i0_date TEXT, entry_date TEXT, entry_price REAL, exit_date TEXT, exit_price REAL, exit_reason TEXT, ret REAL, days INTEGER, updated_at TEXT);
CREATE INDEX IF NOT EXISTS dip_paper_ticker ON dip_paper (ticker, seen_at);
CREATE TABLE IF NOT EXISTS picks (id INTEGER PRIMARY KEY AUTOINCREMENT, ticker TEXT NOT NULL, found_at TEXT NOT NULL, entry_date TEXT NOT NULL, entry_price REAL NOT NULL,
  shares REAL NOT NULL, cost REAL NOT NULL, peak REAL NOT NULL, score INTEGER, setup TEXT, why TEXT, status TEXT NOT NULL DEFAULT 'open',
  exit_at TEXT, exit_date TEXT, exit_price REAL, exit_reason TEXT, ret REAL, days INTEGER, last_price REAL, last_at TEXT, notes TEXT NOT NULL DEFAULT '[]');
CREATE INDEX IF NOT EXISTS picks_status ON picks (status, ticker);
CREATE TABLE IF NOT EXISTS buy_signals (id INTEGER PRIMARY KEY AUTOINCREMENT, ticker TEXT NOT NULL, day0 TEXT NOT NULL, session TEXT NOT NULL, at TEXT NOT NULL,
  price REAL, score INTEGER, setup TEXT, why TEXT, bought INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS buy_signals_ticker ON buy_signals (ticker, at);
CREATE TABLE IF NOT EXISTS pick_nav (day TEXT PRIMARY KEY, value REAL NOT NULL, cash REAL NOT NULL, spy REAL, positions INTEGER NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS poly_bets (id INTEGER PRIMARY KEY AUTOINCREMENT, token_id TEXT NOT NULL, condition_id TEXT NOT NULL, title TEXT, outcome TEXT, event_slug TEXT,
  opened_at TEXT NOT NULL, entry REAL NOT NULL, target REAL, edge_left REAL, wallets TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'open',
  closed_at TEXT, exit_price REAL, exit_reason TEXT, ret REAL, last_price REAL, last_at TEXT, peak REAL, held_pct INTEGER);
CREATE INDEX IF NOT EXISTS poly_bets_status ON poly_bets (status, token_id);
CREATE TABLE IF NOT EXISTS poly_research (token_id TEXT PRIMARY KEY, condition_id TEXT NOT NULL, title TEXT, outcome TEXT, slug TEXT, kind TEXT,
  at TEXT NOT NULL, price REAL, book_prob REAL, book_src TEXT, book_market TEXT, book_at TEXT, llm_prob REAL, llm_conf TEXT, llm_summary TEXT,
  llm_factors TEXT, llm_risks TEXT, llm_model TEXT, llm_at TEXT, sources TEXT, error TEXT, won INTEGER);
CREATE TABLE IF NOT EXISTS silver_series (series TEXT NOT NULL, day TEXT NOT NULL, value REAL NOT NULL, derived INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (series, day));
CREATE TABLE IF NOT EXISTS mm_fills (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, market TEXT, token_id TEXT, outcome TEXT, side TEXT, price REAL, size REAL);
`;

const rowToSignal = (r: Record<string, any>): Scored => ({
  id: r.id, source: r.source, detectedAt: r.detected_at, eventDate: r.event_date, filedDate: r.filed_date,
  actor: r.actor, role: r.role, ticker: r.ticker, marketId: r.market_id, subject: r.subject, side: r.side,
  usdMin: r.usd_min, usdMax: r.usd_max, price: r.price, sector: r.sector, link: r.link,
  data: JSON.parse(r.data ?? '{}'), score: r.score ?? 0, reasons: JSON.parse(r.reasons ?? '[]'),
});

export function openDb(dataDir: string, file = 'monitor.db') {
  if (dataDir !== ':memory:') mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(dataDir === ':memory:' ? ':memory:' : join(dataDir, file));
  db.exec(SCHEMA);
  for (const col of ['tags TEXT', 'stats TEXT', 'recent_trades INTEGER']) { try { db.exec(`ALTER TABLE watchlist ADD COLUMN ${col}`); } catch { /* exists */ } }
  // poly_bets.notify: 1 = this bet's alerts go to Telegram (its BUY did), 0 = dashboard only (opened while BUY alerts were paused).
  try { db.exec('ALTER TABLE poly_bets ADD COLUMN notify INTEGER NOT NULL DEFAULT 1'); } catch { /* exists */ }
  try { db.exec('ALTER TABLE llm_usage ADD COLUMN local_tokens INTEGER NOT NULL DEFAULT 0'); } catch { /* exists */ }
  // military_bets.hedged: 1 = the account bought both directions in this theater; kept on record, never counted.
  try { db.exec('ALTER TABLE military_bets ADD COLUMN hedged INTEGER NOT NULL DEFAULT 0'); } catch { /* exists */ }
  // picks.added_at: when the paper portfolio bought more of a winner (picks.entry.addAtPct); entry_price is then the average.
  try { db.exec('ALTER TABLE picks ADD COLUMN added_at TEXT'); } catch { /* exists */ }
  const now = () => new Date().toISOString();

  return {
    raw: db,
    close: () => db.close(),

    isSeen: (source: string, id: string) => !!db.prepare('SELECT 1 FROM seen WHERE source = ? AND id = ?').get(source, id),
    markSeen: (source: string, id: string) => { db.prepare('INSERT OR IGNORE INTO seen (source, id, at) VALUES (?, ?, ?)').run(source, id, now()); },
    seenCount: (source: string) => (db.prepare('SELECT COUNT(*) n FROM seen WHERE source = ?').get(source) as { n: number }).n,

    /** Insert a new signal; returns false when it already exists. */
    addSignal(s: Signal): boolean {
      const r = db.prepare(`INSERT OR IGNORE INTO signals (id, source, detected_at, event_date, filed_date, actor, role, ticker, market_id, subject, side, usd_min, usd_max, price, sector, link, data)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        s.id, s.source, s.detectedAt, s.eventDate, s.filedDate, s.actor, s.role, s.ticker, s.marketId, s.subject, s.side,
        s.usdMin, s.usdMax, s.price, s.sector, s.link, JSON.stringify(s.data));
      return r.changes > 0;
    },
    setScore(id: string, score: number, reasons: string[]) { db.prepare('UPDATE signals SET score = ?, reasons = ? WHERE id = ?').run(score, JSON.stringify(reasons), id); },
    markAlerted(id: string) { db.prepare('UPDATE signals SET alerted_at = ? WHERE id = ?').run(now(), id); },
    isAlerted: (id: string) => !!(db.prepare('SELECT alerted_at FROM signals WHERE id = ?').get(id) as { alerted_at: string | null } | undefined)?.alerted_at,
    getSignal(id: string): Scored | null { const r = db.prepare('SELECT * FROM signals WHERE id = ?').get(id); return r ? rowToSignal(r as Record<string, any>) : null; },
    /** Buys of a ticker detected since `sinceIso` (all sources). */
    tickerBuys(ticker: string, sinceIso: string): Scored[] {
      return (db.prepare("SELECT * FROM signals WHERE ticker = ? AND side = 'buy' AND detected_at >= ? ORDER BY detected_at").all(ticker, sinceIso) as Record<string, any>[]).map(rowToSignal);
    },
    /** Signals detected since `sinceIso`, best first. */
    recent(sinceIso: string, minScore = 0, sources?: string[]): Scored[] {
      const rows = db.prepare('SELECT * FROM signals WHERE detected_at >= ? AND COALESCE(score, 0) >= ? ORDER BY score DESC, detected_at DESC').all(sinceIso, minScore) as Record<string, any>[];
      return rows.map(rowToSignal).filter((s) => !sources || sources.includes(s.source));
    },
    counts(sinceIso: string) {
      return db.prepare('SELECT source, COUNT(*) n, SUM(score >= 80) strong, SUM(alerted_at IS NOT NULL) alerted FROM signals WHERE detected_at >= ? GROUP BY source').all(sinceIso) as Array<{ source: string; n: number; strong: number; alerted: number }>;
    },

    kvGet<T>(key: string, maxAgeMs = Infinity): T | null {
      const r = db.prepare('SELECT value, updated_at FROM kv WHERE key = ?').get(key) as { value: string; updated_at: string } | undefined;
      if (!r || Date.now() - Date.parse(r.updated_at) > maxAgeMs) return null;
      return JSON.parse(r.value) as T;
    },
    kvSet(key: string, value: unknown) { db.prepare('INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(key, JSON.stringify(value), now()); },

    /** Append to the shared event log (the dashboard tails it; works across processes). */
    emit(type: string, data: Record<string, unknown>) {
      const r = db.prepare('INSERT INTO events (at, type, data) VALUES (?, ?, ?)').run(now(), type, JSON.stringify(data));
      if (Number(r.lastInsertRowid) % 500 === 0) db.prepare('DELETE FROM events WHERE id < ?').run(Number(r.lastInsertRowid) - 5000);
    },
    eventsAfter(id: number, limit = 200) {
      return (db.prepare('SELECT id, at, type, data FROM events WHERE id > ? ORDER BY id LIMIT ?').all(id, limit) as Array<{ id: number; at: string; type: string; data: string }>)
        .map((e) => ({ id: e.id, at: e.at, type: e.type, ...JSON.parse(e.data) }));
    },
    lastEvents(type: string, limit: number) {
      return (db.prepare('SELECT id, at, type, data FROM events WHERE type = ? ORDER BY id DESC LIMIT ?').all(type, limit) as Array<{ id: number; at: string; type: string; data: string }>)
        .map((e) => ({ id: e.id, at: e.at, type: e.type, ...JSON.parse(e.data) }));
    },
    maxEventId: () => (db.prepare('SELECT COALESCE(MAX(id), 0) m FROM events').get() as { m: number }).m,
    /** Daily counters (noise-filter funnel). */
    bump(key: string, n = 1) { if (n) db.prepare('INSERT INTO counters (day, key, n) VALUES (?, ?, ?) ON CONFLICT(day, key) DO UPDATE SET n = n + excluded.n').run(now().slice(0, 10), key, n); },
    counters(sinceDay: string) { return db.prepare('SELECT key, SUM(n) n FROM counters WHERE day >= ? GROUP BY key').all(sinceDay) as Array<{ key: string; n: number }>; },

    /** OpenAI tokens (count against the daily budget). */
    addTokens(tokens: number) { db.prepare('INSERT INTO llm_usage (day, tokens) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET tokens = tokens + excluded.tokens').run(now().slice(0, 10), tokens); },
    tokensToday: () => (db.prepare('SELECT tokens FROM llm_usage WHERE day = ?').get(now().slice(0, 10)) as { tokens: number } | undefined)?.tokens ?? 0,
    /** Local-model tokens (free; tracked for the dashboard, no budget). */
    addLocalTokens(tokens: number) { db.prepare('INSERT INTO llm_usage (day, tokens, local_tokens) VALUES (?, 0, ?) ON CONFLICT(day) DO UPDATE SET local_tokens = local_tokens + excluded.local_tokens').run(now().slice(0, 10), tokens); },
    localTokensToday: () => (db.prepare('SELECT local_tokens FROM llm_usage WHERE day = ?').get(now().slice(0, 10)) as { local_tokens: number } | undefined)?.local_tokens ?? 0,
  };
}
