export type SignalSource = 'form4' | 'house' | 'senate' | 'whale' | 'dip' | 'fda';

/** One market-moving event from a public source, before scoring. */
export interface Signal {
  /** Stable id: the same filing or consensus never produces two signals. */
  id: string;
  source: SignalSource;
  /** When we detected it (ISO). */
  detectedAt: string;
  /** When the trade happened (YYYY-MM-DD or ISO). */
  eventDate: string;
  /** When it was made public (YYYY-MM-DD or ISO). */
  filedDate: string;
  /** Who: insider, member of Congress, or "4 whales". */
  actor: string;
  /** Role or committee summary. */
  role: string;
  ticker: string | null;
  /** Polymarket condition id (whales). */
  marketId: string | null;
  /** Issuer name, asset description, or market question. */
  subject: string;
  side: 'buy' | 'sell';
  usdMin: number;
  usdMax: number;
  /** Price paid (share price, or 0–1 outcome price). */
  price: number | null;
  sector: string | null;
  link: string;
  /** Source-specific facts used in scoring (role flags, committee ids, wallets…). */
  data: Record<string, unknown>;
}

export interface Scored extends Signal { score: number; reasons: string[] }
