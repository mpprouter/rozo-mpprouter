/**
 * RewardsClient against the rewards internal API contract v1.
 * tests/fixtures/router-internal-v1.fixtures.json is a verbatim copy of
 * rozo-agent-checkout docs/rewards/router-internal-v1.fixtures.json at commit
 * 485b2c9 (last fixture change 1229192), sha256
 * c8d12e1b36444bc71ea25133f9722fed3281438849e7a371766a4471c463d6e8. Every fixture case is driven through the real client against
 * tests/helpers/fake-rewards.ts (a stand-in built from the contract text).
 */

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { RewardsClient, signRewardsRequest, rewardsSigningString } from '../src/referral/rewards-client'
import { FakeRewards, FAKE_KEY, FAKE_KID, FAKE_REWARDS_BASE } from './helpers/fake-rewards'
import { subsidyConfig } from './helpers/referral-voucher'

const FX_RAW = readFileSync(new URL('./fixtures/router-internal-v1.fixtures.json', import.meta.url), 'utf8')
const FX = JSON.parse(FX_RAW)

function envFor(over: Record<string, unknown> = {}) {
  return {
    REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig({ rewardsBaseUrl: FAKE_REWARDS_BASE, rewardsHmacKid: FAKE_KID }),
    REFERRAL_REWARDS_HMAC_KEY: FAKE_KEY,
    ...over,
  }
}

const get = (o: any, p: string) => p.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o)

describe('router-internal-v1 fixtures through the client', () => {
  it('fixture is the expected file', () => {
    expect(FX.spec).toBe('docs/rewards/router-internal-v1.md')
    expect(FX.cases).toHaveLength(56)
    // Byte-for-byte copy of rozo-agent-checkout docs/rewards/router-internal-v1.fixtures.json
    // at rewards commit 485b2c9 (last fixture change 1229192). Re-copy and update this
    // value when the source changes; a stale copy fails here.
    expect(createHash('sha256').update(FX_RAW).digest('hex')).toBe('c8d12e1b36444bc71ea25133f9722fed3281438849e7a371766a4471c463d6e8')
  })

  for (const c of FX.cases) {
    it(c.name, async () => {
      const fake = new FakeRewards()
      fake.addOrder('or_fx', 'paymentSession_FX')
      if (c.name.includes('switched off')) fake.issuingOn = false
      const client = new RewardsClient(envFor(), { fetch: fake.fetch as any })
      const vars: Record<string, string> = {
        '{orderId}': 'or_fx', '{billRef}': 'paymentSession_FX', '{intentsOrderId}': 'pl_fx',
        '{funder}': '0x2000000000000000000000000000000000000002', '{now}': new Date().toISOString(),
        '{future}': new Date(Date.now() + 3_600_000).toISOString(), '{past}': new Date(Date.now() - 3_600_000).toISOString(),
      }
      let grantId = '', prevGrant = ''
      const answers: Array<{ status: number; body: any }> = []
      const sub = (v: any): any => {
        if (typeof v === 'string') {
          let s = v
          for (const [k, x] of Object.entries({ ...vars, '{grantId}': grantId, '{previousGrantId}': prevGrant, '{executionId}': `${grantId}:1` })) s = s.split(k).join(x)
          return s.replace(/\{txHash(\d+)\}/g, (_m, n) => '0x' + String(n).padStart(64, 'a'))
        }
        if (Array.isArray(v)) return v.map(sub)
        if (v && typeof v === 'object') {
          // step_fields: a signer response given as { bodyOf } is sent as { body: compact JSON text, sha256 } unless sha256 is given
          if (Object.prototype.hasOwnProperty.call(v, 'bodyOf')) {
            const body = JSON.stringify(sub((v as any).bodyOf))
            return { body, sha256: (v as any).sha256 ?? createHash('sha256').update(body).digest('hex') }
          }
          return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sub(x)]))
        }
        return v
      }
      let n = 0
      for (const st of c.steps) {
        n++
        if (st.newOrderSameBill) {
          // test-plane: a new rewards order quoted on the same bill becomes {orderId}
          fake.addOrder('or_fx2', 'paymentSession_FX')
          vars['{orderId}'] = 'or_fx2'
          answers.push({ status: 200, body: null })
          continue
        }
        if (st.userCancel) {
          // test-plane: the user cancels the order without abandon evidence (mapping stays active)
          fake.orders.get('or_fx')!.status = 'cancelled'
          answers.push({ status: 200, body: null })
          continue
        }
        if (st.arrive) {
          const o = fake.orders.get('or_fx')!
          o.arrivals.add(`arrive-${n}`)
          o.received += BigInt(st.arrive)
          answers.push({ status: 200, body: null })
          continue
        }
        const path = sub(st.request.path).replace('/internal/router/v1', '')
        // Contract section 3 requires 8 to 128 characters; the fixture's "k1" is padded consistently.
        const key = st.key ? `fixture-key-${st.key}` : `fresh-${c.name.replace(/[^A-Za-z0-9]/g, '').slice(0, 40)}-${n}`
        const r = st.request.method === 'GET' ? await client.call('GET', path, undefined) : await client.call('POST', path, sub(st.request.body), key)
        const status = r.status
        const body = r.kind === 'unknown' ? null : r.body
        answers.push({ status, body })
        const e = st.expect
        if (e.status !== undefined) expect(status, `${c.name} step ${n}`).toBe(e.status)
        // A 5xx (e.g. 503 SERVICE_UNAVAILABLE) is not stored and may be retried: the client reports it as unknown.
        if (e.code && status >= 500) expect(r.kind).toBe('unknown')
        else if (e.code) expect(r.kind === 'refused' ? r.code : null).toBe(e.code)
        if (e.reason && status !== 401) expect(r.kind === 'refused' ? r.reason : null, `${c.name} reason`).toBe(e.reason)
        for (const p of e.has ?? []) expect(get(body, p), p).toBeDefined()
        if (e.sameAsStep !== undefined) expect({ status, body }).toEqual(answers[e.sameAsStep])
        if (status === 200 && body?.grantId && body.grantId !== grantId) { prevGrant = grantId; grantId = body.grantId }
        for (const [p, v] of Object.entries(e.equals ?? {})) expect(get(body, p), p).toBe(sub(v))
      }
    })
  }
})

describe('auth cases (contract section 2)', () => {
  const call = async (fake: FakeRewards, headers: Record<string, string>, body = '{"grantId":"gr_x","arrivals":[]}') =>
    fake.fetch(`${FAKE_REWARDS_BASE}/internal/router/v1/settlements/begin`, {
      method: 'POST', headers: { ...headers, 'idempotency-key': 'auth-case-1', 'content-type': 'application/json' }, body: new TextEncoder().encode(body),
    })
  const signed = (over: { kid?: string; key?: string; nowMs?: number; nonce?: string; body?: string } = {}) =>
    signRewardsRequest(over.key ?? FAKE_KEY, over.kid ?? FAKE_KID, 'POST', '/internal/router/v1/settlements/begin',
      new TextEncoder().encode(over.body ?? '{"grantId":"gr_x","arrivals":[]}'), over.nowMs ?? Date.now(), over.nonce)
  const reason = async (r: Response) => (await r.json()).error?.reason

  it.each(FX.auth_cases.map((c: any) => [c.name, c] as const))('%s', async (_n, c: any) => {
    const fake = new FakeRewards()
    let r: Response
    switch (c.auth) {
      case 'none': r = await call(fake, {}); break
      case 'unknown_kid': r = await call(fake, await signed({ kid: 'nope' })); break
      case 'bad_signature': r = await call(fake, { ...(await signed()), 'x-rozo-signature': '0'.repeat(64) }); break
      case 'stale': r = await call(fake, await signed({ nowMs: Date.now() - 301_000 })); break
      case 'replay': { const h = await signed({ nonce: 'fixed-nonce-123456' }); await call(fake, h); r = await call(fake, h); break }
      case 'tampered': r = await call(fake, await signed(), '{"grantId":"gr_y","arrivals":[]}'); break
      case 'no_keys': fake.keys = {}; r = await call(fake, await signed()); break
      case 'flag_off': fake.enabled = false; r = await call(fake, await signed()); break
      default: throw new Error(c.auth)
    }
    expect(r.status).toBe(c.expect.status)
    if (c.expect.reason) expect(await reason(r)).toBe(c.expect.reason)
  })

  it('signing string is exactly the contract layout', async () => {
    const s = await rewardsSigningString('post', '/internal/router/v1/grants/gr_x', '1797379200', 'nonce_1234567890ab', new Uint8Array(0))
    expect(s.split('\n')).toEqual([
      'rozo-rewards-router/v1', 'POST', '/internal/router/v1/grants/gr_x', '1797379200', 'nonce_1234567890ab',
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    ])
  })
})

describe('client failure handling: unknown changes nothing', () => {
  it('not configured / bad key / no secret => unknown, no outbound call', async () => {
    let calls = 0
    const f = (async () => { calls++; return new Response('{}') }) as any
    for (const env of [envFor({ REFERRAL_REWARDS_HMAC_KEY: undefined }), envFor({ REFERRAL_REWARDS_HMAC_KEY: 'short' }), { REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig() }]) {
      expect((await new RewardsClient(env as any, { fetch: f }).getGrant('gr_x')).kind).toBe('unknown')
    }
    expect(calls).toBe(0)
  })
  it.each([
    ['timeout', async () => { throw new DOMException('t', 'TimeoutError') }],
    ['500', async () => new Response('{"ok":false,"error":{"code":"X"}}', { status: 500 })],
    ['non-JSON 200', async () => new Response('<html>', { status: 200 })],
    ['200 without ok:true', async () => new Response('{"grantId":"g"}', { status: 200 })],
    ['409 without error code', async () => new Response('{"ok":false}', { status: 409 })],
  ] as const)('%s => unknown', async (_n, f) => {
    expect((await new RewardsClient(envFor(), { fetch: f as any }).beginSettlement({ grantId: 'g', arrivals: [] }, 'begin:g:1')).kind).toBe('unknown')
  })
  it('every call carries a deadline signal and the secret never appears in headers', async () => {
    let seen: RequestInit | undefined
    const f = (async (_u: any, init: RequestInit) => { seen = init; return new Response('{"ok":true}', { status: 200 }) }) as any
    await new RewardsClient(envFor(), { fetch: f }).issue({ a: 1 }, 'issue:or:1x')
    expect(seen?.signal).toBeInstanceOf(AbortSignal)
    expect(JSON.stringify(seen?.headers)).not.toContain(FAKE_KEY)
  })
})
