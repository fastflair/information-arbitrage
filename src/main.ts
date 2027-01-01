#!/usr/bin/env node
/**
 * information-arbitrage CLI
 *   run                     monitor 24/7 (all enabled bots on their intervals)
 *   once [bot ...]          one pass then exit (for cron); bots: form4 house senate whales
 *   status                  last-24h counts, LLM tokens, what's configured
 *   digest [hours]          print the CAPPZ product JSON locally (no payment)
 *   serve                   CAPPZ paid agent (HTTP) + the monitor in the same process
 *   dashboard [--port N]    the public read-only site (http://127.0.0.1:8790); `run` or `serve` collects what it shows
 *   research <TICKER>       headlines, SEC filings and an AI read for one ranked stock; the site shows it for 24 h
 *   whales refresh | list   rebuild the whale watchlist now / show it (it also refreshes every watchlistRefreshHours)
 *   military [hours] [--scan]   new accounts betting on military action (default 48 h); --scan reads open markets first (prints; sends nothing)
 *   whales clv              score every watched wallet by copy closing-line value now (the Best trades gate)
 *   backfill house <year…> [--limit N] [--concurrency N] [--budget TOKENS] [--reread]   load historical House PTRs (--reread: read filings read before again, store only missing trades)
 *   backtest [--sources house,senate,form4] [--min-score N]   copy-on-disclosure vs dip-and-turn returns
 *   picks                   the paper portfolio of recommended buys (open and closed)
 *   silver                  refresh and print the silver supply panel's numbers (prints; sends nothing)
 *   brief                   preview the morning Telegram brief (prints; sends nothing)
 *   strategy entry [--fresh] test when to buy (delays, pullbacks, freshness, confirmations); keep only what adds profit
 *   strategy lab [--fresh]  try every exit idea; keep only what adds profit (cached replay; honest 60/40 check)
 *   strategy [--start YYYY-MM-DD]   backtest the picks portfolio: replay rankings day by day, grid-search the sell rule
 *   mm quote <slug>         one Avellaneda–Stoikov quote on a live Polymarket market
 *   mm paper <slug> [min]   paper-trade the quoter on live books (default 30 min)
 *   polyus balance          read-only check of your Polymarket US API keys (account balances)
 */
import { BOTS, botEnabled, buildCtx, runBot, runForever, type BotName } from './pipeline.ts';
import { isoDaysAgo } from './context.ts';
import { buildDigest } from './digest.ts';
import { serveCappz } from './cappz/server.ts';
import { loadMarket, paperLoop, snapshot } from './mm/paper.ts';
import { loadWatchlist, refreshWatchlist } from './bots/whales.ts';
import { createMilitaryWatch, militaryBets } from './bots/military.ts';
import { refreshCopyClv } from './bots/clv.ts';
import { researchItem, researchPass } from './bots/research.ts';
import { researchLines } from './bots/polyBets.ts';
import { backfillForm4, backfillHouse } from './backfill.ts';
import { runBacktest } from './backtest.ts';
import { runStrategyBacktest } from './strategy.ts';
import { runStrategyLab } from './strategyLab.ts';
import { runEntryLab } from './entryLab.ts';
import { picksView } from './bots/picks.ts';
import { buildMorningBrief } from './bots/daily.ts';
import { startDashboard } from './dashboard/server.ts';
import { startBackgroundJobs } from './backgroundJobs.ts';
import { researchStock } from './bots/stockResearch.ts';
import type { Highlight } from './bots/highlights.ts';
import { refreshSilver, silverView, tonsToMoz } from './data/silver.ts';
import { createPolyUs } from './polyus/client.ts';
import { scoreSignal } from './bots/convergence.ts';
import { formatBrief } from './bots/brief.ts';
import { refreshHighlights } from './bots/highlights.ts';



const [cmd = 'help', ...args] = process.argv.slice(2);
const flag = (name: string, def: string) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const ctx = buildCtx();

switch (cmd) {
  case 'run':
    startBackgroundJobs(ctx);
    await runForever(ctx);
    break;
  case 'once': {
    const bots = (args.length ? args : BOTS.filter((b) => botEnabled(ctx, b))) as BotName[];
    for (const b of bots) {
      if (!BOTS.includes(b)) throw new Error(`Unknown bot "${b}". Use: ${BOTS.join(', ')}`);
      await runBot(ctx, b);
    }
    break;
  }
  case 'status': {
    const s = ctx.secrets;
    console.log(JSON.stringify({
      config: {
        sec: s.secUserAgent ? 'set' : 'MISSING (form4 + sectors off) — set SEC_USER_AGENT',
        openai: s.openaiKey ? `set (${s.openaiModel})${s.llmBaseUrl ? ' · fallback for scanned PDFs' : ''}` : s.llmBaseUrl ? 'not set (scanned House PDFs skipped)' : 'MISSING (house PDFs + summaries off)',
        localLlm: s.llmBaseUrl ? `${s.llmBaseUrl} (${s.llmModel || 'default model'})` : 'off (set LLM_BASE_URL to use a local model)',
        telegram: s.telegramToken && s.telegramChatId ? 'set' : 'off (alerts print to console)',
        bots: Object.fromEntries(BOTS.map((b) => [b, botEnabled(ctx, b)])),
        minScore: ctx.cfg.minScore,
      },
      last24h: ctx.db.counts(isoDaysAgo(1)),
      seen: Object.fromEntries(['form4', 'house', 'senate'].map((x) => [x, ctx.db.seenCount(x)])),
      llmTokensToday: ctx.db.tokensToday(),
      topAlerts: ctx.db.recent(isoDaysAgo(1), ctx.cfg.minScore).slice(0, 5).map((x) => `${x.score} ${x.source} ${x.ticker ?? x.subject} ${x.actor}`),
    }, null, 2));
    break;
  }
  case 'digest':
    console.log(JSON.stringify(await buildDigest(ctx, { kind: 'digest', hours: Number(args[0]) || 24, minScore: args[1] !== undefined ? Number(args[1]) : undefined }, { includeCongress: true, summarize: args.includes('--summary') }), null, 2));
    break;
  case 'dashboard':
    startDashboard(ctx, Number(flag('port', String(ctx.cfg.dashboard.port))));
    break;
  case 'research': {
    const t = (args[0] ?? '').toUpperCase(), h = ctx.db.kvGet<{ list: Highlight[] }>('highlights')?.list.find((x) => x.ticker === t);
    if (!h) throw new Error(`${t || 'No ticker given'}: not a ranked stock (see: highlights)`);
    console.log(JSON.stringify(await researchStock(ctx, h, true), null, 2));
    break;
  }
  case 'serve':
    await serveCappz(ctx);
    startBackgroundJobs(ctx);
    if (!args.includes('--no-monitor')) await runForever(ctx);
    break;
  case 'whales': {
    if (args[0] === 'clv') {
      const r = await refreshCopyClv(ctx), names = new Map(loadWatchlist(ctx.db).map((w) => [w.wallet, w]));
      const o = { minClvT: 2.5, minClvMarkets: 30, ...(ctx.cfg.whales as { best?: { minClvT?: number; minClvMarkets?: number } }).best };
      console.log(`copy CLV: price ${r.delayMin} min after each pre-event buy vs the closing price, last ${r.days} days · gate t ≥ ${o.minClvT} over ${o.minClvMarkets}+ markets`);
      for (const [w, c] of Object.entries(r.wallets).sort((a, b) => (b[1].t ?? -99) - (a[1].t ?? -99)))
        console.log(`${(names.get(w)?.name || w.slice(0, 12)).slice(0, 22).padEnd(22)} ${String(c.n).padStart(4)} bets ${String(c.markets).padStart(4)} markets  ${(c.pts >= 0 ? '+' : '') + c.pts.toFixed(2)} pts  t ${c.t ?? '—'}  ${c.pctPos}% beat the close  settled z ${names.get(w)?.stats?.z ?? '—'}${c.t !== null && c.t >= o.minClvT && c.markets >= o.minClvMarkets && c.pts > 0 ? '  ✓' : ''}`);
      break;
    }
    if (args[0] === 'research') {
      // whales research            → one background pass over Best trades and Potential bets
      // whales research <bet id>   → (re)research one tracked bet now, analyst included
      if (args[1]) {
        const b = ctx.db.raw.prepare('SELECT * FROM poly_bets WHERE id = ?').get(Number(args[1])) as any;
        if (!b) throw new Error(`No tracked bet ${args[1]}`);
        const r = await researchItem(ctx, { tokenId: b.token_id, conditionId: b.condition_id, title: b.title, outcome: b.outcome, slug: b.event_slug, price: b.last_price ?? b.entry, endDate: null }, { llm: true, force: true });
        console.log(`${b.title} — ${b.outcome} @ ${(b.last_price ?? b.entry).toFixed(3)}${r.error ? `  (error: ${r.error})` : ''}`);
        for (const l of researchLines(r, b.last_price ?? b.entry)) console.log(l);
        for (const s of r.sources) console.log(`  source: ${s.title} ${s.url}`);
      } else console.log(await researchPass(ctx));
      break;
    }
    if (args[0] === 'refresh') await refreshWatchlist(ctx, true);
    const list = loadWatchlist(ctx.db);
    if (args[0] === 'list' || args[0] === 'refresh') for (const w of list) console.log(`${String(w.rank).padStart(3)}  ${w.wallet}  ${(w.name ?? '').slice(0, 24).padEnd(24)}  ${w.tags.join(',').padEnd(18)}  pnl $${Math.round(w.pnl).toLocaleString()}${w.stats ? `  win ${Math.round(w.stats.winRate * 100)}% (exp ${Math.round((w.stats.expectedWinRate ?? w.stats.avgEntry) * 100)}%) z ${w.stats.z ?? '?'} edge ${w.stats.edge >= 0 ? '+' : ''}${Math.round(w.stats.edge * 100)}pts avg entry ${w.stats.avgEntry.toFixed(2)} (${w.stats.closed} resolved)` : ''}`);
    else console.log('Usage: whales refresh | whales list | whales clv | whales research [bet id]');
    break;
  }
  case 'military': {
    const hours = Number(args.find((a) => /^\d+$/.test(a)) ?? 48), since = Date.now() / 1000 - hours * 3600;
    // Signals are not stored here, so the running monitor still sends its own alerts.
    if (args.includes('--scan')) await createMilitaryWatch(ctx, async () => {}, { dryRun: true }).scan(args.includes('--full') ? undefined : hours);
    const groups = new Map<string, ReturnType<typeof militaryBets>>();
    for (const b of militaryBets(ctx, since)) { const k = `${b.theater} · ${b.direction}`; (groups.get(k) ?? groups.set(k, []).get(k)!).push(b); }
    console.log(`New accounts betting on military action, last ${hours} h`);
    for (const [k, bs] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
      console.log(`\n${k}: ${new Set(bs.map((b) => b.wallet)).size} new accounts, $${Math.round(bs.reduce((a, b) => a + b.usd, 0)).toLocaleString()}`);
      for (const b of bs.sort((x, y) => y.usd - x.usd).slice(0, 8)) console.log(`  ${new Date(b.lastTs * 1000).toISOString().slice(5, 16)}  $${String(Math.round(b.usd)).padStart(6)} @ ${(b.usd / b.shares).toFixed(3)}  account ${b.ageHours.toFixed(1).padStart(5)} h old  ${b.title} — ${b.outcome}  ${b.wallet.slice(0, 10)}${b.hedged ? '  HEDGED (both sides, not counted)' : ''}`);
    }
    break;
  }
  case 'backfill': {
    if (args[0] === 'form4') { await backfillForm4(ctx, Number(args[1] ?? flag('days', '90')) || 90); break; }
    if (args[0] !== 'house') throw new Error('Usage: backfill house <year…> [--limit N] [--concurrency N] [--budget TOKENS] [--reread] | backfill form4 [days]');
    const years = args.slice(1).filter((a) => /^\d{4}$/.test(a)).map(Number);
    await backfillHouse(ctx, years.length ? years : [new Date().getUTCFullYear()], { limit: Number(flag('limit', '100000')), concurrency: Number(flag('concurrency', '4')), budget: Number(flag('budget', '0')) || undefined, reread: args.includes('--reread') });
    break;
  }
  case 'highlights': {
    for (const h of await refreshHighlights(ctx)) {
      const b = h.buys[0], sh = h.shape;
      console.log(`${h.setup.padEnd(9)} $${h.ticker.padEnd(6)} ${h.company.slice(0, 22).padEnd(22)} $${sh.last.toFixed(2).padStart(8)}  range ${String(sh.rangePct).padStart(5)}%  pos ${sh.pos.toFixed(2)}  vs20d ${String(sh.vsMa20Pct).padStart(5)}%  vs50d ${String(sh.vsMa50Pct ?? '—').padStart(5)}%  catalyst ${String(h.catalyst).padStart(3)}  ${h.why}`);
      console.log(`          ${h.buys.length} buy(s): ${b.actor} ${b.date} @ ${b.entry ?? '?'} (${b.vsEntryPct ?? '?'}% now)${h.whale.wallets ? ` · ${h.whale.wallets} watched wallet(s) on ${h.whale.markets.length} market(s)` : ''}${h.sells ? ` · ${h.sells} sell(s)` : ''}`);
    }
    break;
  }
  case 'backtest':
    await runBacktest(ctx, { sources: flag('sources', 'house,senate,form4').split(','), horizons: [20, 60], dips: [5, 10, 15, 20], minScore: Number(flag('min-score', '0')) });
    break;
  case 'picks': {
    const v = picksView(ctx), sm = v.summary, f = (x: number | null) => (x === null ? 'n/a' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`);
    console.log(`picks since ${v.started?.day ?? '(not started)'} · ${v.describe} · value ${f(sm.valuePct)} vs SPY ${f(sm.spyPct)} · ${sm.open}/${sm.maxPositions} open, ${sm.closed} closed`);
    for (const p of v.open) console.log(`  OPEN   $${p.ticker.padEnd(6)} ${p.entry_date} @ ${p.entry_price.toFixed(2)} → ${(p.last_price ?? p.entry_price).toFixed(2)}  ${f(p.gain)}`);
    for (const p of v.closed) console.log(`  CLOSED $${p.ticker.padEnd(6)} ${p.entry_date} @ ${p.entry_price.toFixed(2)} → ${p.exit_date} @ ${p.exit_price!.toFixed(2)}  ${f(p.ret)}  ${p.exit_reason}`);
    break;
  }
  case 'silver': {
    const src = await refreshSilver(ctx, true), v = silverView(ctx)!, b = v.balance;
    console.log(`spot $${v.spot?.price.toFixed(2) ?? 'n/a'}`);
    if (b) console.log(`US, tons a year at the pace of ${b.from.slice(0, 7)} to ${b.to.slice(0, 7)}: mine ${b.mine} + scrap ${b.scrap} + imports ${b.imports} - exports ${b.exports} - ordinary use ${b.use} = ${b.balance} (${tonsToMoz(b.balance).toFixed(0)} Moz)`);
    if (v.slv.latest) console.log(`SLV fund: ${v.slv.latest.v.toFixed(1)} Moz (${v.slv.latest.d}) ${v.slv.changePct}% on the quarter`);
    for (const [k, o] of Object.entries(v.outlook ?? {})) if (o) console.log(`outlook ${k.padEnd(8)} ${o.from.v.toFixed(2)} (${o.from.d}) -> ${o.d}: ${o.mid.toFixed(2)}, 8-in-10 range ${o.lo.toFixed(2)} to ${o.hi.toFixed(2)}${o.held === null ? '' : `, past ranges held ${Math.round(o.held * 100)}% of ${o.tests}`}`);
    for (const [k, x] of Object.entries(src)) if (!x.ok) console.log(`FAILED ${k}: ${x.error}`);
    break;
  }
  case 'brief':
    console.log(await buildMorningBrief(ctx, false)); // preview only: nothing is sent
    break;
  case 'strategy': {
    if (args[0] === 'entry') {
      const L = await runEntryLab(ctx, { start: flag('start', '2025-03-01'), fresh: args.includes('--fresh') });
      const sc = (s: any) => `${String(s.total).padStart(6)}%  thirds ${s.thirds.map((x: number) => `${x}%`).join(' / ')}  maxDD ${s.dd}%  trades ${s.trades}  win ${s.win}%`;
      console.log(`\n${L.start} → ${L.end} · ${L.tradingDays} sessions · exit: ${L.exit} · SPY ${L.spy}%`);
      console.log(`same-day close (optimistic): ${sc(L.sameDayClose)}\nbaseline, next open:         ${sc(L.baseline)}\n`);
      console.log('── each idea alone, on top of the baseline (✓ = passes the keep rule) ──');
      for (const a of L.alone) console.log(`${a.dim.padEnd(16)} ${a.change.padEnd(36)} ${String(a.total).padStart(6)}% ${a.helps ? '✓' : ' '}  thirds ${a.thirds.join('% / ')}%  trades ${a.trades}`);
      console.log('\n── greedy build ──');
      for (const l of L.greedy.log as any[]) console.log(l.kept ? `round ${l.round}: KEEP ${l.kept}  ${l.from}% → ${l.to}% (thirds ${l.thirds.join('% / ')}%)` : `round ${l.round}: nothing else passes (best tried: ${l.bestTried.slice(0, 3).map((t: any) => `${t.change} ${t.total}%`).join(', ')})`);
      console.log(`RESULT: ${L.greedy.rule}\n        ${sc(L.greedy)}`);
      console.log(`under other exits (baseline → greedy): ${L.otherExits.map((o) => `${o.exit} ${o.baseline}% → ${o.greedy}%`).join(' · ')}`);
      const h = L.holdout;
      console.log(`\n── honest check: built on the first 60%, scored on ${h.from} → ${h.to} (unseen) ──\nchosen on train: ${h.chosenOnTrain}`);
      console.log(`  unseen 40%: chosen ${h.chosen.total}% | full-history greedy ${h.fullGreedy.total}% | baseline ${h.baseline.total}% | same-day close ${h.sameDay.total}% | SPY ${h.spy}%`);
      const R = L.random;
      console.log(`\n── ${R.n} random combinations (≥ 30 trades) ── median ${R.median}%, ${R.beatBaseline} beat the baseline · median on the unseen 40%: ${R.medianTest}%`);
      for (const x of R.top) console.log(`${String(x.total).padStart(6)}%  unseen ${String(x.test).padStart(6)}% (rank ${x.testRank})  ${x.rule}`);
      console.log(`best on the first 60% alone: ${R.bestOnTrain.rule}: ${R.bestOnTrain.train}% then ${R.bestOnTrain.test}% unseen`);
      break;
    }
    if (args[0] === 'lab') {
      const L = await runStrategyLab(ctx, { start: flag('start', '2025-03-01'), fresh: args.includes('--fresh') });
      const sc = (s: any) => `${String(s.total).padStart(6)}%  thirds ${s.thirds.map((x: number) => `${x}%`).join(' / ')}  maxDD ${s.dd}%  trades ${s.trades}  win ${s.win}%`;
      console.log(`\n${L.start} → ${L.end} · ${L.tradingDays} sessions · SPY ${L.spy.total}% (thirds ${L.spy.thirds.join('% / ')}%)`);
      console.log(`never sell:        ${sc(L.never)}\nconfigured rule:   ${sc(L.configured)}  (${L.configured.rule})\n`);
      console.log('── each idea alone: added to "never sell" | added to the configured rule  (✓ = helps by the keep rule) ──');
      for (const a of L.alone) console.log(`${a.dim.padEnd(20)} ${a.change.padEnd(34)} ${String(a.aloneTotal).padStart(6)}% ${a.aloneHelps ? '✓' : ' '} | ${String(a.withConfigured).padStart(6)}% ${a.withConfiguredHelps ? '✓' : ' '}`);
      const showLog = (title: string, g: any) => { console.log(`\n── ${title} ──`); for (const l of g.log) console.log(l.kept ? `round ${l.round}: KEEP ${l.kept}  ${l.from}% → ${l.to}% (thirds ${l.thirds.join('% / ')}%)` : `round ${l.round}: nothing else passes (best tried: ${l.bestTried.slice(0, 3).map((t: any) => `${t.change} ${t.total}%`).join(', ')})`); console.log(`RESULT: ${g.rule}\n         ${sc(g)}`); };
      showLog('greedy build from "never sell" (full history)', L.greedy);
      showLog('greedy build from the configured rule (full history)', L.greedyFromConfigured);
      const h = L.holdout;
      console.log(`\n── honest check: built on the first 60% only, scored on ${h.from} → ${h.to} (never seen) ──`);
      console.log(`chosen on train: ${h.chosenOnTrain}\n  on the unseen 40%: ${h.chosen.total}%  |  configured rule ${h.configured.total}%  |  full-history greedy ${h.fullGreedy.total}%  |  never sell ${h.never.total}%  |  SPY ${h.spy.total}%`);
      const R = L.random;
      console.log(`\n── ${R.n} random combinations ── median ${R.median}%, ${R.beatConfigured} beat the configured rule · median on the unseen 40%: ${R.medianTest}%`);
      for (const t of R.top) console.log(`${String(t.total).padStart(6)}%  test ${String(t.test).padStart(6)}%  ${t.rule}`);
      console.log(`best on the first 60% alone: ${R.bestOnTrain.rule}: ${R.bestOnTrain.train}% then ${R.bestOnTrain.test}% unseen · top-10 ranks on the unseen part: ${R.testRankOfTop10.join(', ')} of ${R.n}`);
      break;
    }
    const r = await runStrategyBacktest(ctx, { start: flag('start', '2025-03-01') });
    const row = (label: string, m: any) => console.log(`${label.padEnd(58)} total ${String(m.totalPct).padStart(7)}%  CAGR ${String(m.cagrPct).padStart(6)}%  maxDD ${String(m.maxDrawdownPct).padStart(5)}%  halves ${m.firstHalfPct}% / ${m.secondHalfPct}%  trades ${String(m.trades).padStart(4)}  win ${m.winRatePct}%  avg ${m.avgTradePct}% over ${m.avgDays}d  invested ${m.exposurePct}%`);
    console.log(`\n${r.start} → ${r.end} · ${r.tradingDays} trading days · ${r.combos} rules tried, ${r.qualifying} made money in both halves with ≥20 trades · ~${r.avgBuyCandidates} buy candidates a day`);
    console.log(`SPY same period: ${r.chosen.spyPct}% (halves ${r.chosen.spyFirstHalfPct}% / ${r.chosen.spySecondHalfPct}%)\n`);
    console.log('── top 15 by total return ──');
    for (const t of r.top) row(`${t.qualifies ? '✓' : ' '} ${t.minScore ? `score≥${t.minScore} · ` : ''}${t.exit}`, t);
    console.log('\n── baselines ──');
    for (const [k, m] of Object.entries(r.baselines)) row(k, m);
    console.log('\n── median total return of all rules sharing a setting ──');
    for (const [k, v] of Object.entries(r.families)) console.log(`${k.padEnd(26)} ${Object.entries(v as Record<string, number>).map(([x, n]) => `${x}: ${n}%`).join('   ')}`);
    const w = r.walkForward; console.log(`\nwalk-forward: best rule on the first half alone = ${w.chosenOnFirstHalf}: ${w.firstHalfPct}% then ${w.secondHalfPct}% in the unseen second half (SPY ${w.spySecondHalfPct}%) · the chosen rule ranks #${w.chosenRuleSecondHalfRank} on the second half`);
    console.log(`\nBEST IN GRID: ${r.bestInGrid.describe}`); row('', r.bestInGrid);
    console.log(`\nCONFIGURED (picks.exit): ${r.chosen.describe}`);
    row('', r.chosen);
    console.log(`exit reasons: ${r.exitReasons.map(([k, n]: [string, number]) => `${k} ${n}`).join(', ')}`);
    break;
  }
  case 'polyus': {
    if (args[0] !== 'balance') throw new Error('Usage: polyus balance');
    const { balances } = await createPolyUs().balances();
    if (!balances?.length) console.log('Polymarket US: keys accepted; no balances on the account yet.');
    for (const b of balances ?? []) console.log(`Polymarket US ${b.currency}: balance ${b.currentBalance} · buying power ${b.buyingPower} · open orders ${b.openOrders ?? 0} · unsettled ${b.unsettledFunds ?? 0}${b.lastUpdated ? ' · as of ' + b.lastUpdated : ''}`);
    break;
  }
  case 'mm': {
    const [sub, slug, minutes] = args;
    if (!slug) throw new Error('Usage: mm quote <market-slug> | mm paper <market-slug> [minutes]');
    if (sub === 'quote') {
      const m = await loadMarket(slug);
      const snap = await snapshot(m, ctx, Number(process.env.MM_INVENTORY ?? 0));
      console.log(JSON.stringify({ market: m.question, outcomes: m.outcomes, tick: m.tick, ...snap }, null, 2));
    } else if (sub === 'paper') await paperLoop(ctx, slug, Number(minutes) || 30);
    else throw new Error(`Unknown mm command "${sub}".`);
    break;
  }
  default:
    console.log(`Usage: npm start | npm run once [-- form4 house senate whales dips] | npm run status | whales refresh|list | military [hours] [--scan] | backfill house 2025 | backtest | npm run serve | npm run mm -- quote <slug>
See README.md.`);
}
if (cmd !== 'run' && cmd !== 'serve' && cmd !== 'dashboard' && !(cmd === 'mm' && args[0] === 'paper')) ctx.db.close();
