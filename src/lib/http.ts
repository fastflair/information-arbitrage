/** fetch with a timeout, retries on 429/5xx, and a per-host minimum gap (SEC allows 10 req/s; we stay well under). */

const GAP_MS: Record<string, number> = { 'data.alpaca.markets': 310, 'www.sec.gov': 150, 'data.sec.gov': 150, 'efdsearch.senate.gov': 500, 'disclosures-clerk.house.gov': 250 };
const lastHit = new Map<string, number>();
const DEFAULT_UA = 'information-arbitrage/0.1';

async function pace(host: string): Promise<void> {
  const gap = GAP_MS[host] ?? 50;
  const wait = (lastHit.get(host) ?? 0) + gap - Date.now();
  lastHit.set(host, Math.max(Date.now(), (lastHit.get(host) ?? 0) + gap));
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

/**
 * Reject after `ms` even if the promise never settles. AbortSignal.timeout normally ends a stalled request, but on
 * Dec 24 2026 an EDGAR feed request never settled and stopped Form 4 for two days, so the wait has its own limit too.
 */
export function deadline<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`${what}: no answer after ${Math.round(ms / 1000)}s`)), ms); })])
    .finally(() => clearTimeout(timer));
}
const GRACE_MS = 5_000; // let the abort signal end the request first; the deadline is the backstop

/** Put the deadline on reading the body as well, for every caller. */
function guardBody(res: Response, ms: number, what: string): Response {
  for (const m of ['text', 'json', 'arrayBuffer'] as const) {
    const read = res[m].bind(res) as () => Promise<any>;
    Object.defineProperty(res, m, { value: () => deadline(read(), ms, `${what} (reading the body)`) });
  }
  return res;
}

export interface GetOptions extends RequestInit { timeoutMs?: number; retries?: number; userAgent?: string }

export async function httpFetch(url: string, opts: GetOptions = {}): Promise<Response> {
  const { timeoutMs = 20_000, retries = 2, userAgent, ...init } = opts;
  const host = new URL(url).host;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    await pace(host);
    try {
      const headers = new Headers(init.headers);
      if (!headers.has('user-agent')) headers.set('user-agent', userAgent || DEFAULT_UA);
      const res = guardBody(await deadline(fetch(url, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) }), timeoutMs + GRACE_MS, host), timeoutMs + GRACE_MS, host);
      if ((res.status === 429 || res.status >= 500) && attempt < retries) { await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt)); continue; }
      return res;
    } catch (e) {
      lastErr = e;
      if (attempt < retries) await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`fetch failed: ${url}`);
}

async function ok(res: Response, url: string): Promise<Response> {
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}: ${(await res.text()).slice(0, 200)}`);
  return res;
}

export const getText = async (url: string, opts?: GetOptions) => (await ok(await httpFetch(url, opts), url)).text();
export const getJson = async <T = any>(url: string, opts?: GetOptions): Promise<T> => (await ok(await httpFetch(url, opts), url)).json() as Promise<T>;
export const getBytes = async (url: string, opts?: GetOptions) => new Uint8Array(await (await ok(await httpFetch(url, opts), url)).arrayBuffer());
