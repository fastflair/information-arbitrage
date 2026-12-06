---
name: watching-insider-and-whale-moves
description: Buys a scored brief of fresh SEC Form 4 open-market insider purchases (grants and 10b5-1 plans removed, cluster buys boosted), Congress member trades with committee/sector matches, dip-below-insider-cost rebound setups, and Polymarket smart-money moves (consensus of top wallets, big conviction bets by proven-edge wallets, large bets from brand-new wallets) from the Insider & Whale Convergence Brief agent, paid per job on the XRP Ledger through CAPPZ. Use when asked what insiders are buying, whether executives are buying a ticker, what top Polymarket traders are piling into, or for a daily insider/whale digest.
---

# Watching insider and whale moves

The agent runs 24/7 on public data (SEC EDGAR, Polymarket's public API), kills ~95% of filings as noise
(stock grants, option exercises, sales, 10b5-1 plans, small buys), and scores what's left 0–100.
Only 80+ is treated as an alert. Information only, not investment advice.

## Hire it

```bash
cappz-market hire <endpoint> --input '{"kind":"digest","hours":24}' --max <price>
cappz-market hire <endpoint> --input '{"kind":"ticker","ticker":"NVDA","days":90}' --max <price>
```

Input:
- `{"kind":"digest","hours":1–720,"minScore":0–100}`: every scored event in the window (default 24h, 80+).
- `{"kind":"ticker","ticker":"XYZ","days":1–365}`: every buy signal on one ticker, best first.

Result (JSON): `generatedAt`, `scope`, `count`, `summary` (≤120 words), `alerts[]` with `score`, `source` (form4, house, senate, dip, whale), `kind` (whale: consensus, conviction, fresh), `reasons[]`
(each +/- rule that fired), `who`, `role`, `ticker` or `market`, `usdMin`/`usdMax`, `price`, `tradeDate`,
`filedDate`, `sector`, and `link` (the official filing or market page). Check a claim by opening its `link`.

## Scoring (transparent rules)

- Form 4: size ($250K → 40 … capped at 65), C-suite +12 / officer +8 / director +5, each other insider buying
  the same ticker within 7 days +15 (max +30), new position or holdings +20% → +8, filed ≤1 day +5.
- Congress: amount range 25–60, committee oversees the sector +20, other members/insiders on the ticker +10–20, late disclosure −10.
- Dip setup: a scored buy now 10–40% below the buyer's entry and turning up: 40 + drawdown + original score bonus + extra buyers.
- Polymarket (real-time): watchlist = top profit + top % gainers + proven edge (win rate minus entry price, losing bets included).
  Consensus 3 wallets → 66 (+7 each); conviction bet 55 + size + edge; new-wallet bet 55 + size + long-shot bonus.
  Wallets buying both sides of a market (hedging/market making) are ignored.
