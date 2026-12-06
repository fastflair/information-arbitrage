/**
 * Polymarket US (CFTC-regulated, api.polymarket.us) authenticated REST client: READ-ONLY for now.
 * Auth per docs.polymarket.us/api-reference/authentication: headers X-PM-Access-Key (Key ID), X-PM-Timestamp (ms),
 * X-PM-Signature = base64(Ed25519(secret, `${timestamp}${METHOD}${path}`)). Timestamp must be within 30 s of server time.
 * The Secret Key is base64; its first 32 bytes are the Ed25519 seed (the docs' example slices [:32]).
 * Credentials come only from the environment (POLYMARKET_KEY_ID / POLYMARKET_SECRET_KEY in .env) and are never logged.
 */
import { createPrivateKey, sign, type KeyObject } from 'node:crypto';

export const POLY_US_API = 'https://api.polymarket.us';
// PKCS#8 DER prefix for a raw 32-byte Ed25519 seed (RFC 8410).
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export function ed25519FromSecret(secretB64: string): KeyObject {
  const raw = Buffer.from(secretB64.trim(), 'base64');
  if (raw.length < 32) throw new Error(`POLYMARKET_SECRET_KEY decodes to ${raw.length} bytes; expected 32 or 64 (base64 Ed25519 key)`);
  return createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, raw.subarray(0, 32)]), format: 'der', type: 'pkcs8' });
}

/** Pure: the three auth headers for one request. `path` excludes the host (e.g. /v1/account/balances). */
export function authHeaders(keyId: string, key: KeyObject, method: string, path: string, nowMs = Date.now()): Record<string, string> {
  const timestamp = String(nowMs);
  const signature = sign(null, Buffer.from(`${timestamp}${method.toUpperCase()}${path}`), key).toString('base64');
  return { 'X-PM-Access-Key': keyId, 'X-PM-Timestamp': timestamp, 'X-PM-Signature': signature, 'Content-Type': 'application/json' };
}

export interface UserBalance {
  currentBalance: number; currency: string; lastUpdated?: string; buyingPower: number;
  assetNotional?: number; assetAvailable?: number; pendingCredit?: number; openOrders?: number; unsettledFunds?: number;
  marginRequirement?: number; balanceReservation?: number | null;
}

export function createPolyUs(keyId = process.env.POLYMARKET_KEY_ID ?? '', secret = process.env.POLYMARKET_SECRET_KEY ?? '') {
  if (!keyId || !secret) throw new Error('Set POLYMARKET_KEY_ID and POLYMARKET_SECRET_KEY in .env (from polymarket.us/developer).');
  const key = ed25519FromSecret(secret);
  async function get<T>(path: string): Promise<T> {
    const res = await fetch(POLY_US_API + path, { headers: authHeaders(keyId, key, 'GET', path) });
    const text = await res.text();
    if (!res.ok) throw new Error(`Polymarket US ${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
    return JSON.parse(text) as T;
  }
  return {
    balances: () => get<{ balances: UserBalance[] }>('/v1/account/balances'),
    positions: () => get<Record<string, unknown>>('/v1/portfolio/positions'),
  };
}
