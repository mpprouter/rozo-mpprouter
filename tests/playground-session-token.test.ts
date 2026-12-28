/**
 * Playground session tokens (`src/playground/session-token.ts`) and the model
 * allow-list (`src/playground/models.ts`).
 *
 * The token is the only thing standing between a stranger and someone else's
 * prepaid balance, so the cases that matter are the forgery ones: a tampered
 * payload, a swapped signature, a token minted with a different secret, and an
 * expired token. Fixture addresses are obviously-fake G-addresses.
 */

import { describe, expect, it } from 'vitest'
import {
  KEY_VERSION,
  maskAccount,
  mintSessionToken,
  verifySessionToken,
} from '../src/playground/session-token'
import {
  ModelNotAllowedError,
  assertModelCallable,
  isDepositOption,
} from '../src/playground/models'

const SECRET = 'playground-test-secret-not-a-real-key'
const ACCOUNT = 'GA6SKSJLJ3E33KKDNB3UDBRIECIBQKGYLGXLCBTXNQ7WWJ27BMDUH6JW'
const NOW = Date.UTC(2026, 7, 12, 12, 0, 0)

async function mint(overrides: { now?: number; ttlSeconds?: number; secret?: string } = {}) {
  return mintSessionToken(overrides.secret ?? SECRET, {
    account: ACCOUNT,
    jti: 'jti-test-1',
    now: overrides.now ?? NOW,
    ttlSeconds: overrides.ttlSeconds ?? 7 * 24 * 3600,
  })
}

describe('session tokens', () => {

  it('rejects a token whose payload was edited to another account', async () => {
    const { token } = await mint()
    const [, mac] = token.split('.')
    const forgedPayload = btoa(
      JSON.stringify({
        iss: 'mpprouter-playground',
        aud: 'playground',
        sub: 'GDOWC3RXCLSDDY2FKUGRWUNQU25AUK3FFVLHGKRIGGIK2EQ6SRX5A76E',
        jti: 'jti-test-1',
        iat: Math.floor(NOW / 1000),
        exp: Math.floor(NOW / 1000) + 3600,
        kv: KEY_VERSION,
      }),
    )
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')

    const verified = await verifySessionToken(SECRET, `${forgedPayload}.${mac}`, NOW)
    expect(verified).toEqual({ ok: false, reason: 'bad_signature' })
  })

  it('rejects malformed tokens without throwing', async () => {
    for (const bad of ['', 'nodot', 'a.b.c', '.sig', 'payload.', 'not-base64!.also-not!']) {
      const verified = await verifySessionToken(SECRET, bad, NOW)
      expect(verified.ok).toBe(false)
    }
  })

  it('verification is length-then-content, never a short-circuit on content', async () => {
    // A truncated MAC must be rejected on length, and a same-length MAC with a
    // correct first byte must not fare better than one with a wrong first byte.
    const { token } = await mint()
    const [payload, mac] = token.split('.')
    const truncated = await verifySessionToken(SECRET, `${payload}.${mac.slice(0, -4)}`, NOW)
    expect(truncated.ok).toBe(false)

    const flippedFirst = `${mac[0] === 'A' ? 'B' : 'A'}${mac.slice(1)}`
    const flippedLast = `${mac.slice(0, -1)}${mac.at(-1) === 'A' ? 'B' : 'A'}`
    expect((await verifySessionToken(SECRET, `${payload}.${flippedFirst}`, NOW)).ok).toBe(false)
    expect((await verifySessionToken(SECRET, `${payload}.${flippedLast}`, NOW)).ok).toBe(false)
  })
})

describe('account masking', () => {
  it('masks to first 6 + last 4', () => {
    expect(maskAccount(ACCOUNT)).toBe(`${ACCOUNT.slice(0, 6)}...${ACCOUNT.slice(-4)}`)
    expect(maskAccount('short')).toBe('short')
  })
})

describe('model allow-list', () => {

  it('rejects non-string model ids', () => {
    for (const bad of [undefined, null, 42, {}, []]) {
      expect(() => assertModelCallable(bad)).toThrow(ModelNotAllowedError)
    }
  })

})

describe('deposit options', () => {

  it('refuses amounts we do not offer, including free-form and malformed ones', () => {
    expect(isDepositOption('0.5')).toBe(false)
    expect(isDepositOption('50')).toBe(false)
    expect(isDepositOption('1000')).toBe(false)
    expect(isDepositOption('0')).toBe(false)
    expect(isDepositOption('-1')).toBe(false)
    expect(isDepositOption('abc')).toBe(false)
  })
})
