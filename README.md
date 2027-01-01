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
| 2 CONGRESS RADAR | House Clerk FD index zip + PTR PDFs (15m); Senate eFD (30m, opt-in) | Stock/option purchases ≥ $15K, committee seats from `@unitedstates/congress-legislators` | No (rule-based PDF parser) |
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
| `proven` | Passes the copy closing-price gate of Best trades (`best.minClvT`, `minClvMarkets`). Kept after it leaves the leaderboards, which follow recent profit |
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

**House PTR PDFs are read without the LLM.** They are one fixed form, so `pdftotext` and a rule-based parser
(`parsePtrText` in `src/bots/congress.ts`) read them in milliseconds, even a 300-page filing with 3,000 trades. On the
156 filings the LLM had read before, the parser matched 760 of its 762 stored trades (the other 2 were in a scan) and
found 34 trades it had missed. Scanned PDFs are OCR'd with Tesseract (`sudo apt-get install tesseract-ocr`); the LLM
reads a filing only when the parser meets a layout it cannot read (such as noisy OCR). Every kept trade's ticker is checked
against the company it names (`src/data/tickerCheck.ts`): SEC's company list first, then a cached web search for the few
it cannot confirm; a ticker is corrected only to an SEC-listed one with a matching name (OCR's "TRY" for Travelers → TRV),
otherwise kept and marked unverified. The check is stored on each signal (`tickerCheck`, `tickerNote`, `filedTicker`).
A scanned paper form marks its amount with an X in one of eleven columns, which OCR loses, so from a scan only trades
whose ticker is written on the form are kept (no ticker is filled in from the name), and no trade may postdate its filing.

The LLM (a local model via `LLM_BASE_URL`, else **gpt-6-luna**, `OPENAI_MODEL` changes it) writes the optional CAPPZ
digest summary, stock and Polymarket research notes, and reads PTRs the parser cannot.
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

`node --experimental-strip-types src/main.ts dashboard` serves the site on http://127.0.0.1:8790 (public at info.stocksignal.cc through a Cloudflare tunnel). It is the only dashboard:
read-only, with an hourly limit on live look-ups. It collects nothing itself: `npm start` (or `serve`) must be running to keep it current, and has no web page of its own.
`research <TICKER>` adds headlines, SEC filings and an AI read to a ranked stock for 24 hours.
Four pages share one header, each with its own address: **Overview** (`#overview`: funnel, signals tape, timeline, bot status, log), **Polymarket** (`#polymarket`),
**Stocks: Congress & insiders** (`#stocks`) and **Silver** (`#silver`). Only the open page is drawn. Panels:

* **Signal funnel:** a radial cone where angle is sector and distance from the centre is score. Alerts (≥ 80) sit in the throat and are pinned and labelled.
  Faint outer dots are filings dropped as noise today, one dot per filing. Click any dot to open its score breakdown; **Table** shows the same data as a list.
* **Whale tracker:** click any wallet (or a row in Whale trades) for its open positions, P&L, the signals it was part of, and its full trade history from Polymarket's free public API.
* **Stocks & crypto bets:** under Whale tracker, watched wallets' trades in markets Polymarket itself tags as crypto, finance/companies or macro (Fed, economy), netted per outcome over 7 days. Filter by topic, click a row for its trades. Tags come from the free Gamma API (cached a week); 5- and 15-minute crypto up/down markets are left out.
* **Trade review:** click a Congress or dip trade (or search a ticker in Congress radar, history included) for the stock's path from trade to disclosure to today, and related Polymarket markets: ones naming the company, plus policy markets for the stock's sector and the member's committees (`related.sectorQueries` in `config/app.json`), with odds at trade, at disclosure and now, and watched-wallet flow. Display-only: it never changes a score.
* **Candidate rankings, Open:** the paper portfolio's open stocks: the filing each was bought on (the newest buy public at that moment), purchase date and price, price now, and gain or loss.
* **Selected signal:** every rule that added or subtracted points (blue adds, red subtracts) and the official filing link.
* Signals tape, noise filter (kill rate and drop reasons), sector × hour heatmap, 24 h timeline, Congress radar, agents (bot health and stream rate),
  desk log, briefs sent, live whale trades, dip setups, backtest results, and data cost.

The colours come from the dataviz skill's validated palette on a navy surface. On the radial chart (where every pair of colours can sit together),
three source hues pass all colour-blind checks: Form 4 blue, Congress orange, whales aqua. Dip setups are therefore drawn as a **shape** (hollow diamond), not a fourth hue.
Stacked charts, where only neighbours touch, add violet for dips. Status colours (✓ ok, ✕ error, ▲ alert) always come with an icon and a label.
It binds to localhost only; the tunnel is what makes it public.

## Military watch: new accounts betting on military action (`src/bots/military.ts`)

Before the US strike on Cuba (28 Dec 2026), 61 new Polymarket accounts bet about $17K in total, many within an hour of being created.
The new-wallet rule above needs $10K from one wallet and saw none of it. This watch reads every trade in markets on strikes, invasions,
captures, blockades and ceasefires, looks up the age of each account that buys $100+ at 2–60¢, and sends two kinds of Telegram alert:

* **🎯 MILITARY BET:** one account at most 6 hours old puts $1,000+ on an outcome at 35¢ or less ($5,000+ in a theater that sees more than 3 new accounts a day).
* **🛰️ MILITARY INTEL:** 5+ accounts under a day old, $1,500+ together, on the same side (escalation or calm) of the same theater within 24 h, **and at least
  3× that theater's normal daily number** over the previous 14 days. One warning a day per theater and side, unless the number doubles.

**One-sided bets only.** An account that bought both escalation and calm in the same theater (any market, any price) is hedging and is left out of both alerts.
INTEL also needs the crowd to lean one way: at least 3× the new accounts and 3× the dollars of the opposite side (`intelOneSided`), so a split theater, or the small side of a lopsided one, sends nothing.

At first start it reads 15 days of trades in open military markets to learn what is normal (several minutes); after that, an hourly scan fills any gap in the stream.
`node --experimental-strip-types src/main.ts military 48` lists the new-account bets on record (`--scan` reads the markets first). Settings: `whales.military` in `config/app.json`.

**How far to trust it** (checked on 8 markets; the thresholds were chosen on the same data, so expect worse live;
measured before the one-sided rule of 1 Jan 2027, which can only remove alerts or delay them):

| Market | Outcome | INTEL warnings before the event or market end | BET alerts |
|---|---|---|---|
| US strike on Cuba by Dec 31 | happened | 2: 33 h and 70 min ahead | 3 in 61 days |
| US strikes Iran by Feb 28 | happened | 2: about 18 h and 12 h ahead | 7 in 7 days |
| Maduro out by Jan 31 | happened | 0 (missed: fired only once the price had already jumped) | 1 in 18 days |
| US strikes Iran by Jan 31 | did not happen | 0 | 4 in 10 days |
| US strikes Iran by Feb 20 | did not happen | 4 | 6 in 9 days |
| US strike on Cuba by Mar 31 | did not happen | 0 | 0 in 48 days |
| US invades Venezuela by Jan 31 | did not happen | 3, all after Maduro's capture | 3 in 45 days |
| US invades Cuba in 2026 | not so far | 2, one of them after the strike | 3 in 76 days |

New accounts were no more common among $1,000+ buyers where the event happened (3–9%) than where it did not (0–23%), so a single new account proves nothing.
INTEL is a reason to look; BET is a pointer to a bet, **not a tested edge**: three events are too few to measure a return.

## Silver supply panel (`src/data/silver.ts`)

Spot price, US supply against ordinary use, fund holdings and futures positioning, with a what-if model of a US shortage or surplus. Display only: it
sends no alerts, changes no scores, and is **not a tested trading signal**. `node --experimental-strip-types src/main.ts silver` refreshes and prints it.
The page is public, so it only uses sources that allow that:

| Number | Source | Why it may be shown | Updated |
|---|---|---|---|
| Spot price, and daily averages since 2002 with a free `GOLD_API_KEY` in `.env` | gold-api.com | its terms permit commercial use | 5 min; history twice a day |
| US mine output, imports, exports | USGS monthly silver survey | US public domain | monthly, about 4 months behind |
| US by year, COMEX year-end stock, mines by country | `config/silver.json`, typed in from USGS Mineral Commodity Summaries | US public domain | by hand, each February |
| Ounces held by SLV | SEC filings | public filings | quarterly |
| Hedge-fund net position | CFTC | US public domain | weekly |

* **US balance** = mine output + recycling + imports − exports − ordinary use. The first, third and fourth are the last 6 months scaled to a year; ordinary use is the
  2021–2024 average of USGS apparent consumption. It is rough, and it is a US figure: metal that leaves the US is still in the world market.
* **Outlook** (`src/data/silverForecast.ts`): the next month for the price and futures position, and the next published period for trade, mine output and SLV holdings, each with an
  8-in-10 range. The middle is the latest value (the last three months' average for trade and mines), because nothing tested did clearly better: on 179 separate months (2012–2026, each
  trained on earlier data only) ridge, random forest, extra trees and LightGBM were 4–22% less accurate than "no change", ARIMA, ETS and Theta tied, and Chronos-2 (1.6% better) and
  an AutoGluon ensemble (2.5% better, 83 months) were within noise. The price range scales with recent volatility and held about 79% of the time. It says how far, not which way.
* **COMEX, London and Shanghai stocks and the World Silver Survey are summarized and linked, not reproduced.** Showing that data on a public or commercial page
  needs a licence or written permission (CME also forbids automated access). The summaries are the `reports` list in `config/silver.json`: written by hand, in our own
  words, rounded and dated. The panel marks one as possibly out of date after 45 days (or its own `maxAgeDays`). Never paste those tables in or fill them from a feed.

## When an alert fires

* **Stock signals** (Form 4, Congress, dips): score ≥ `minScore` (80).
* **Whale signals**: score ≥ `whales.minScore` (90). They also must clear three rules, whatever their score:
  * not a sports game, minute-by-minute crypto or weather market (`whales.excludeSlugPrefixes`, plus game-shaped slugs and titles; `whales.alertSportsAndCrypto: true` turns this off);
  * not contested: no watched wallet bought another outcome of the same market in the last `whales.contestedLookbackHours` (6);
  * a consensus needs `whales.alertMinWallets` (4) or more wallets.
* Signals that fail a rule are still stored, scored and shown on the dashboard, marked "– muted" with the reason. The paid CAPPZ digest leaves them out.
* Military signals skip the score bar and these rules: they have their own (see Military watch).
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
node --experimental-strip-types src/main.ts backfill house 2025 2026 --concurrency 6    # ~1,000 PTRs, parsed without the LLM
node --experimental-strip-types src/main.ts backfill house 2025 2026 --reread           # re-read filings already read; adds only trades not yet stored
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
* **Entry rule** (`picks.entry`): a stock's *day 0* is the first session it ranks as a Buy candidate. It can be bought from the open two
  sessions later, if it is still a candidate with a rank of 70 or more and volatility of 80% or less, and not every buyer is a new insider.
  `uptrend` (since 2026-12-29): on the last finished session before the buy, the low must be above the 23-day EMA and RSI(5) above RSI(14). In tests it raised the gain since
  March 2025 and lowered the largest drop, but cost 0.4 to 1.4 points a year over 2018–2026.
  `sma4h` (the SMA4H/SMA4L check, `"aboveRising"`) is off since 2026-12-29: it neither avoided falling stocks nor added profit (see below). `maxFilingDays`: a stock leaves the watch list 15 calendar days after its newest buy filing.
* **Sizing (the cumulative return):** 20 slots. Each new pick gets 5% of the portfolio's *current* value (or the cash left, if less), the
  highest-ranked Buy candidates first. Money not in a pick stays in cash and earns nothing; 0.1% costs on each side. The cumulative return is portfolio value ÷ 100 − 1, so gains
  compound, and it is shown against SPY over the same days. Per-pick gains (entry → now, or entry → sale) are
  listed separately.
* **Add to winners** (`picks.entry.addAtPct`, `addPct`): once per stock, after it closes 60% above the entry price, a second normal-size buy (5% of the portfolio) if there is cash for at
  least half of it. The entry price becomes the average of the two, and the sell rule uses that average. Announced as **BUY MORE**; `/api/open-picks` shows it as a higher `weight`.
* **Sell rule** (`picks.exit`), the first of these: **down 10%** from the entry price (`stopPct`); **not above the entry price** after 15 sessions, or on any
  later close (`notWorkingDays`); **30% below its highest close** since the buy (`trailPct`). Decided on finished daily closes, as in the backtest, and sold at
  the first check of the next session. Losers go quickly; winners run until a real reversal. A sold stock
  can be bought again after 10 trading days (`picks.cooldownDays`). An insider *sale* (Form 4 code S) in a held stock is flagged on the pick and on
  Telegram, but does not sell it (untested).
* **Telegram buy alerts come at entry, not at filing** (`alerts.buyAlertAt: "entry"`). A stock buy filing (Form 4, House, Senate, dip setup)
  is not pushed when it arrives: it is recorded, shown on the dashboard and summarised in the morning brief. When stocks meet the
  entry rule, one consolidated **🟢 BUY SIGNAL** message lists them all: price, rank and setup, the day they became candidates, why (the buyers), and whether the paper portfolio bought them. Sales by the portfolio go in the same message.
* **No repeats after a restart.** Everything is in the database: day 0 of each candidate (kv `picks:watch`), the sessions the bot ran
  (`picks:checked`), every buy signal sent (table `buy_signals`), and every pick bought and sold (`picks`). A stock leaves the watch list only after
  a whole session in which the bot ran and never saw it, so downtime does not reset it. A stock is not announced again within 10 sessions
  (`picks.cooldownDays`) of its last signal. Only the first run after this feature ships sends one large message: every stock that already
  qualifies. The dashboard lists the signals sent, with the price then and now. Sells, Polymarket and other non-stock alerts are still sent as they arrive. `"filing"` restores alerts on arrival.
* Polymarket whale flow names no stock: it only adds up to 20 rank points to a company named in the market.

`node --experimental-strip-types src/main.ts picks` lists the portfolio; the dashboard panel shows it with both equity curves.

### Walk-forward test of buy and sell indicators (December 2026)

211 buy rules and 218 sell rules (the indicators of `trading-technical-indicators` and `PyIndicators`, TradingView's built-ins, fast/slow
average crosses, filing signals, stops, targets and time limits, near-duplicates removed) were tested alone, in pairs and in threes. Buys need
all their rules; the first sell rule to fire sells. Rules were chosen on data before each quarter of 2026 and traded unchanged through it, from
2026-01-02 to 2026-12-28, at the next open with 0.1% costs. History starts in January 2025.

* **No rule size beat SPY (+8.3%).** One rule +0.5%, two −3.8%, three +0.6%, any mix up to three −4.0%.
* **Past rank did not predict future rank.** The correlation between a rule set's 2025 and 2026 return was between −0.10 and +0.05.
* **Shorter watch windows did better on average.** Over 52,709 rule sets the average 2026 return fell from −1.9% (10 days after filing) to −6.2%
  (90 days). Hence `maxFilingDays: 15`.
* **Records:** `research/walk-forward-2026/` has the rules labelled Q1-2026 to Q4-2026 and every trade with the rule that sold it.
* **Limits:** four quarters is a small sample, and Form 4 filings before December 2025 are not in the history, so 2025 is House trades only.

**Seven-year version (Q1-2020 to Q4-2026).** The same method on every insider purchase in the SEC's bulk data (3,661 companies with prices, including
ones since delisted), learning from January 2018, for 28 quarters. 28.7 million rule sets scored.

| 2020-01-02 to 2026-12-28 | Total | Per year | Largest drop |
|---|---|---|---|
| SPY | +153.2% | +14.2% | 33.8% |
| Small caps (IWM) | +75.8% | +8.4% | 41.2% |
| Up to 3 rules, re-chosen each quarter (main test) | +121.7% | +12.0% | 43.6% |
| 1 rule / 2 rules / 3 rules | +25.0% / +60.3% / +25.2% | +3.2% / +7.0% / +3.3% | 43 to 45% |
| Up to 3 rules, chosen on the last two years only | +33.8% | +4.2% | 40.4% |
| The live insider rule, unchanged throughout | +66.6% | +7.6% | 43.2% |

* **No version beat SPY.** The main test beat it in 13 of 28 quarters. The 20 best-ranked rule sets of each quarter averaged +5.1% a year, and without its
  five best stocks the main test made +78.8%, so part of its result is luck.
* **Past rank again did not predict the next quarter** (average correlation −0.03).
* **Watch window: 5 days after filing did best on average** (+2.8% a year for random rule sets, falling to −0.6% at 90 days). For the live rule 15 days made
  +66.6% and 5 days +59.4%, so `maxFilingDays` stays 15.
* **The volatility cap matters most** in the live rule: without it −14.5%. Without the SMA4 gate +77.8%, without the new-insider rule +51.2%, without
  the rank minimum +63.0%.
* **Avoiding falling stocks:** with rank 70 and volatility ≤ 80%, 26.5% of insider buys fell 10% or more within 20 sessions; adding the SMA4 check, 26.7%
  (candidates must already be above their 20-day average). 50-day above 200-day average: 22.7%. Volatility ≤ 40%: 15.0%, but about 4 points a year less profit.
* **Limits:** Form 4 only, no Congress trades; idle cash earns nothing; 257 companies have no price data; 50 false price jumps (bankruptcies, reused tickers) were flattened.
* **Records:** `research/walk-forward-2020-2026/` has the rules for each quarter and every trade.

**Congress, non-recurring buyers, and the start date (December 2026).** Every House and Senate e-filed purchase since 2017 was added (5,300 of $15K or more, 250
members; scanned forms skipped). A single start in January 2020 flatters any rule that bought the spring 2020 low and held, so rules were compared over 97 monthly
starts (2018 to 2025), each held up to two years. SPY averaged +15.0% a year. Rank ≥ 70, volatility ≤ 80%, 15-day window:

| Follow | RSI 80 + 15-session sale | 15-session sale only | same, plus the SMA4 check |
|---|---|---|---|
| Insiders | +4.8% | +7.0% | +6.9% |
| Insiders, non-recurring | +3.8% | +8.4% | +7.4% |
| Congress | +6.8% | +9.3% | +8.0% |
| Congress, non-recurring | +5.7% | +9.5% | +7.8% |
| Congress + insiders (live) | +6.4% | +7.8% | +7.1% |
| Congress + non-recurring insiders | +5.8% | +8.3% | +8.9% |

* **No group or rule beat SPY on average.** The best beat it from about a quarter of the start dates.
* **RSI 80 dropped:** worse in all ten groups. **SMA4 dropped:** worse in most groups. **New-insider skip kept:** better in all eight comparisons (+0.4 to +2.1 a year).
* **Non-recurring** = the person's first purchase of that stock in 12 months. Skipping recurring insiders added about 0.5 to 1.7 points a year. Not in use yet.

**How the picks are closed (December 29, 2026).** The rule before this one sold only stocks that were not up after 15 sessions, so winners were never closed.
254 sell criteria (212 indicators, plus profit, stop, trailing, time and stall rules) were tested alone, in pairs and in threes, joined with AND and with OR.

| Sell when (20 slots, idle money in cash) | Graph, Mar 2025 → Dec 28, 2026 | 16 start months | A random 25% of stocks left out | Per year before the graph | Per year, 2018–2026 |
|---|---|---|---|---|---|
| not up after 15 sessions (rule before) | +67.7% | +10.6% | +53.7% | +8.7% | +9.2% |
| **the same, or −10%, or 30% off the high (in use)** | **+79.7%** | **+12.6%** | **+63.0%** | **+10.5%** | **+10.9%** |
| the same, or −10%, or 35% off the high | +74.7% | +13.6% | +60.8% | +10.4% | +10.5% |
| the same, or −10%, or 10% off the high | +10.6% | −1.3% | +15.2% | – | – |
| profit and under the 20-day average, or no gain in 20 sessions, or −20% (tried first) | +13.5% | +1.0% | – | +9.8% | +12.2% |
| SPY | +26.5% | +14.4% | – | +15.2% | +15.0% |

* **Why the first attempt failed on the graph:** a close under the 20-day average is too tight for a stock that is running. It sold WDC at +141% (later +665%), AMD at +33% (+289%)
  and INTC at +1% (+145%), and traded 4.5 times as often. It did better over the whole history, but not here.
* **Few sales are winners** (about 10%), but they are large: the average closed trade made about +11% on the graph, against −5% for the rule before.
* **It does not reliably beat SPY.** Over the long history it trails SPY by about 4 points a year. About 50 of the graph's points come from three stocks bought in 2025.
* The rules were scored on data before the graph starts, but the final choice also looked at the graph, so the graph is not an independent test. 25% to 40% trailing stops and stops of 10% to 15% gave similar results;
  15% and 20% trailing stops did much worse on the graph.
* **Idle money stays in cash.** Holding it in SPY (`picks.idleIn: "SPY"`) is built in but off.
* **Swing trading does not help.** Stepping out of a held stock into cash and buying it back was tested 1,305 ways (15 sell signals, 29 ways back in, from any gain or only once up 20% / 50%).
  None beat simply holding on all four measures; the middle result was +53% on the graph against +92% for no swing (research engine, same picks). Selling 10% off the high and
  buying back 5% lower: +46%. In that version fewer than half the stocks were ever bought back.
* **No buy rule beat the one in use** when chosen on past data only (about 92,000 AND/OR rules). Buying dips made +1.5% to +3.4% a year.

**Adding to winners (December 29, 2026).** About 85 further ideas were tested around the rule in use, on 2018 to 2026 and on the graph's period. Idle money in cash:

| | Graph, Mar 2025 → Dec 28, 2026 | Past year | 16 start months | A random 25% of stocks left out | Largest drop | Per year before the graph | Per year, 2018–2026 |
|---|---|---|---|---|---|---|---|
| no adding (rule before) | +79.7% | +24.2% | +12.6% | +63.0% | 29% | +10.0% | +11.0% |
| add 100% once up 50% | +85.6% | +17.6% | +18.5% | +98.0% | 37% | +11.0% | +11.8% |
| **add 100% once up 60% (in use; tested before the uptrend rule)** | **+115.6%** | **+34.6%** | **+20.1%** | **+94.5%** | **36%** | **+10.9%** | **+11.7%** |
| add 100% once up 75% | +133.0% | +50.9% | +25.5% | +93.4% | 31% | +10.8% | +11.6% |
| SPY | +26.5% | +7.0% | +14.4% | – | – | +15.2% | +15.0% |

**Uptrend buy rule, added 2026-12-29** (`uptrend`): the dashboard backtest went from +115.6% to +121.9%, the past year from +34.6% to +40.4%, and the largest drop from 36.1% to 28.4%.
Over 2018–2026 it earned less per year (+10.2% against +11.6% on the full stock list). It was chosen for the smaller drops and the results since 2025, not for the long history.

* All 32 settings tried (up 20% to 150%, adding 50% to 200%) beat no adding before the graph; at 60% it did in 7 of 8 start years. The gain there is about 1 point a year: the graph's jump is mostly luck.
* **No earlier exit helped on the long history:** RSI(5) under RSI(14) made 0% to +8.3% a year against +10.0%, volume climax +7.8% to +9.5%, 4 to 10×ATR trails +7.0% to +9.9%, RSI 80 +6.9% to +8.6%.
  A 25% trail once a stock is up 200% was level or slightly better (+10.4%), too small to use.
* **No better:** 5 to 12 or 25 to 40 stocks, smaller positions in volatile stocks, buying only when SPY is above its 50 or 200-day average, swapping the weakest stock for a new one,
  other re-buy waits, other filing ages, Congress only, insiders only, a higher minimum rank.

### How the entry rule was chosen (`strategy entry`)

This section and the two below record how earlier versions of the rules were chosen. The rules in use are the ones listed above.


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
* **Health** (`health`): a source with no successful poll in 3× its interval (at least 12 hours), or a whale stream down 60+ min, gets one Telegram
  notice and a red chip on the dashboard, and another when it recovers. A hung poll is written off after 30 min or 3× its interval, whichever is longer
  (House/Senate: 6 hours, for slow local-LLM reads), and polling resumes without a restart. Form 4 re-reads the last few days of the SEC feed at start and
  every 6 hours, so filings missed in an outage are picked up late rather than lost.
* **Alert routing** (`alerts`, both off by default): `digestOnlySources` sends those sources' alerts to the morning brief instead of Telegram;
  `groupWindowSeconds` holds stock alerts so same-ticker alerts from separate passes share one message (alerts from one pass are always combined).
  As of December 2026 about 1–2 alerts a day are sent, and none of them would have merged under a 5-minute window, so both stay off.

## FDA early signals (removed December 2026)

An FDA scanner (new 510(k) / De Novo clearances matched to listed companies, scored, paper-traded and ranked with the picks) ran
until December 2026. It was removed after a backtest found no edge. Every clearance since January 2023 was replayed from openFDA with a
14-day publishing lag (1,487 tradable signals from 140 companies) and traded with the picks engine. The rule was re-chosen each quarter
from 422,787 rules: the existing buy and sell rules, plus "3-day average above the 10/20/50/200-day average" buys and "3-day average
falls under the slower average" sells. Out of sample (2024-01-04 → 2026-12-22) it returned −11.2% against SPY +55.4% and the medical
device ETF IHI +7.4%. In hindsight only 50 of the 422,787 rules beat SPY over the whole period, about what chance alone would produce.
The code is in git history before this removal.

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
