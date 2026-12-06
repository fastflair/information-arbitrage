/**
 * CAPPZ paid agent: buyers open a job, pay on the XRP Ledger (checked on the validated ledger by the CAPPZ kit),
 * and collect the scored brief. Same HTTP contract as the CAPPZ "earn with your agent" kit, so
 * `cappz-market hire <url>` and marketplace listings with `--endpoint` work unchanged.
 * Only a PUBLIC payTo address is configured here; no seed ever touches this machine.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createPaidAgent, offerProblems, type AgentOffer, type JobEvent, type JobStore } from '../../vendor/cappz/lib/agentKit/paidAgent.ts';
import type { Ctx } from '../context.ts';
import { buildDigest } from '../digest.ts';

async function fileStore(dir: string): Promise<JobStore> {
  await mkdir(join(dir, 'results'), { recursive: true });
  const LOG = join(dir, 'jobs.jsonl');
  const log: JobEvent[] = await readFile(LOG, 'utf8').then((t) => t.split('\n').filter(Boolean).map((l) => JSON.parse(l)), () => []);
  return {
    async append(e) { await appendFile(LOG, JSON.stringify(e) + '\n'); log.push(e); },
    async events() { return [...log]; },
    async putResult(j, s, b) { await writeFile(join(dir, 'results', `${j}-${s}`), b); },
    async getResult(j, s) { return readFile(join(dir, 'results', `${j}-${s}`)).then((b) => new Uint8Array(b), () => null); },
  };
}

export async function serveCappz(ctx: Ctx): Promise<void> {
  const { cfg, log } = ctx;
  const offer = cfg.cappz.offer as unknown as AgentOffer;
  const problems = offerProblems(offer);
  if (problems.length) throw new Error(`cappz.offer in config/app.json is not ready: ${problems.join(' ')} (set "payTo" to your PUBLIC r… address; testnet: \`npx @cappz/market wallet --new\`).`);
  if (cfg.cappz.includeCongress) log('cappz: WARNING includeCongress=true — commercial use of congressional disclosures is restricted by 5 U.S.C. § 13107. Get legal advice.');

  const agent = createPaidAgent({
    offer,
    store: await fileStore(join(cfg.dataDir, 'cappz')),
    work: async ({ input }) => buildDigest(ctx, input, { includeCongress: cfg.cappz.includeCongress, summarize: true }),
  });

  const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
  const send = (res: ServerResponse, code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', ...CORS }); res.end(JSON.stringify(body, null, 2)); };
  async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 100_000) throw new Error('Request too large (100 KB max).'); chunks.push(c); }
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  }
  const JOB = /^\/jobs\/(job-[0-9a-f]{16})(\/payments|\/retry|\/stages\/(\d+)\/result)?$/;

  createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/agent')) {
        return send(res, 200, { ...agent.card(), input: { digest: { kind: 'digest', hours: 24, minScore: 80 }, ticker: { kind: 'ticker', ticker: 'NVDA', days: 90 } }, howToUse: 'POST /jobs {"input": …} → pay the stage shown → GET /jobs/<id>/stages/<n>/result' });
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        const last = ctx.db.raw.prepare('SELECT MAX(detected_at) t FROM signals').get() as { t: string | null };
        return send(res, 200, { ok: true, name: offer.name, network: offer.network, payTo: offer.payTo, currency: offer.currency, jobs: (await agent.jobs()).length, lastSignalAt: last.t });
      }
      if (req.method === 'POST' && url.pathname === '/jobs') {
        const b = await readJson(req);
        if (b.input === undefined) return send(res, 400, { error: 'Send {"input": {"kind":"digest","hours":24}} or {"input": {"kind":"ticker","ticker":"NVDA"}}.' });
        return send(res, 201, await agent.openJob(b.input));
      }
      const m = JOB.exec(url.pathname);
      if (!m) return send(res, 404, { error: 'Not found.' });
      const [, id, sub, stage] = m;
      if (req.method === 'GET' && !sub) { const j = await agent.job(id); return j ? send(res, 200, j) : send(res, 404, { error: 'Unknown job.' }); }
      if (req.method === 'POST' && sub === '/payments') { const b = await readJson(req); return send(res, 200, await agent.claimPayment(id, String(b.txHash ?? ''))); }
      if (req.method === 'POST' && sub === '/retry') return send(res, 200, await agent.retry(id));
      if (req.method === 'GET' && stage !== undefined) {
        const r = await agent.result(id, Number(stage));
        if (r.state === 'released') { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'x-result-sha256': r.hash, ...CORS }); return res.end(r.bytes); }
        if (r.state === 'payment-required') return send(res, 402, { message: 'Ready — pay this stage to receive it.', resultSha256: r.hash, pay: r.pay });
        return send(res, 409, { message: 'Not ready yet.', job: r.job });
      }
      return send(res, 405, { error: 'Method not allowed.' });
    } catch (e) { return send(res, 400, { error: (e as Error).message }); }
  }).listen(cfg.cappz.port, cfg.cappz.host, () => {
    log(`cappz: "${offer.name}" at http://${cfg.cappz.host}:${cfg.cappz.port} · ${offer.price} ${offer.currency} per job → ${offer.payTo} (XRPL ${offer.network})`);
  });

  let lastError = '';
  setInterval(() => agent.tick().then(
    (r) => { lastError = ''; if (r.paid || r.worked) log(`cappz: payments recorded ${r.paid}, stages worked ${r.worked}`); },
    (e) => { if (e.message !== lastError) log(`cappz: XRP Ledger unreachable: ${(lastError = e.message)}`); }), 15_000);
}
