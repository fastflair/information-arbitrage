import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { authHeaders, ed25519FromSecret } from '../src/polyus/client.ts';

test('Polymarket US auth: Ed25519 over timestamp+METHOD+path, base64 secret (32 or 64 bytes)', () => {
  const { privateKey } = generateKeyPairSync('ed25519');
  const jwk = privateKey.export({ format: 'jwk' });
  const seed = Buffer.from(jwk.d!, 'base64url'), pub = Buffer.from(jwk.x!, 'base64url');
  for (const secret of [seed.toString('base64'), Buffer.concat([seed, pub]).toString('base64')]) {
    const key = ed25519FromSecret(secret);
    const h = authHeaders('kid', key, 'get', '/v1/account/balances', 1_800_000_000_000);
    assert.equal(h['X-PM-Access-Key'], 'kid');
    assert.equal(h['X-PM-Timestamp'], '1800000000000');
    const ok = verify(null, Buffer.from('1800000000000GET/v1/account/balances'), createPublicKey(key), Buffer.from(h['X-PM-Signature'], 'base64'));
    assert.ok(ok);
  }
  assert.throws(() => ed25519FromSecret('c2hvcnQ='));
});
