/**
 * Paper market-maker on live Polymarket books. Read-only: it never places orders.
 * Fill model (optimistic): a resting bid is filled when the opposite best ask trades down to it.
 * Live trading needs a Polymarket account, API credentials and an EIP-712 order signer — see LiveExecutor.
 */
import type { Ctx } from '../context.ts';
import { getJson } from '../lib/http.ts';
import { quote, sidesAllowed, sigma2PerSecond, type AsQuote } from './avellanedaStoikov.ts';
import { priceHistory } from '../data/polyPrices.ts';

interface Market { question: string; conditionId: string; endDate: string; tokens: [string, string]; outcomes: [string, string]; tick: number; minSize: number }

export async function loadMarket(slug: string): Promise<Market> {
  const list = await getJson<any[]>(`https://gamma-api.polymarket.com/markets?slug=${encodeURIComponent(slug)}`);
  const m = list[0];
  if (!m) throw new Error(`No Polymarket market with slug "${slug}".`);
  const tokens = JSON.parse(m.clobTokenIds), outcomes = JSON.parse(m.outcomes);
  return { question: m.question, conditionId: m.conditionId, endDate: m.endDate, tokens: [tokens[0], tokens[1]], outcomes: [outcomes[0], outcomes[1]], tick: Number(m.orderPriceMinTickSize) || 0.01, minSize: Number(m.orderMinSize) || 5 };
}

const bestAsk = (b: any) => (b.asks?.length ? Math.min(...b.asks.map((x: any) => Number(x.price))) : undefined);
const bestBid = (b: any) => (b.bids?.length ? Math.max(...b.bids.map((x: any) => Number(x.price))) : undefined);

export async function snapshot(m: Market, ctx: Ctx, inventory: number): Promise<{ q: AsQuote; mid: number; sigma2: number; secondsLeft: number; askYes?: number; askNo?: number }> {
  const [bYes, bNo, hist] = await Promise.all([
    getJson(`https://clob.polymarket.com/book?token_id=${m.tokens[0]}`),
    getJson(`https://clob.polymarket.com/book?token_id=${m.tokens[1]}`),
    priceHistory(m.tokens[0], Math.floor(Date.now() / 1000) - 3600, Math.floor(Date.now() / 1000), 60).then((history) => ({ history })),
  ]);
  const askYes = bestAsk(bYes), bidYes = bestBid(bYes), askNo = bestAsk(bNo);
  const mid = askYes !== undefined && bidYes !== undefined ? (askYes + bidYes) / 2 : Number((await getJson<{ mid: string }>(`https://clob.polymarket.com/midpoint?token_id=${m.tokens[0]}`)).mid);
  const sigma2 = sigma2PerSecond(hist.history);
  const secondsLeft = Math.max(0, (Date.parse(m.endDate) - Date.now()) / 1000);
  const { gamma, kappa, feeRate } = ctx.cfg.mm;
  return { q: quote({ mid, inventory, sigma2PerSec: sigma2, secondsLeft }, { gamma, kappa, tick: m.tick }, { bestAskYes: askYes, bestAskNo: askNo }, feeRate), mid, sigma2, secondsLeft, askYes, askNo };
}

export async function paperLoop(ctx: Ctx, slug: string, minutes: number): Promise<void> {
  const m = await loadMarket(slug);
  const { orderSize, maxInventory, refreshSeconds } = ctx.cfg.mm;
  let yes = 0, no = 0, cash = 0, lastMid = 0.5;
  const fill = ctx.db.raw.prepare('INSERT INTO mm_fills (at, market, token_id, outcome, side, price, size) VALUES (?, ?, ?, ?, ?, ?, ?)');
  ctx.log(`mm(paper): ${m.question} · tick ${m.tick} · ends ${m.endDate}`);
  let resting: AsQuote | null = null;
  const stopAt = Date.now() + minutes * 60_000;
  while (Date.now() < stopAt) {
    try {
      const snap = await snapshot(m, ctx, yes - no);
      lastMid = snap.mid;
      if (resting) {
        // Did the market trade down to our resting bids since the last refresh?
        if (snap.askYes !== undefined && snap.askYes <= resting.bidYes && sidesAllowed(yes - no, maxInventory, orderSize).yes) { yes += orderSize; cash -= resting.bidYes * orderSize; fill.run(new Date().toISOString(), m.conditionId, m.tokens[0], m.outcomes[0], 'BUY', resting.bidYes, orderSize); }
        if (snap.askNo !== undefined && snap.askNo <= resting.bidNo && sidesAllowed(yes - no, maxInventory, orderSize).no) { no += orderSize; cash -= resting.bidNo * orderSize; fill.run(new Date().toISOString(), m.conditionId, m.tokens[1], m.outcomes[1], 'BUY', resting.bidNo, orderSize); }
      }
      resting = snap.q;
      const locked = Math.min(yes, no);
      const mtm = cash + yes * snap.mid + no * (1 - snap.mid);
      ctx.log(`mid ${snap.mid.toFixed(3)} σ²/s ${snap.sigma2.toExponential(2)} T−t ${Math.round(snap.secondsLeft)}s | r ${snap.q.reservation.toFixed(3)} δ ${snap.q.spread.toFixed(3)} | bid ${m.outcomes[0]} ${snap.q.bidYes.toFixed(3)} / ${m.outcomes[1]} ${snap.q.bidNo.toFixed(3)} (pair ${snap.q.pairCost.toFixed(3)}, edge ${snap.q.edgePerPair.toFixed(3)}) | inv ${yes}/${no} locked ${locked} pnl(mtm) ${mtm.toFixed(2)}`);
      if (snap.secondsLeft <= 0) break;
    } catch (e) { ctx.log(`mm(paper): ${(e as Error).message}`); }
    await new Promise((r) => setTimeout(r, refreshSeconds * 1000));
  }
  ctx.log(`mm(paper) done: ${yes} ${m.outcomes[0]} / ${no} ${m.outcomes[1]}, cash ${cash.toFixed(2)}, mark-to-market ${(cash + yes * lastMid + no * (1 - lastMid)).toFixed(2)}`);
}

/**
 * Placeholder for real order placement. Deliberately not implemented. Target venue: Polymarket US (api.polymarket.us,
 * Ed25519-signed requests with POLYMARKET_KEY_ID / POLYMARKET_SECRET_KEY from .env). It also needs a mapping from
 * the international markets this app reads to their Polymarket US equivalents, post-only orders, cancel/replace on
 * each refresh, and kill switches.
 */
export const LiveExecutor = {
  place(): never { throw new Error('Live trading is not enabled in this build. Run `mm paper` and review results first.'); },
};
