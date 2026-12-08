#!/usr/bin/env node
/**
 * information-arbitrage CLI
 *   run                     monitor 24/7 (all enabled bots on their intervals)
 *   once [bot ...]          one pass then exit (for cron); bots: form4 house senate whales
 *   status                  last-24h counts, LLM tokens, what's configured
 *   digest [hours]          print the CAPPZ product JSON locally (no payment)
 *   serve                   CAPPZ paid agent (HTTP) + the monitor in the same process
 *   dashboard [--port N]    live desk dashboard only (http://127.0.0.1:8788); `run` and `serve` start it too
 *   whales refresh | list   rebuild the whale watchlist now / show it (it also refreshes every watchlistRefreshHours)
 *   backfill house <year…> [--limit N] [--concurrency N] [--budget TOKENS]   load historical House PTRs
 *   backtest [--sources house,senate,form4] [--min-score N]   copy-on-disclosure vs dip-and-turn returns
 *   picks                   the paper portfolio of recommended buys (open and closed)
 *   brief                   preview the morning Telegram brief (prints; sends nothing)
 *   strategy [--start YYYY-MM-DD]   backtest the picks portfolio: replay rankings day by day, grid-search the sell rule
 *   mm quote <slug>         one Avellaneda–Stoikov quote on a live Polymarket market
 *   mm paper <slug> [min]   paper-trade the quoter on live books (default 30 min)
 *   fda check <K-number>    analyse one clearance from FDA's current file now (no storing, no alert)
 *   polyus balance          read-only check of your Polymarket US API keys (account balances)
 */
import { BOTS, botEnabled, buildCtx, runBot, runForever, type BotName } from './pipeline.ts';
import { isoDaysAgo } from './context.ts';
import { buildDigest } from './digest.ts';
import { serveCappz } from './cappz/server.ts';
import { loadMarket, paperLoop, snapshot } from './mm/paper.ts';
import { loadWatchlist, refreshWatchlist } from './bots/whales.ts';
import { backfillForm4, backfillHouse } from './backfill.ts';
import { runBacktest } from './backtest.ts';
import { runStrategyBacktest } from './strategy.ts';
import { picksView } from './bots/picks.ts';
import { buildMorningBrief } from './bots/daily.ts';
import { startDashboard } from './dashboard/server.ts';
import { createPolyUs } from './polyus/client.ts';
import { analyzeRecord, listedCompanies, loadFdaFile } from './bots/fda.ts';
import { scoreSignal } from './bots/convergence.ts';
import { formatBrief } from './bots/brief.ts';
import { refreshHighlights } from './bots/highlights.ts';



const [cmd = 'help', ...args] = process.argv.slice(2);
const flag = (name: string, def: string) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const ctx = buildCtx();

switch (cmd) {
  case 'run':
    if (ctx.cfg.dashboard.enabled) startDashboard(ctx);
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
        openai: s.openaiKey ? `set (${s.openaiModel})` : 'MISSING (house PDFs + summaries off)',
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
    startDashboard(ctx, Number(flag('port', String(ctx.cfg.dashboard.port))), ctx.cfg.dashboard.host ?? '127.0.0.1', args.includes('--public'));
    break;
  case 'serve':
    await serveCappz(ctx);
    if (ctx.cfg.dashboard.enabled) startDashboard(ctx);
    if (!args.includes('--no-monitor')) await runForever(ctx);
    break;
  case 'whales': {
    if (args[0] === 'refresh') await refreshWatchlist(ctx, true);
    const list = loadWatchlist(ctx.db);
    if (args[0] === 'list' || args[0] === 'refresh') for (const w of list) console.log(`${String(w.rank).padStart(3)}  ${w.wallet}  ${(w.name ?? '').slice(0, 24).padEnd(24)}  ${w.tags.join(',').padEnd(18)}  pnl $${Math.round(w.pnl).toLocaleString()}${w.stats ? `  win ${Math.round(w.stats.winRate * 100)}% (exp ${Math.round((w.stats.expectedWinRate ?? w.stats.avgEntry) * 100)}%) z ${w.stats.z ?? '?'} edge ${w.stats.edge >= 0 ? '+' : ''}${Math.round(w.stats.edge * 100)}pts avg entry ${w.stats.avgEntry.toFixed(2)} (${w.stats.closed} resolved)` : ''}`);
    else console.log('Usage: whales refresh | whales list');
    break;
  }
  case 'backfill': {
    if (args[0] === 'form4') { await backfillForm4(ctx, Number(args[1] ?? flag('days', '90')) || 90); break; }
    if (args[0] !== 'house') throw new Error('Usage: backfill house <year…> [--limit N] [--concurrency N] [--budget TOKENS] | backfill form4 [days]');
    const years = args.slice(1).filter((a) => /^\d{4}$/.test(a)).map(Number);
    await backfillHouse(ctx, years.length ? years : [new Date().getUTCFullYear()], { limit: Number(flag('limit', '100000')), concurrency: Number(flag('concurrency', '4')), budget: Number(flag('budget', '0')) || undefined });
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
  case 'brief':
    console.log(await buildMorningBrief(ctx, false)); // preview only: nothing is sent
    break;
  case 'strategy': {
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
    console.log(`\nCHOSEN: ${r.chosen.rules.entry.minScore ? `score≥${r.chosen.rules.entry.minScore} · ` : ''}${r.chosen.describe}`);
    row('', r.chosen);
    console.log(`exit reasons: ${r.exitReasons.map(([k, n]: [string, number]) => `${k} ${n}`).join(', ')}`);
    break;
  }
  case 'fda': {
    const k = (args[1] ?? '').toUpperCase();
    if (args[0] !== 'check' || !k) throw new Error('Usage: fda check <K-number or DEN-number>');
    const rec = (await loadFdaFile()).find((r) => r.k === k);
    if (!rec) throw new Error(`${k} is not in FDA's current monthly file (it covers about the last two months)`);
    const sig = await analyzeRecord(ctx, rec, await listedCompanies(ctx));
    if (!sig) { console.log(`${k}: applicant "${rec.applicant}" is not matched to a listed company (add it to fda.applicantMap if it is a subsidiary)`); break; }
    const scored = { ...sig, ...scoreSignal(sig, { related: [], prioritySectors: ctx.cfg.prioritySectors, clusterDays: ctx.cfg.form4.clusterDays }) };
    console.log(await formatBrief(scored));
    console.log('\nScore parts:\n  ' + scored.reasons.join('\n  '));
    const d = sig.data as Record<string, any>;
    console.log(`\nCategory ${d.category} · significance: ${d.significanceReason}\nEDGAR: ${d.edgar.map((e: any) => `${e.form} ${e.date}`).join(', ') || 'none'} · news: ${d.news.map((n: any) => `${n.date} ${n.title}`).join(' | ') || 'none'}`);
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
    console.log(`Usage: npm start | npm run once [-- form4 house senate whales dips] | npm run status | whales refresh|list | backfill house 2025 | backtest | npm run serve | npm run mm -- quote <slug>
See README.md.`);
}
if (cmd !== 'run' && cmd !== 'serve' && cmd !== 'dashboard' && !(cmd === 'mm' && args[0] === 'paper')) ctx.db.close();
