/**
 * ROZO Referral B3 W4c: create-invoice with a rewards order (decision 3).
 * Harness follows tests/create-invoice-email.test.ts (fetch spy on intents).
 * Rewards service: tests/helpers/fake-rewards.ts (contract 79b1372 issue).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleCreateInvoice } from '../src/routes/create-invoice'
import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import { FakeRewards, FAKE_KEY, FAKE_KID, FAKE_REWARDS_BASE } from './helpers/fake-rewards'
import { subsidyConfig, TEST_ADMIN_SECRET } from './helpers/referral-voucher'
import { referralSubsidyDecision } from '../src/referral/subsidy-gate'
import { BASE_FUNDER_ADDRESS } from '../src/funder-address'

const PAYMENT_ID = 'paymentSession_intent_test'
const BASE_USDC_SOURCE = { chainId: '8453', tokenSymbol: 'USDC' }

let creates: any[] = []
let priorRow: any = null
let fake: FakeRewards | null = null
/** Signer cancel-or-read stub: 'fenced' answers, or 'down' (transport error). */
let signer: { mode: 'fenced' | 'down'; calls: string[] } = { mode: 'fenced', calls: [] }
/** Intents create answer override (e.g. 422 refusal). */
let createStatus = 200

function makeEnv(over: Record<string, unknown> = {}): Env {
  const store = new Map<string, string>()
  return {
    PAYINVOICE_ADMIN_SECRET: TEST_ADMIN_SECRET,
    ROZO_INTENTS_API_KEY: 'test-key',
    ATOMIC_STORE: makeAtomicStoreMock(),
    MPP_STORE: { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => void store.set(k, v) },
    ...over,
  } as unknown as Env
}

const refEnv = (over: Record<string, unknown> = {}) => makeEnv({
  REFERRAL_SUBSIDY_PAY_ENABLED: 'true',
  REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig({ rewardsBaseUrl: FAKE_REWARDS_BASE, rewardsHmacKid: FAKE_KID }),
  REFERRAL_REWARDS_HMAC_KEY: FAKE_KEY,
  ...over,
})

beforeEach(() => {
  creates = []
  priorRow = null
  fake = null
  signer = { mode: 'fenced', calls: [] }
  createStatus = 200
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (fake && u.startsWith(FAKE_REWARDS_BASE)) return fake.fetch(input, init)
    if (u.includes('agentapi.rozo.ai/pay-invoice') && String(init?.body ?? '').includes('subsidy_cancel_or_read')) {
      const id = JSON.parse(String(init.body)).subsidy_cancel_or_read
      signer.calls.push(id)
      if (signer.mode === 'down') throw new TypeError('fetch failed')
      return new Response(JSON.stringify({ executionId: id, state: 'fenced', fencedNow: true, signed: false, fencedAt: new Date().toISOString() }), { status: 200 })
    }
    if (u.includes('/quote-invoice')) {
      return new Response(JSON.stringify({ invoice: { amount: '10.5' }, merchant: 'OpenRouter, Inc', linkId: PAYMENT_ID }), { status: 200 })
    }
    if (priorRow && u.includes('/payments/order/') && u.endsWith(PAYMENT_ID)) return Response.json(priorRow)
    if (u.includes('/payments/order/')) return new Response('{"error":{"code":"paymentNotFound"}}', { status: 404 })
    if (u.includes('/payment-api') && init?.method === 'POST') {
      creates.push(JSON.parse(String(init?.body ?? '{}')))
      if (createStatus !== 200) return new Response(JSON.stringify({ error: { code: 'invalidRequest', message: 'refused' } }), { status: createStatus })
      return new Response(JSON.stringify({ id: 'rozo-pay-1', paymentLink: 'https://pay.rozo.ai/x', expiresAt: '2999-01-01T00:00:00.000Z' }), { status: 200 })
    }
    if (u.includes('/payment-api')) return new Response(JSON.stringify({ status: 'payment_unpaid' }), { status: 200 })
    return new Response('{}', { status: 200 })
  }) as typeof fetch)
})
afterEach(() => vi.restoreAllMocks())

async function create(env: Env, body: Record<string, unknown>) {
  const res = await handleCreateInvoice(
    new Request('https://mpp.test/create-invoice', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    env,
  )
  return { status: res.status, json: (await res.json()) as any }
}

describe('create-invoice without a rewards order: unchanged', () => {
  it('the intents create body is byte-for-byte identical with the flag absent, "false" and "true"', async () => {
    const bodies: string[] = []
    for (const flag of [undefined, 'false', 'true']) {
      creates = []
      const env = makeEnv(flag === undefined ? {} : { REFERRAL_SUBSIDY_PAY_ENABLED: flag, REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig() })
      const r = await create(env, { payment_id: PAYMENT_ID, source: BASE_USDC_SOURCE })
      expect(r.status).toBe(200)
      expect(creates).toHaveLength(1)
      bodies.push(JSON.stringify(creates[0]))
    }
    expect(bodies[1]).toBe(bodies[0])
    expect(bodies[2]).toBe(bodies[0])
    expect(bodies[0]).not.toMatch(/referral/)
  })
})

describe('create-invoice with a rewards order', () => {
  it('flag off: refused before anything, no intents create', async () => {
    const r = await create(makeEnv(), { payment_id: PAYMENT_ID, source: BASE_USDC_SOURCE, rewardsOrderId: 'or_c1' })
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('REFERRAL_DISABLED')
    expect(creates).toHaveLength(0)
  })

  it('happy path: issue, then ONE create carrying the voucher, both markers and a valid binding at the payable', async () => {
    fake = new FakeRewards()
    // fee 0 bps here (no quote receipt in this harness): $10.50 bill, $2.00 credit, pays $8.50
    fake.addOrder('or_c1', PAYMENT_ID, 10_500_000n, 0n, 2_000_000n)
    const env = refEnv()
    const r = await create(env, { payment_id: PAYMENT_ID, source: BASE_USDC_SOURCE, rewardsOrderId: 'or_c1' })
    expect(r.status).toBe(200)
    expect(r.json.callerPays).toBe('8.5')
    expect(creates).toHaveLength(1)
    const b = creates[0]
    expect(b.source.amount).toBe('8.5')
    expect(b.metadata.callerPays).toBe('8.5')
    expect(b.metadata.referralSubsidy).toMatchObject({ v: '1' })
    expect(b.metadata.referralGiftCreditAtomic).toBe('2000000')
    expect(b.metadata.referralVoucher.payload.intentsOrderId).toBe(b.orderId)
    expect(b.metadata.referralVoucher.payload.funder).toBe(BASE_FUNDER_ADDRESS.toLowerCase())
    expect(fake.calls.filter((c) => c.path.endsWith('/vouchers/issue'))).toHaveLength(1)
    // The settle gate accepts the members it wrote (binding, marker, voucher) up to the amount checks.
    const d = await referralSubsidyDecision(
      env as any,
      {
        plId: PAYMENT_ID,
        order: {
          id: 'rozo-pay-1', appId: 'merchant_openrouter', orderId: b.orderId,
          source: { chainId: '8453', tokenAddress: b.source.tokenAddress },
          destination: { amount: '8.5', chainId: '8453', tokenSymbol: 'USDC', receiverAddress: BASE_FUNDER_ADDRESS },
          payout: { actualAmount: '8.5' }, metadata: b.metadata,
        },
        invoiceAtomic: 10_500_000n, orderDestinationAtomic: 8_500_000n, allowSubsidy: true,
      },
      { xmrOrigin: async () => 'not_xmr' },
    )
    expect(d.kind).toBe('ok')
  })

  it('rewards service unreachable: 503, nothing created', async () => {
    fake = new FakeRewards()
    fake.addOrder('or_c1', PAYMENT_ID, 10_500_000n, 0n, 2_000_000n)
    fake.down.push({ match: '/vouchers/issue', times: 5 })
    const r = await create(refEnv(), { payment_id: PAYMENT_ID, source: BASE_USDC_SOURCE, rewardsOrderId: 'or_c1' })
    expect(r.status).toBe(503)
    expect(creates).toHaveLength(0)
  })

  it('rewards refuses (unknown order / bill differs): nothing created', async () => {
    fake = new FakeRewards()
    fake.addOrder('or_c1', 'paymentSession_other', 10_500_000n, 0n, 2_000_000n)
    const r1 = await create(refEnv(), { payment_id: PAYMENT_ID, source: BASE_USDC_SOURCE, rewardsOrderId: 'or_c1' })
    expect(r1.status).toBe(409)
    expect(r1.json.code).toBe('REFERRAL_INVALID_STATE')
    const r2 = await create(refEnv(), { payment_id: PAYMENT_ID, source: BASE_USDC_SOURCE, rewardsOrderId: 'or_missing' })
    expect(r2.status).toBe(404)
    expect(creates).toHaveLength(0)
  })

  it('voucher priced differently from the Router (fee mismatch): 502, nothing created', async () => {
    fake = new FakeRewards()
    fake.addOrder('or_c1', PAYMENT_ID, 10_500_000n, 300_000n, 2_000_000n)
    const r = await create(refEnv(), { payment_id: PAYMENT_ID, source: BASE_USDC_SOURCE, rewardsOrderId: 'or_c1' })
    expect(r.status).toBe(502)
    expect(r.json.code).toBe('REFERRAL_VOUCHER_INVALID')
    expect(creates).toHaveLength(0)
  })

  it('a non-stablecoin source is refused before any rewards call', async () => {
    fake = new FakeRewards()
    fake.addOrder('or_c1', PAYMENT_ID, 10_500_000n, 0n, 2_000_000n)
    const r = await create(refEnv(), { payment_id: PAYMENT_ID, source: { chainId: 'lightning', tokenSymbol: 'BTC' }, rewardsOrderId: 'or_c1' })
    expect([400, 409]).toContain(r.status)
    expect(fake.calls).toHaveLength(0)
    expect(creates).toHaveLength(0)
  })

  it('a malformed rewardsOrderId is refused (400) before anything', async () => {
    const r = await create(refEnv(), { payment_id: PAYMENT_ID, source: BASE_USDC_SOURCE, rewardsOrderId: 'bad id with spaces' })
    expect(r.status).toBe(400)
    expect(creates).toHaveLength(0)
  })
})

import { abandonReferralGrant } from '../src/referral/create-hook'
import { sweepHeldSubsidyReservations } from '../src/routes/webhook'
import { readListed } from '../src/referral/subsidy-reservation'

describe('vouchers/abandon when the create does not happen (round 11)', () => {
  const issueOnly = () => {
    fake = new FakeRewards()
    fake.addOrder('or_c1', PAYMENT_ID, 10_500_000n, 0n, 2_000_000n)
  }

  it('intents create refused (4xx) after issue: signer fenced :1, abandon completes; caller answer unchanged', async () => {
    issueOnly()
    createStatus = 422
    const env = refEnv()
    const r = await create(env, { payment_id: PAYMENT_ID, source: BASE_USDC_SOURCE, rewardsOrderId: 'or_c1' })
    expect(r.status).not.toBe(200)
    const g = [...fake!.grants.values()][0]
    expect(signer.calls).toEqual([`${g.grantId}:1`])
    const ab = fake!.calls.filter((c) => c.path.endsWith('/vouchers/abandon'))
    expect(ab).toHaveLength(1)
    expect(JSON.parse(ab[0].body.signerResponse.body)).toMatchObject({ executionId: `${g.grantId}:1`, state: 'fenced', signed: false })
    expect(g.state).toBe('revoked')
    expect(fake!.orders.get('or_c1')!.status).toBe('cancelled')
  })

  it('Router refuses the issued voucher (fee mismatch): abandoned too', async () => {
    fake = new FakeRewards()
    fake.addOrder('or_c1', PAYMENT_ID, 10_500_000n, 300_000n, 2_000_000n)
    const r = await create(refEnv(), { payment_id: PAYMENT_ID, source: BASE_USDC_SOURCE, rewardsOrderId: 'or_c1' })
    expect(r.status).toBe(502)
    expect([...fake.grants.values()][0].state).toBe('revoked')
  })

  it('signer unreachable: abandon pending; the sweep completes it later', async () => {
    issueOnly()
    createStatus = 422
    signer.mode = 'down'
    const env = refEnv()
    await create(env, { payment_id: PAYMENT_ID, source: BASE_USDC_SOURCE, rewardsOrderId: 'or_c1' })
    const g = [...fake!.grants.values()][0]
    expect(g.state).toBe('issued')
    expect(fake!.calls.filter((c) => c.path.endsWith('/vouchers/abandon'))).toHaveLength(0)
    signer.mode = 'fenced'
    await sweepHeldSubsidyReservations(env, { olderThanMs: 0, limit: 10 })
    expect(g.state).toBe('revoked')
    // done: a second sweep does nothing more
    await sweepHeldSubsidyReservations(env, { olderThanMs: 0, limit: 10 })
    expect(fake!.calls.filter((c) => c.path.endsWith('/vouchers/abandon'))).toHaveLength(1)
  })

  it('abandon refused because cash arrived: listed for a human with the reason', async () => {
    issueOnly()
    const env = refEnv()
    const client = new (await import('../src/referral/rewards-client')).RewardsClient(env as any, { fetch: fake!.fetch as any })
    const iss: any = await client.issue({
      rewardsOrderId: 'or_c1', upstreamKind: 'coinbase_session', upstreamRef: PAYMENT_ID, intentsOrderId: PAYMENT_ID,
      funder: BASE_FUNDER_ADDRESS.toLowerCase(), merchant: 'merchant_openrouter', payChainId: '8453', payToken: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    }, 'issue:or_c1:x')
    fake!.orders.get('or_c1')!.arrivals.add('cash')
    fake!.orders.get('or_c1')!.received = 4_000_000n
    expect(await abandonReferralGrant(env as any, iss.body.grantId, PAYMENT_ID)).toBe('listed')
    const l = await readListed(env as any)
    expect(l.count).toBe(1)
    expect(l.orders[0].reason).toBe('ABANDON_REFUSED:CASH_ARRIVED_USE_REPLACE')
  })
})

describe('guest checkout binding', () => {
  const request = { payment_id: PAYMENT_ID, source: BASE_USDC_SOURCE, rewardsGuestHash: 'a'.repeat(64) }
  it('requires durable ownership before returning instructions and permits only matching retries', async () => {
    const env = refEnv()
    const result = await create(env, request)
    expect(result.status).toBe(200)
    expect(JSON.stringify(creates[0])).not.toContain(request.rewardsGuestHash)
    expect(creates[0].metadata.rewardsGuestBinding).toMatch(/^[0-9a-f]{64}$/)
    expect((await create(env, request)).status).toBe(200)
    const other = await create(env, { ...request, rewardsGuestHash: 'b'.repeat(64) })
    expect(other.status).toBe(503)
    expect(other.json.paymentLink).toBeUndefined()
  })
  it('checks guest ownership before rotating an existing source', async () => {
    const env = refEnv()
    expect((await create(env, request)).status).toBe(200)
    priorRow = { id:'rozo-pay-1', status:'payment_unpaid', expiresAt:'2999-01-01T00:00:00.000Z',
      source:{chainId:'1500',tokenSymbol:'USDC',amount:'10.5'}, metadata:creates[0].metadata }
    const other = await create(env, {...request,rewardsGuestHash:'c'.repeat(64)})
    expect(other.json.code).toBe('GUEST_SESSION_MISMATCH')
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/checkout'))).toBe(false)
  })
  it('refuses missing storage and disabled guest creation', async () => {
    expect((await create(refEnv({ATOMIC_STORE: undefined}), request)).status).not.toBe(200)
    expect((await create(makeEnv(), request)).status).toBe(400)
  })
  it('relays only the captured settling order and removes acknowledged work', async () => {
    const { sweepGuests } = await import('../src/referral/paid-orders')
    const { RewardsClient } = await import('../src/referral/rewards-client')
    const send = vi.spyOn(RewardsClient.prototype, 'paidOrder').mockResolvedValue({kind:'ok',status:200,body:{ok:true}})
    const env = refEnv()
    expect((await create(env, request)).status).toBe(200)
    const rec: any = { status: 'paid', paidAt: new Date().toISOString(), pl_id: PAYMENT_ID, invoiceAmountAtomic:'10500000', settlingRozoPaymentId:'other' }
    await sweepGuests(env, async () => rec)
    expect(send).not.toHaveBeenCalled()
    rec.settlingRozoPaymentId = 'rozo-pay-1'
    rec.status = 'capture_pending'
    await sweepGuests(env, async () => rec)
    expect(send).not.toHaveBeenCalled()
    rec.status = 'paid'
    await sweepGuests(env, async () => rec)
    await sweepGuests(env, async () => rec)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0]).toMatchObject({paymentId:'rozo-pay-1',principalCents:1050,feeCents:0,guestHash:request.rewardsGuestHash})
  })
})
