# information-arbitrage: Insider & Whale Monitor

A read-only, always-on monitor of **legally mandated public disclosures** and **on-chain prediction-market flow**.
It drops the noise, scores what is left, and sends a 5-line brief. It is built to be sold as a
**CAPPZ Marketplace paid agent**, with buyers paying per brief on the XRP Ledger.

```
 SEC EDGAR Form 4 ──┐ (every 5m)      ┌──────────────┐    ┌─────────────┐    ┌──────────┐
 House Clerk PTRs ──┼─ (every 15m) ──►│ CONVERGENCE  │───►│ BRIEF (80+) │───►│ Telegram │
 Senate eFD (opt-in)┤  (every 30m)    │ score 0–100  │    │ 5 lines     │    │ / console│
 Polymarket top 50 ─┘ (every 2m)      └──────┬───────┘    └─────────────┘    └──────────┘
                                             │ SQLite (seen ids, signals, whale trades)
                                             ▼
                                  CAPPZ paid agent (HTTP, XRPL-paid)  ◄── cappz-market hire
```

| Bot | Source (all free) | Keeps | LLM? |
|---|---|---|---|
| 1 FORM 4 WATCH | `sec.gov` live Form 4 Atom feed + filing XML (every 5m) | Code **P** open-market buys ≥ $250K by officers/directors. Drops grants (A), exercises (M), gifts, sales, 10b5-1 plans | no |
| 2 CONGRESS RADAR | House Clerk FD index zip + PTR PDFs (15m); Senate eFD (30m, opt-in) | Stock/option purchases ≥ $15K, committee seats from `@unitedstates/congress-legislators` | **House PDFs only** |
| 3 WHALE TRACKER | Polymarket **real-time trade stream** (WebSocket) + leaderboards + positions; 10-min polling as backup | Smart-money watchlist (see below): **consensus** (≥3 wallets, same outcome, 15 min), **conviction** (one wallet ≥ $25K), **new-wallet bets** (≥ $10K from a wallet with ≤15 trades, sports/crypto-minute markets excluded) | no |
| 4 CONVERGENCE | SQLite history | Rule-based 0–100 score, every rule listed in `reasons`. Re-scores earlier events when a new one forms a cluster | no |
| 5 BRIEF | Yahoo chart (prices), CLOB midpoint | 5 lines: who/role · size · entry→now · signal · official link | no |
| + DIP WATCH | Yahoo daily bars (every 30m) | An insider/Congress buy whose stock is now 10–40% **below the buyer's entry** and turning up (≥2% off its 5-day low) | no |

### Polling vs. streaming (both free)

Every data source here is free and needs no key. For Polymarket, the real-time stream is also the **lighter** option:
one WebSocket carries every trade on the exchange (about 900 a minute), so watching 100 or 1,000 wallets costs the same, and alerts arrive within seconds.
Polling would need one request per wallet per cycle. Polling still runs every 10 minutes as a backup in case the stream drops (it reconnects automatically).
SEC and House have no stream, so they are polled on intervals that respect their rate limits.

### The whale watchlist (rebuilt every 24h, or on demand)

| Group | How it is chosen |
|---|---|
| `pnl` | Top 50 by profit across the DAY/WEEK/MONTH/ALL leaderboards |
| `gainer` | Top 50 by **% gain** (profit ÷ volume) on the DAY/WEEK boards, minimum $5K profit: hot hands, not just big bankrolls |
| `sharp` | Proven **skill** on their last 100 resolved bets (≥ 30): price-adjusted edge ≥ 5 points **and** a skill score z ≥ 2, ranked by the edge's 90% floor |
| `pinned` | Wallets you add yourself in `whales.pinnedWallets` (`[{"wallet":"0x…","name":"…"}]`); `blockedWallets` removes any |

Wallets that look like market makers (volume more than 40× profit) are dropped. So are **inactive wallets**: fewer than 2 separate
trades in the last 30 days (`whales.minRecentTrades` / `recentTradeDays`; pinned wallets are exempt). Their slots refill
from the leaderboards, and the dashboard shows each wallet's 30-day trade count. Win rate counts the **losing bets that stay "open" at $0**.
The public API's closed-positions list leaves those out, so without them every wallet looks like a 90–100% winner.
Edge, rather than raw win rate, is the skill measure: someone who buys at 95¢ wins about 95% of the time with no skill at all.

**Adjusting for prices.** Each bet's entry price is its no-skill chance of winning, so the expected payout is Σp and
the edge is the average of (what each share paid − what it cost). What it paid is 1 for a resolved win, 0 for a loss,
and the sale price for a position sold early: a 6¢ longshot sold at 12¢ adds 6 points, not 94. Luck is measured per
bet too: over 100 bets, a 50¢ bettor's record varies by about ±5 points by chance, a 95¢ bettor's by about ±2. The
**skill score** z = (paid − expected) / √Σp(1−p) counts how many of those standard deviations a wallet is above luck;
z ≥ 2 happens by chance less than ~2.5% of the time. The wallet drawer also breaks results down by entry price
(longshots, mid, favourites); a band says little below 10 bets and needs about 30 to be convincing, which is
why bands are shown but not used for selection. Caveats: 100 bets is a small sample, and an entry price is only a fair
probability if the market was efficient when they bought.

```bash
node --experimental-strip-types src/main.ts whales refresh   # rebuild now (~30 s); the running monitor picks it up within 10 min
node --experimental-strip-types src/main.ts whales list      # rank, tags, profit, win rate, edge, average entry
```

The LLM is **gpt-6-luna**, the cheapest OpenAI model available on your key (`OPENAI_MODEL` changes it). It is used only to
read House PTR PDFs (about 1.5–8K tokens per filing at `reasoning_effort: low`) and to write the optional CAPPZ digest summary.
Scoring is deterministic, so it costs nothing and is reproducible and explainable. A daily token cap (`llm.dailyTokenBudget`) bounds spend.

## Quick start

Requires Node 22.13 or later. There is no build step: Node runs the TypeScript directly. The only runtime dependency is `xrpl`, which the CAPPZ kit uses.

```bash
npm install
cp .env.example .env      # then fill in: OPENAI_API_KEY, SEC_USER_AGENT, optional TELEGRAM_*
npm test                  # 30 offline tests
npm run status            # what is configured
npm run once              # one pass of every enabled bot
npm start                 # 24/7 in the foreground (always-on: bash deploy/install-service.sh; or deploy/crontab.example)
npm run once -- whales    # a single bot (whales polling backup; `npm start` also opens the real-time stream)
node --experimental-strip-types src/main.ts digest 168 0   # what a CAPPZ buyer would get (7 days, all scores)
```

* **SEC_USER_AGENT** is required for Form 4 and for sector lookups. The SEC blocks undeclared tools, so set
  `SEC_USER_AGENT="information-arbitrage you@example.com"` with your own contact address.
* **Telegram:** create a bot with @BotFather and put its token in `TELEGRAM_BOT_TOKEN`. Message the bot, then read your chat id from
  `https://api.telegram.org/bot<token>/getUpdates` and set `TELEGRAM_CHAT_ID`. Without these, alerts print to the console.
* Tune behavior in `config/app.json`: `minScore`, `form4.minUsd`, `prioritySectors`, intervals, whale window and thresholds.

## Running 24/7 (systemd)

`bash deploy/install-service.sh` fills the template in `deploy/information-arbitrage.service` with your user, this checkout and your `node`, installs it, and starts it (asks for sudo).
Logs: `journalctl -u information-arbitrage -f`. Stop: `sudo systemctl stop information-arbitrage`. After code or `.env` changes: `sudo systemctl restart information-arbitrage`.
**WSL:** needs `systemd=true` under `[boot]` in `/etc/wsl.conf`. Windows starts WSL only when something opens it, so after a Windows reboot either open a WSL terminal
or add a Task Scheduler "At log on" task running `wsl.exe -d <distro> --exec /bin/true`.

## Stock prices

With `APCA_API_KEY_ID` and `APCA_API_SECRET_KEY` (Alpaca Market Data, free plan works) in `.env`, daily bars and latest prices come from Alpaca
(split-adjusted; SIP history, falling back to IEX if your plan lacks it). Without them, Yahoo's public endpoint is used.

## Polymarket US (read-only for now)

Put `POLYMARKET_KEY_ID` and `POLYMARKET_SECRET_KEY` (from polymarket.us/developer) in `.env`, then `node --experimental-strip-types src/main.ts polyus balance`.
Requests are Ed25519-signed (`src/polyus/client.ts`); nothing places orders yet.

## Live dashboard

`npm start` (or `serve`) also serves a live desk at **http://127.0.0.1:8788**. To run it alone beside cron, use `node --experimental-strip-types src/main.ts dashboard`.
It reads the shared SQLite event log, so it works however the bots are run. Panels:

* **Signal funnel:** a radial cone where angle is sector and distance from the centre is score. Alerts (≥ 80) sit in the throat and are pinned and labelled.
  Faint outer dots are filings dropped as noise today, one dot per filing. Click any dot to open its score breakdown; **Table** shows the same data as a list.
* **Whale tracker:** click any wallet (or a row in Whale trades) for its open positions, P&L, the signals it was part of, and its full trade history from Polymarket's free public API.
* **Stocks & crypto bets:** under Whale tracker, watched wallets' trades in markets Polymarket itself tags as crypto, finance/companies or macro (Fed, economy), netted per outcome over 7 days. Filter by topic, click a row for its trades. Tags come from the free Gamma API (cached a week); 5- and 15-minute crypto up/down markets are left out.
* **Trade review:** click a Congress or dip trade (or search a ticker in Congress radar, history included) for the stock's path from trade to disclosure to today, and related Polymarket markets: ones naming the company, plus policy markets for the stock's sector and the member's committees (`related.sectorQueries` in `config/app.json`), with odds at trade, at disclosure and now, and watched-wallet flow. Display-only: it never changes a score.
* **Selected signal:** every rule that added or subtracted points (blue adds, red subtracts) and the official filing link.
* Signals tape, noise filter (kill rate and drop reasons), sector × hour heatmap, 24 h timeline, Congress radar, agents (bot health and stream rate),
  desk log, briefs sent, live whale trades, dip setups, backtest results, and data cost.

The colours come from the dataviz skill's validated palette on a navy surface. On the radial chart (where every pair of colours can sit together),
three source hues pass all colour-blind checks: Form 4 blue, Congress orange, whales aqua. Dip setups are therefore drawn as a **shape** (hollow diamond), not a fourth hue.
Stacked charts, where only neighbours touch, add violet for dips. Status colours (✓ ok, ✕ error, ▲ alert) always come with an icon and a label.
It binds to localhost only. Set `dashboard.host` to `0.0.0.0` only behind your own authentication.

## When an alert fires

* **Stock signals** (Form 4, Congress, dips): score ≥ `minScore` (80).
* **Whale signals**: score ≥ `whales.minScore` (90). They also must clear three rules, whatever their score:
  * not a sports game, minute-by-minute crypto or weather market (`whales.excludeSlugPrefixes`, plus game-shaped slugs and titles; `whales.alertSportsAndCrypto: true` turns this off);
  * not contested: no watched wallet bought another outcome of the same market in the last `whales.contestedLookbackHours` (6);
  * a consensus needs `whales.alertMinWallets` (4) or more wallets.
* Signals that fail a rule are still stored, scored and shown on the dashboard, marked "– muted" with the reason. The paid CAPPZ digest leaves them out.
* Whale signals never combine with stock signals, because a prediction market has no ticker. They are a separate alert stream.

## Scoring rules (`src/bots/convergence.ts`)

| Source | Points |
|---|---|
| Form 4 | size curve ($250K→40, $1M→50, $5M→62, max 65) · C-suite +12 / officer +8 / director +5 · **each other insider buying the same ticker within 7d +15 (max +30)** · new position or holdings +20% → +8 · filed ≤1 day +5 · Congress bought same ticker ≤30d +15 |
| Congress | amount range 25–60 · **committee oversees the stock's sector +20** · priority sector +5 · other members bought ≤30d +10 each (max +20) · insiders bought ≤30d +15 · disclosed ≤10d +5 / >30d −10 · sale −10 |
| Whale consensus | 3 wallets 66, +7 per extra wallet · combined size +5/+10/+15 · top-10 wallet +5 · proven-edge wallet +5 · price > 0.85 −10 |
| Whale conviction | 55 · size +5 ($25K) … +20 ($250K) · top-10 +5 · edge ≥ 10 pts +10 (≥ 5 pts +5): **$100K+ by a top-10 sharp wallet = 85** |
| New-wallet bet | 55 · size +5 ($10K) … +20 ($100K) · long shot ≤ 0.25 +10 (≤ 0.40 +5) · first 1–2 trades ever +5 |
| Dip setup | 40 · drawdown % (max +20) · original buy score ≥80 +15 / ≥60 +8 / ≥40 +4 · rebound ≥5% +5 · 2+ buyers on ticker +10 · priority sector +5 |

A lone $1M CEO buy scores 67, so it is stored but not alerted. Add a second insider in the same week and it reaches 82, which triggers an alert.
This is the "cluster buy" logic from the original prompt.

## Selling it on the CAPPZ Marketplace

The paid agent (`src/cappz/server.ts`) uses the official CAPPZ kit (`vendor/cappz/`, copied from `cappz-sdk` at commit `127a8d3`).
It exposes the same HTTP contract as the CAPPZ "earn with your agent" tutorial, so the standard `cappz-market` tools work against it.

1. Get a **public** XRPL address. For testnet: `npx @cappz/market wallet --new`. The agent never needs a seed.
2. Put the address in `config/app.json` → `cappz.offer.payTo`. Leave `network: "testnet"` until you have tested.
3. `npm run serve` serves the agent on `127.0.0.1:8787` and runs the monitor in the same process.
4. Expose it: `cloudflared tunnel --url http://localhost:8787`, then check that `curl <https-url>/agent` returns the card.
5. Test from another wallet: `npx @cappz/market hire <https-url> --input '{"kind":"digest","hours":24}' --max 2`.
6. List it:
   ```bash
   npx @cappz/market sell --title "Insider & Whale Convergence Brief" --category agents --kind service \
     --price 2 --unit job --quantity 1000 --endpoint https://<your-tunnel> \
     --description "Scored 80+ insider cash buys (Form 4 code P, no grants/10b5-1) and Polymarket whale consensus, with official filing links. Information only."
   ```
   For a subscription-style plan, add `--unit month --periodDays 30` (see the cappz-sdk skill `selling-agent-work-on-cappz`).
7. Switch to mainnet with `network: "mainnet"`, a mainnet `payTo` and `--network mainnet`.

Buyer-agent documentation is in `skills/watching-insider-and-whale-moves/SKILL.md`, written in the CAPPZ skill format.

### ⚖️ Congressional data

5 U.S.C. § 13107(c) restricts using congressional financial disclosure reports for commercial purposes, apart from news media dissemination.
The owner obtained legal approval, so the paid product now **includes** House, Senate and dip data (`cappz.includeCongress: true`).
Set it back to `false` to sell SEC and Polymarket data only.

**Senate eFD terms.** The Senate site makes every visitor tick an agreement before searching. To enable the Senate bot:
1. Open https://efdsearch.senate.gov/search/home/ in a browser and read the agreement shown there.
   It covers the prohibited uses under the statute above and the bar on soliciting money or using the data for credit ratings.
2. If you, or your counsel, accept it, set `congress.senate.enabled: true` and `congress.senate.acceptedTerms: true` in `config/app.json`.
   Changing that flag is your acceptance. From then on, the bot submits the same agreement form at the start of each session, as the browser does.
3. Run `npm run once -- senate` and check its log line. The Senate HTML parser is tested against a fixture, not yet against the live site.

## Late Congress trades: dip-and-rebound, and how to test it

Congress trades are disclosed weeks after they happen. Even so, the report tells you the price an informed buyer
was willing to pay. **DIP WATCH** flags a buy when the stock later trades 10–40% below that entry and has started to turn up.
More than 40% down usually means something actually broke. Whether this beats simply copying the trade is an empirical question, so:

```bash
node --experimental-strip-types src/main.ts backfill house 2025 2026 --concurrency 6 --budget 8000000   # ~1,000 PTRs, ~6M luna tokens, one time
node --experimental-strip-types src/main.ts backtest                       # all sources
node --experimental-strip-types src/main.ts backtest --sources house --min-score 40
```

The backtest only acts on information available at the time, so nothing is bought before the disclosure date. It compares:
* **copy on disclosure day**: buy at the close on the day the report appeared;
* **already ≥X% below entry at disclosure**: the same trade, limited to cases where the stock had already fallen below the member's entry;
* **dip ≥X% then turn**: wait, up to 90 trading days after disclosure, for the drop plus a 2% bounce off the 5-day low, then buy.

Each is measured 20 and 60 trading days later, in raw terms and relative to SPY. Costs are excluded. Results are saved to `data/backtest-<date>.json`.
Treat small samples (n < 100) as anecdotes. Backfilled trades are scored but never alerted.

### Candidate rankings

The dashboard panel (and `node --experimental-strip-types src/main.ts highlights`) ranks every stock an insider (Form 4) or member of Congress bought within `dips.lookbackDays` by **price setup + catalyst** (0–100), with an assessment and a write-up for each.

| Setup | Rule (defaults in `dips.highlights`) | Assessment |
|---|---|---|
| Momentum | ≥ 5% above a buyer's entry from the last 45 days, above a rising 20-day average and the 50-day, ≤ 15% above the 20-day | Buy candidate* |
| Reversal | a buyer from the last 45 days bought within 30% of the 90-day low, and the price is now ≥ 5% above that entry and above its 20-day (the 50-day may still be falling) | Buy candidate* |
| Bounce | ≥ 3% off its 20-day low, above its 20-day, within 3% of its 50-day or above it, below 80% of its 90-day range | Buy candidate* |
| Turning | bounced and above the 20-day, but more than 3% under the 50-day | Watch |
| Near top | top 20% of its 90-day range, or more than 8% above its 20-day | Watch |
| Falling | under its 20-day, or less than 3% off its low | Pass |
| Flat | less than 15% from 90-day low to high | Pass |

\* only with a catalyst of 30+ (`minBuyCatalyst`), otherwise Watch. Catalyst = distinct buyers ×20 + half the best original score + 10 when the price is back above a buyer's entry + 10 per watched Polymarket wallet trading markets that name the company − 5 per sale. Score = setup points (momentum 45, reversal 45, bounce 40, turning 22, near top 18, falling 6, flat 0) + up to 10 for a rising 20-day + half the catalyst (max 45).

Each row opens to *why it's here* (who bought, how much, when), *why this call* (close vs the buyer's average entry, the 20/50-day averages, the 90-day range), *what would change the call* (the price levels that would end or confirm the setup), links, and a **Research** button that pulls recent headlines, the company's SEC filings and a short AI read of the business catalyst and main risk (cached 24 h).

These are chart-reading rules. Nothing here alerts or trades; the paper portfolio below is how they are tested.

**Form 4 history.** The live Form 4 bot only sees filings from when it started. To rank insider buys from before that, run `node --experimental-strip-types src/main.ts backfill form4 90` once: it reads every Form 4 in EDGAR's daily indexes (about 1,000 a day, ~5 minutes per day of history at ~4 requests/second), newest first, through the same filters as the live bot. It is resumable, and stored buys are scored but never alerted.

## Recommended buys: the paper portfolio (`src/bots/picks.ts`, `src/strategy.ts`)

A running record of the **Buy candidates**, started on 2026-12-08, so their value can be judged with real prices rather than claimed.
Paper only: nothing is ever traded.

* **When it buys and sells:** after every ranking refresh (every 30 min), during regular US market hours only. Picks are recorded at the latest
  trade price with the date and time they were found.
* **Entry rule** (`picks.entry`): a stock's *day 0* is the first session it ranks as a Buy candidate. It is bought at the open two sessions later,
  only if it is still a candidate and its day-1 close is not above its day-0 close (it did not run). Waiting means the entry never depends on
  what time of day the filing appeared. `picks.entry: { "minScore": 0 }` alone restores buying as soon as a stock appears.
* **Sizing (the cumulative return):** 10 slots. Each new pick gets 10% of the portfolio's *current* value (or the cash left, if less), the
  highest-ranked Buy candidates first. Cash earns nothing; 0.1% costs on each side. The cumulative return is portfolio value ÷ 100 − 1, so gains
  compound and idle cash counts against it, and it is shown against SPY over the same days. Per-pick gains (entry → now, or entry → sale) are
  listed separately.
* **Sell rule** (`picks.exit`): the first of a 15% trailing stop from the highest close since entry, or 20 trading days held. A sold stock
  can be bought again after 10 trading days (`picks.cooldownDays`). An insider *sale* (Form 4 code S) in a held stock is flagged on the pick and on
  Telegram, but does not sell it (untested).
* **Telegram buy alerts come at entry, not at filing** (`alerts.buyAlertAt: "entry"`). A stock buy filing (Form 4, House, Senate, dip setup,
  FDA clearance) is not pushed when it arrives: it is recorded, shown on the dashboard and summarised in the morning brief. When stocks meet the
  entry rule, one consolidated **🟢 BUY SIGNAL** message lists them all: price, rank and setup, the day they became candidates, why (the buyers or
  the FDA clearance), and whether the paper portfolio bought them. Sales by the portfolio go in the same message.
* **No repeats after a restart.** Everything is in the database: day 0 of each candidate (kv `picks:watch`), the sessions the bot ran
  (`picks:checked`), every buy signal sent (table `buy_signals`), and every pick bought and sold (`picks`). A stock leaves the watch list only after
  a whole session in which the bot ran and never saw it, so downtime does not reset it. A stock is not announced again within 10 sessions
  (`picks.cooldownDays`) of its last signal. Only the first run after this feature ships sends one large message: every stock that already
  qualifies. The dashboard lists the signals sent, with the price then and now. Sells, Polymarket and other non-stock alerts are still sent as they arrive. `"filing"` restores alerts on arrival.
* **FDA clearances are ranked like insider buys** (`dips.sources` includes `fda`), so a cleared company whose stock is falling is passed over,
  like any other candidate in a downtrend. Polymarket whale flow names no stock: it only adds up to 20 rank points to a company named in the market.

`node --experimental-strip-types src/main.ts picks` lists the portfolio; the dashboard panel shows it with both equity curves.

### How the entry rule was chosen (`strategy entry`)

`node --experimental-strip-types src/main.ts strategy entry [--fresh]` tests when to buy, with the same keep-only-if-it-helps method as the
`strategy lab` below, and the 15% trailing stop / 20-session exit. Results: `data/entry-lab-<date>.json`.

**Same-day buying was overstated.** The backtest used to buy at the close of the day a filing appeared. Filed dates carry no time, and many
Form 4s are filed after the bell, so that close often could not have been bought. Buying the same picks at the **next open** instead made **0%**,
against +46.1% at the same-day close: most of the old result came from the overnight move after the filing.

Tried, alone and in combination (2025-03-03 → 2026-12-08, next-open baseline 0%, SPY +24.1%):
* **Wait on the list 1–3 sessions: helps.** Waiting 1 session made +17.5%; 2 made +4.5%; 3 made +13.2%; 10 made −1.7%.
* **Wait 1 session and skip it if it rose (kept): +41.6%** (+36.4% on the first 60%, +8.6% on the last 40%). With a 2% or 5% allowance:
  +2.5% / +10%.
* Only fresh filings (≤ 0–10 sessions old): −18% to −6%. Buying a 2–6% pullback: −11% to −1%. Up-day, down-day, above 20-day, RSI > 50
  confirmations: −14% to −4%. Rank ≥ 80–90: −10% to −8%.
* Rank top 3/5, RSI < 50, MACD > 0, close above the 5-day: small or uneven gains, not kept.

**Honest check:** built on the first 60% only, the search chose the same wait-1, skip-if-up rule (filled at the next close). On the last 40%,
which it never saw, that rule made +3.9%, against −15% for buying at the next open and +10.3% for SPY. The waiting rule is a real improvement
over buying straight away, but the picks have not beaten SPY in that period.

### How the sell rule was chosen (`strategy`)

`node --experimental-strip-types src/main.ts strategy [--start 2025-03-01]` replays the Candidate rankings for every trading day using only
filings public by that day (filed date ≤ day) and prices up to that close, through the same code as the live ranking. It then runs the portfolio above
for 2,880 sell rules: every mix of stop-loss, trailing stop, profit target, maximum hold, a close under the 20/50-day average, and selling when a stock
leaves the buy list, with or without a minimum rank to buy. Results: `data/strategy-backtest-<date>.json`, and the dashboard.

2025-03-03 → 2026-12-08 (446 trading days), SPY +24.2%:

| Rule | Total | 1st / 2nd half | Max drop | Trades |
|---|---|---|---|---|
| **15% trailing stop · max 20 trading days** (chosen) | +46.2% | +29% / +13% | 16.8% | 234 |
| hold 60 trading days | +10.3% | +10% / 0% | 20.9% | 70 |
| hold, never sell | +12.7% | +13% / −0.7% | 12.8% | — |
| stop −12% · trail 15% · max 60 days (first draft) | −7.6% | +2% / −10% | 21.5% | 112 |

What held up across the grid, and what did not:
* Selling on a close under the 20- or 50-day average, or when a stock left the buy list, lost money in nearly every combination (whipsaw).
* Without those, short holds were the consistently better family: median +18.8% at 20 trading days vs −2.7% at 60. Within it, a 15% trailing stop
  was the best-supported setting (8 of its 12 variants beat SPY).
* **With the new entry rule** the 15% trailing stop / 20 sessions still holds. Adding a 2×ATR trailing stop made +66.5%, but 1.5× and 2.5× made
  +36.6% and +16.7%, and it added nothing on the first 60%: a lucky spike, not kept.
* **Caveats.** The rule was chosen on the same history it is scored on. Choosing on the first half alone picked a rule that then lost 16% in the
  second half, so the grid's best result is optimistic. Held without a sell rule, the picks trailed SPY. Most of the history is House trades,
  because Form 4 history starts in September 2026. Polymarket whale flow is not in the history, delisted stocks have no prices, and fills are at the
  close. The live record is the real test; re-run `strategy` as history grows.

### What else was tried (`strategy lab`)

`node --experimental-strip-types src/main.ts strategy lab [--fresh]` tests every other exit idea, alone and in combination, and keeps a change
only if it adds ≥ 1 point of total return **and** helps in at least 2 of 3 equal time periods. It also builds a rule on the first 60% of the
history and scores it on the last 40%. The day-by-day replay is cached for 12 h, so a run takes a few minutes. Results:
`data/strategy-lab-<date>.json`.

Ideas: holds of 10–60 sessions; profit targets of 10/20/30/50%; stop-losses of 5–20%; trailing stops of 8–25%; ATR (chandelier) stops of
2–4×ATR; breakeven stops; "not working" exits (not up after 5/10/15 sessions); one or two closes under the 5/10/20/50-day SMA; MACD histogram
below 0 and its 5/10-day integral below 0; RSI falling back under 70 or reaching 80; leaving the buy list; re-buy cooldowns of 0–20 days.

Findings (2025-03-03 → 2026-12-08):
* **Nothing improved the configured rule** (15% trailing stop, max 20 sessions: +46.1%) by the keep rule. The best build from "never sell",
  +50% target with a 20-session hold, made +47.9%, which is within noise, so the configured rule stays.
* **Indicator exits lose consistently.** Closes under the 5/10/20-day SMA, MACD histogram or integral turning negative, and leaving the buy
  list cost 15–36 points alone and with the configured rule. These stocks chop around their averages, so fast exits sell the dips and miss the
  rebounds. This is the one robust result.
* **The rest is noise.** Holding 10 sessions made −19%, 20 sessions +17%, 30 sessions −7%, 60 sessions +10%: a jagged pattern like that is luck,
  not a law. Of 2,777 random combinations, the in-sample top 10 ranked anywhere from 7th to 1,589th on the unseen 40%.
* **Out of sample, no sell rule beat holding.** Built on the first 60% and scored on 2026-03-25 → 2026-12-08: the lab's rule −1.1%, the configured
  rule −0.3%, never selling +10.4%, SPY +10.3%. Most of the configured rule's backtest gain came in its first third (2025).

## Morning brief, track record and health

* **Morning brief** (`digest`, 08:00 machine time, weekdays): picks performance vs SPY with each open pick's gain, the last day's buys and sales,
  the top 10 Buy candidates as a copy-ready line plus what entered or left it, the last day's alerts, the track record, and any health problem.
  Preview without sending: `node --experimental-strip-types src/main.ts brief`.
* **Alert track record** (dashboard + brief): every stock alert actually sent, from the first close after it, to date and after 5/20/60 sessions, raw and
  vs SPY, by source and score band. Backfilled history is excluded. The `backtest` command also reports copy-on-disclosure returns by score band.
* **Health** (`health`): a source with no successful poll in 3× its interval (at least 60 min), or a whale stream down 15+ min, gets one Telegram
  notice and a red chip on the dashboard, and another when it recovers.
* **Alert routing** (`alerts`, both off by default): `digestOnlySources` sends those sources' alerts to the morning brief instead of Telegram;
  `groupWindowSeconds` holds stock alerts so same-ticker alerts from separate passes share one message (alerts from one pass are always combined).
  As of December 2026 about 1–2 alerts a day are sent, and none of them would have merged under a 5-minute window, so both stay off.

## FDA early signals: device clearances before the market notices (unvalidated)

The idea: FDA publishes 510(k) and De Novo clearances in its own database, sometimes before the company announces
them. A small company with a meaningful new product, no press release yet and a flat share price may be mispriced.

**How it works** (`src/bots/fda.ts`, hourly):

1. Checks FDA's 510(k) download (`pmnlstmn.zip`, last ~2 months of decisions, republished weekly, usually Monday) and
   downloads it only when it changes. The **first run stores a baseline**: everything already published is ignored, so
   "first seen" is a real clock that starts now, with no look-ahead.
2. Each newly published clearance is matched to a listed company with SEC's company list: `fda.applicantMap` in
   `config/app.json` (verified subsidiaries, e.g. Cepheid → DHR) first, then the exact legal name, then a distinctive
   first word (flagged **verify**, scored lower).
3. Research: gpt-6-luna rates commercial significance 0–10 (new product / new indication / modification / line
   extension), with the product-code name and earlier clearances in the same code from openFDA; SEC full-text search and
   Google News check for an announcement; Alpaca/Yahoo bars measure the move since the decision **against the IHI
   medical-device ETF**, compared with the stock's own volatility, plus volume spike and average dollar volume; SEC XBRL
   facts give market cap and cash runway (under 12 months = dilution risk).
4. It becomes a signal in one of four setups: **quiet** (no news, no move), **announced · flat**, **announced ·
   moving**, **moved, no news**, and is scored like every other source (alert at 80+; Special 510(k)s, repeat
   clearances, mega caps, illiquid names and short cash runway all lose points).

**Paper trading** (`src/bots/fdaPaper.ts`): every candidate trading ≥ $250K a day is paper-traded two ways, side by
side: **early** (buy at the close when first seen) and **confirm** (buy only after a +3% close on 1.5× volume within 5
days). Exits: −7% stop, +14% target or 10 trading days; 60 bps round-trip costs; 1/5/10-day returns vs IHI are kept per
setup. The dashboard shows the signals, a research report per clearance (for/against, evidence, position sizing by
fixed dollar risk) and the paper results.

Until FDA publishes new records, the panel also lists **recent clearances from listed companies** already in FDA's
file, researched in the background (two a minute) or on click, ranked by score. They were public before the scanner
started, so they are for research only: never alerted, never paper-traded. A match on the company name alone must
also be filed by SEC under a medical-device or diagnostics industry code, and is labelled "verify".

Check any clearance in FDA's current file by hand:

```bash
node --experimental-strip-types src/main.ts fda check K263888
```

**Honest limits.** There is no history of when FDA records *first appeared*, so this cannot be backtested honestly;
only the forward paper results count, and they need 100+ events before they mean anything. Most clearances are routine
(a Special 510(k) is a change to the company's own device), large companies barely notice one clearance, Google News is
an unofficial feed, name matching can be wrong, and microcaps gap through stops. Research tool, not trading advice.

## Avellaneda–Stoikov market maker (paper only)

`src/mm/` implements the two-equation quoter from the "distinct-baguette" post. The math is corrected for binary prices in dollars:

* reservation price `r = s − q·γ·σ²·(T−t)`
* `δ = γ·σ²·(T−t) + (2/γ)·ln(1+γ/κ)` is the **full** spread. The post calls it the half-spread, which is wrong.
* On Polymarket, quoting both sides means resting two **bids**: `YES @ r−δ/2` and `NO @ 1−(r+δ/2)`. The pair cost is `1−δ` and the edge per matched pair is `δ − fees`.
* σ² is estimated per second from CLOB price history. κ is per dollar of distance from the mid; 50–300 is typical for 1¢-tick books.

```bash
npm run mm -- quote <market-slug>         # one quote from live books
npm run mm -- paper <market-slug> 60      # 60 minutes of paper trading; fills are stored in SQLite (mm_fills)
```

The paper fill model is **optimistic**: it counts a fill when the opposite ask trades down to the resting bid, with no queue position.
**No live trading is implemented.** `LiveExecutor` throws an error by design. Live trading needs your Polymarket wallet key and L2 API
credentials (the `POLY_*` slots in `.env`), EIP-712 order signing (for example `@polymarket/clob-client`), post-only cancel/replace,
and kill switches. Polymarket also restricts users in some jurisdictions, including the US outside its CFTC-regulated venue.
Check eligibility first.

## Honest expectations

The source post's "$100 → $864 overnight" is marketing. Form 4 filings are due within two business days, and Congress
has 30–45 days, so you are never ahead of the trade itself, only ahead of other readers. In the first live run here, the
House trades found were disclosed 24–283 days after the trade and scored 20–30. That is the filter working as intended.
The defensible product is the **filtering and scoring**, which is what the CAPPZ listing sells.
None of this is investment advice.

## Layout

```
config/app.json          non-secret settings          .env            secrets (gitignored)
src/main.ts              CLI                          src/pipeline.ts bots → convergence → brief, scheduler
src/bots/                form4 · congress · whales · convergence · brief · dips · highlights · picks · daily (brief + health)
src/strategy.ts          picks rules + sell-rule backtest  src/trackRecord.ts  alerts sent vs SPY
src/data/                sec (ticker/SIC) · sectors · committees · prices
src/lib/                 http (rate-limited) · llm (gpt-6-luna) · xml · zip · telegram
src/cappz/server.ts      CAPPZ paid agent             src/digest.ts   the sold product
src/dashboard/           live desk (state API, SSE, single-file page)
src/backfill.ts          historical House PTRs        src/backtest.ts copy vs dip-and-turn returns
src/mm/                  Avellaneda–Stoikov + paper loop
vendor/cappz/            CAPPZ paid-agent kit (Apache-2.0)
deploy/                  systemd unit, crontab        skills/         CAPPZ skill for buyer agents
data/monitor.db          SQLite (created on first run)
```
