/** App settings: config/app.json (non-secret, committed) + .env / environment (secrets). */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname, '..');

export interface AppConfig {
  dataDir: string;
  minScore: number;
  prioritySectors: string[];
  form4: { enabled: boolean; intervalMinutes: number; minUsd: number; roles: string[]; includeTenPercentOwners: boolean; clusterDays: number };
  congress: {
    house: { enabled: boolean; intervalMinutes: number; backfillDays: number };
    senate: { enabled: boolean; acceptedTerms: boolean; intervalMinutes: number; backfillDays: number };
    includeSales: boolean;
    minUsd: number;
  };
  whales: {
    enabled: boolean; realtime: boolean; intervalMinutes: number; watchlistRefreshHours: number; minRecentTrades: number; recentTradeDays: number;
    leaderboardPeriods: Array<'DAY' | 'WEEK' | 'MONTH' | 'ALL'>; candidatesPerPeriod: number; topPnl: number; topGainers: number;
    gainerPeriods: string[]; minGainerPnl: number; maxVolumeToPnl: number;
    /** Best-trades panel: open bets of wallets with skill z ≥ minSkill (display only). */
    best?: { gate?: 'clv' | 'settled'; watchMinClvT?: number; watchMinClvMarkets?: number; minClvT?: number; minClvMarkets?: number; clvMinSkill?: number; minSkill?: number; minUsd?: number; minPrice?: number; maxPrice?: number; maxDrift?: number;
      /** Bet tracker: BUY / SELL alerts for Best trades (paper; see src/bots/polyBets.ts). */
      /** Research check for Polymarket bets (src/bots/research.ts): sportsbook fair price (can veto a BUY) + LLM analyst. */
      research?: { enabled?: boolean; search?: boolean; bookVeto?: boolean; bookMinEdge?: number; llmVeto?: boolean; llmMinEdge?: number; llmMaxPerPass?: number; llmRefreshHours?: number; bookRefreshMinutes?: number };
      track?: { enabled?: boolean; telegramBuys?: boolean; minEdgeLeft?: number; maxOpen?: number; reopenHours?: number; walletExitPct?: number; takeProfit?: boolean; feeCoef?: number; tickCost?: number; feeGate?: boolean; holdToResult?: boolean; ignoreEntryPrice?: boolean; winCheck?: boolean; recordPrior?: number; recordSince?: string } };
    sharp: { enabled: boolean; maxChecked: number; sampleSize: number; minClosed: number; minEdge: number; minZ: number; minWinRate: number; maxAvgEntry: number; maxWallets: number };
    pinnedWallets: Array<{ wallet: string; name?: string }>; blockedWallets: string[];
    windowMinutes: number; minWallets: number; alertMinWallets: number; minUsdPerWallet: number; convictionMinUsd: number; minPrice: number; maxPrice: number; cooldownHours: number;
    /** Whale alerts need this score (stock signals use the top-level minScore). */
    minScore: number; contestedLookbackHours: number; alertSportsAndCrypto: boolean; excludeSlugPrefixes: string[];
    fresh: { enabled: boolean; minUsd: number; maxPrice: number; maxPriorTrades: number };
    /** New accounts betting on military action (src/bots/military.ts, defaults in MILITARY_DEFAULTS). */
    military?: Partial<import('./bots/military.ts').MilitaryOpts>;
  };
  dips: { enabled: boolean; intervalMinutes: number; lookbackDays: number; minDipPct: number; maxDipPct: number; reboundPct: number; sources: string[]; minOriginalScore: number; highlights?: Partial<{ windowDays: number; minRangePct: number; nearTopPos: number; maxAboveMa20Pct: number; minBouncePct: number; ma50TolPct: number; momentumDays: number; minAboveEntryPct: number; maxMomentumAboveMa20Pct: number; minBuyCatalyst: number; maxEntryAboveLowPct: number }> };
  llm: { dailyTokenBudget: number };
  /** Morning Telegram brief (machine-local hour). */
  digest?: { enabled?: boolean; hour?: number; weekdaysOnly?: boolean };
  health?: { enabled?: boolean };
  /** digestOnlySources: alerts from these sources skip Telegram and go into the morning brief. groupWindowSeconds: hold stock alerts this long so same-ticker alerts from separate passes share one message (0 = send at once). */
  alerts?: { digestOnlySources?: string[]; groupWindowSeconds?: number; buyAlertAt?: 'entry' | 'filing' };
  /** Paper portfolio of recommended buys (src/strategy.ts, src/bots/picks.ts). */
  picks?: { enabled?: boolean; maxPositions?: number; positionPct?: number; costBps?: number; cooldownDays?: number; idleIn?: 'SPY' | null; entry?: Partial<import('./strategy.ts').EntryRule> & { minScore: number };
    exit?: { stopPct: number | null; trailPct: number | null; takePct: number | null; maxHoldDays: number | null; trend: 'none' | 'sma5' | 'sma10' | 'ma20' | 'ma50'; onSignalLoss: boolean;
      trendConfirm?: 1 | 2; macd?: 'none' | 'hist' | 'int5' | 'int10'; rsi?: 'none' | 'drop70' | 'over80'; atrTrail?: number | null; breakevenPct?: number | null; notWorkingDays?: number | null; gainUnder?: 10 | 20 | 50 | 200 | null; stalledDays?: 15 | 20 | null; rsi2Over?: number | null; downDays?: number | null } };
  dashboard: { enabled: boolean; port: number; host: string };
  /** Silver supply panel (src/data/silver.ts). `public`: also show it to visitors of the public read-only page, without the LBMA figures (default no). */
  silver?: { enabled?: boolean; public?: boolean };
  related: { maxMarkets: number; eventsPerQuery: number; sectorQueries: Record<string, string[]> };
  cappz: { port: number; host: string; includeCongress: boolean; offer: Record<string, unknown> };
  mm: { gamma: number; kappa: number; orderSize: number; maxInventory: number; feeRate: number; refreshSeconds: number };
}

export interface Secrets {
  openaiKey: string; openaiModel: string; llmBaseUrl: string; llmModel: string; llmKey: string; secUserAgent: string; telegramToken: string; telegramChatId: string;
}

/** Load KEY=value lines from .env into process.env without overriding what is already set. */
export function loadDotEnv(path = resolve(ROOT, '.env')): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || process.env[m[1]] !== undefined) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (v) process.env[m[1]] = v;
  }
}

export function loadConfig(path = process.env.APP_CONFIG ?? resolve(ROOT, 'config/app.json')): AppConfig {
  const cfg = JSON.parse(readFileSync(path, 'utf8')) as AppConfig;
  cfg.dataDir = resolve(ROOT, cfg.dataDir);
  return cfg;
}

export function loadSecrets(): Secrets {
  loadDotEnv();
  const e = process.env;
  return {
    openaiKey: e.OPENAI_API_KEY ?? '',
    openaiModel: e.OPENAI_MODEL || 'gpt-6-luna',
    llmBaseUrl: e.LLM_BASE_URL || e.LOCAL_LLM_URL || '', llmModel: e.LLM_MODEL ?? '', llmKey: e.LLM_API_KEY ?? '',
    secUserAgent: e.SEC_USER_AGENT ?? '',
    telegramToken: e.TELEGRAM_BOT_TOKEN ?? '',
    telegramChatId: e.TELEGRAM_CHAT_ID ?? '',
  };
}
