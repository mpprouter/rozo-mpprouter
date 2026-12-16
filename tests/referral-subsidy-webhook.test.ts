/**
 * Group 4: ROZO Referral B3 through the real Coinbase settle path
 * (handleRozoWebhook -> verifyCoinbaseOrderBinding -> pay-invoice stub).
 *
 *   - plain orders behave identically with REFERRAL_SUBSIDY_PAY_ENABLED on
 *     and off (paid order, and refused "invoice exceeds destination" order:
 *     same status, same reason text, same pay count, same events);
 *   - a voucher order is refused exactly as before when the flag is off;
 *   - with the flag on and a valid voucher it pays once, and a replay does
 *     not reserve again;
 *   - the paying funder must be the voucher's funder;
 *   - callers that do not opt in (approved-repay) never read a voucher;
 *   - the gift card settlement gate (bitrefill-settle.ts) is untouched.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { handleRozoWebhook, verifyCoinbaseOrderBinding, type FulfillmentRecord } from '../src/routes/webhook'
import { ALPHA_ORDER_SOURCE, BASE_FUNDER_ADDRESS } from '../src/funder-address'
import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import { boundCoinbaseLink, boundRozoOrder } from './helpers/coinbase-binding'
import { referralMeta, signVoucher, subsidyConfig, testExecTokenSource, voucherPayload } from './helpers/referral-voucher'
import { setReferralExecTokenSource } from '../src/referral/subsidy-gate'
import { FakeRewards, FAKE_KEY, FAKE_KID, FAKE_REWARDS_BASE } from './helpers/fake-rewards'
import { RewardsClient } from '../src/referral/rewards-client'
import { reconcileSubsidyReservation } from '../src/routes/webhook'

const WEBHOOK_SECRET = 'test-webhook-secret'
const PL = 'pl_referralE2E1'
const ROZO_ID = '99999999-3333-4444-5555-666666666666'
const KEY = `invoice-fulfillment:${PL}`
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
// Voucher orders run with funder tiers on: T2 pays a $10 invoice.
const FUNDER = '0x2000000000000000000000000000000000000002'

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message))
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('')
}

let seq = 0
async function signedEvent(): Promise<Request> {
  const body = JSON.stringify({
    event_id: `evt-referral-${++seq}`,
    type: 'payment_payout_completed',
    timestamp: new Date().toISOString(),
    data: {
      id: ROZO_ID,
      appId: 'merchant_openrouter',
      orderId: PL,
      status: 'payment_payout_completed',
      source: { amount: '8.30', chainId: '8453', txHash: null },
      destination: { amount: '8.30', chainId: '8453', txHash: '0xdeadbeef' },
    },
  })
  const ts = Date.now().toString()
  const sig = await hmacSha256Hex(WEBHOOK_SECRET, `${ts}.${body}`)
  return new Request('https://apiserver.mpprouter.dev/v1/services/rozo-agent-api/webhook', {
    method: 'POST',
    headers: { 'x-rozo-timestamp': ts, 'x-rozo-signature': `sha256=${sig}`, 'content-type': 'application/json' },
    body,
  })
}

// Funder tiers (the signer accepts vouchers only on the tiered cash path).
const T1 = '0x1000000000000000000000000000000000000001'
const T2 = '0x2000000000000000000000000000000000000002'
const T3A = '0x3000000000000000000000000000000000000003'
const T3B = '0x4000000000000000000000000000000000000004'
const TIERS = { FUNDER_TIERS_ENABLED: 'true', FUNDER_T1_ADDRESS: T1, FUNDER_T2_ADDRESS: T2, FUNDER_T3A_ADDRESS: T3A, FUNDER_T3B_ADDRESS: T3B }

function makeEnv(flag: 'true' | 'false' | undefined, ns = makeAtomicStoreMock(), tiers = false) {
  const store = new Map<string, string>()
  const kv = {
    _store: store,
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
    list: async () => ({ keys: [], list_complete: true, cursor: undefined }),
  }
  const env: Record<string, unknown> = {
    MPP_STORE: kv,
    ATOMIC_STORE: ns,
    ROZO_WEBHOOK_SECRET: WEBHOOK_SECRET,
    PAYINVOICE_ADMIN_SECRET: 'test-admin-secret',
    BASE_RPC_URL: 'https://rpc.test/primary',
    DINGTALK_ACCESS_TOKEN: 'dt-test-token',
    ROZO_INTENTS_API_KEY: 'test-rozo-key',
    ROZO_DELIVERED_REPORT_ENABLED: 'true',
    REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig(),
    ...(tiers ? TIERS : {}),
  }
  if (flag !== undefined) env.REFERRAL_SUBSIDY_PAY_ENABLED = flag
  return { env: env as unknown as Env, kv }
}

/** Routes rewards-service calls to a FakeRewards when set (W4b end-to-end). */
const rewardsRoute: { fake: FakeRewards | null } = { fake: null }

/** What the stubbed signer answers to cancel-or-read (default: never seen => fenced). */
const corState: { value: 'fenced' | 'refused' | 'signing' | 'signed' } = { value: 'fenced' }

function stub(order: Record<string, unknown>, invoiceAmount: string, balanceAtomic = 100_000_000n, payStatus = 200, payBody?: unknown) {
  const calls = { pay: 0, payBodies: [] as any[], dingtalk: [] as string[], cancelOrRead: [] as string[] }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (rewardsRoute.fake && url.startsWith(FAKE_REWARDS_BASE)) return rewardsRoute.fake.fetch(input, init)
      if (url.includes('oapi.dingtalk.com')) {
        calls.dingtalk.push(JSON.parse(String(init?.body)).text.content)
        return Response.json({ errcode: 0 })
      }
      if (url.includes('agentapi.rozo.ai/pay-invoice') && String(init?.body ?? '').includes('subsidy_cancel_or_read')) {
        const id = JSON.parse(String(init?.body)).subsidy_cancel_or_read
        calls.cancelOrRead.push(id)
        return Response.json({ executionId: id, state: corState.value, fencedNow: corState.value === 'fenced', signed: false })
      }
      if (url.includes('agentapi.rozo.ai/pay-invoice')) {
        calls.pay++
        calls.payBodies.push(init?.body ? JSON.parse(String(init.body)) : null)
        if (payBody !== undefined) return new Response(JSON.stringify(payBody), { status: payStatus })
        if (payStatus !== 200) return new Response('upstream error', { status: payStatus })
        return Response.json({ success: true, coinbase: { protocolVersion: 'v1', captured: true, link: { usageCount: 1, maxUsage: 1 } } })
      }
      if (url.includes('payments.coinbase.com/next-api/')) return Response.json(boundCoinbaseLink(PL, invoiceAmount))
      if (url.includes('intentapiv4.rozo.ai') && url.endsWith('/delivered')) return new Response('{}', { status: 200 })
      if (url.includes('intentapiv4.rozo.ai')) return Response.json(order)
      return Response.json({ jsonrpc: '2.0', id: 1, result: '0x' + balanceAtomic.toString(16) })
    }),
  )
  return calls
}

const NOW_S = Math.floor(Date.now() / 1000)
async function voucherOrder(over: { funder?: string; grantId?: string } = {}) {
  const t = await signVoucher(
    voucherPayload({
      plId: PL, intentsOrderId: PL, funder: over.funder ?? FUNDER, grantId: over.grantId,
      principal: '10.00', fee: '0.30', credit: '2.00', due: '8.30', issuedAt: NOW_S - 60, expiresAt: NOW_S + 1800,
    }),
  )
  return boundRozoOrder(ROZO_ID, PL, {
    source: { amount: '8.30', chainId: '8453', tokenSymbol: 'USDC', tokenAddress: BASE_USDC },
    destination: { amount: '8.30', chainId: '8453', tokenSymbol: 'USDC', receiverAddress: over.funder ?? FUNDER },
    payout: { actualAmount: '8.30' },
    // `...priced` as create-invoice writes it, plus the voucher.
    metadata: { original: '10.00', serviceFee: '0.30', callerPays: '8.30', ...(await referralMeta(t, PL)) },
  })
}

async function run(env: Env) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const p = handleRozoWebhook(await signedEvent(), env)
    let done = false
    p.then(() => (done = true), () => (done = true))
    const deadline = Date.now() + 4_000
    while (!done && Date.now() < deadline) {
      await new Promise((r) => setImmediate(r))
      await vi.advanceTimersByTimeAsync(1_000)
    }
    return (await (await p).json()) as any
  } finally {
    vi.useRealTimers()
  }
}

const rec = (kv: { _store: Map<string, string> }): FulfillmentRecord => JSON.parse(kv._store.get(KEY)!)
const shape = (r: FulfillmentRecord) => ({
  status: r.status,
  failureReason: r.failureReason ?? null,
  invoice: r.invoiceAmountAtomic ?? null,
  events: r.events.map((e) => e.kind),
})

beforeEach(() => {
  setReferralExecTokenSource(testExecTokenSource())
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  rewardsRoute.fake = null
  corState.value = 'fenced'
  setReferralExecTokenSource(null)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('group 4: plain orders are identical with the flag on and off', () => {
  const plainCases: Array<[string, () => Record<string, unknown>, string]> = [
    ['paid plain order (invoice <= destination)', () => boundRozoOrder(ROZO_ID, PL, { destination: { amount: '1.00', chainId: '8453' } }), '0.99'],
    ['plain order, invoice exceeds destination (refused)', () => boundRozoOrder(ROZO_ID, PL, { destination: { amount: '1.00' } }), '3.00'],
    ['plain order with unrelated metadata, invoice exceeds destination', () => boundRozoOrder(ROZO_ID, PL, { destination: { amount: '1.00' }, metadata: { provider: 'x' } }), '3.00'],
  ]
  for (const [name, mkOrder, inv] of plainCases) {
    it(name, async () => {
      const results: any[] = []
      for (const flag of ['true', 'false', undefined] as const) {
        const calls = stub(mkOrder(), inv)
        const { env, kv } = makeEnv(flag)
        const body = await run(env)
        results.push({ body: { status: body.status, reason: body.reason ?? null }, pay: calls.pay, rec: shape(rec(kv)), alerts: calls.dingtalk.length })
        vi.unstubAllGlobals()
      }
      expect(results[0]).toEqual(results[1])
      expect(results[1]).toEqual(results[2])
    })
  }

  it('the refused plain order keeps the exact original reason text', async () => {
    const calls = stub(boundRozoOrder(ROZO_ID, PL, { destination: { amount: '1.00' } }), '3.00')
    const { env, kv } = makeEnv('true')
    const body = await run(env)
    expect(calls.pay).toBe(0)
    expect(body.reason).toBe('Coinbase invoice 3000000 exceeds Rozo order destination 1000000')
    expect(rec(kv).status).toBe('order_binding_failed')
  })
})

describe('group 4: voucher orders end to end', () => {
  it('flag off: an order carrying a voucher is refused (never paid at a discount, never the plain path)', async () => {
    const calls = stub(await voucherOrder(), '10.00')
    const { env, kv } = makeEnv('false', undefined, true)
    const body = await run(env)
    expect(calls.pay).toBe(0)
    expect(body.reason).toBe('referral subsidy refused: SUBSIDY_DISABLED')
    expect(rec(kv).status).toBe('order_binding_failed')
  })

  it('flag on + valid voucher: pays once with the Coinbase invoice amount; a replayed event does not reserve twice', async () => {
    const ns = makeAtomicStoreMock()
    const calls = stub(await voucherOrder(), '10.00')
    const { env, kv } = makeEnv('true', ns, true)
    await run(env)
    expect(calls.pay).toBe(1)
    expect(rec(kv).status).toBe('paid')
    expect(rec(kv).invoiceAmountAtomic).toBe('10000000')
    await run(env)
    expect(calls.pay).toBe(1)
    const stubDo = ns.get(ns.idFromName('referral-subsidy-v1'))
    const counters = (await (await stubDo.fetch('https://x/referral-subsidy/read', {
      method: 'POST', body: JSON.stringify({ dayUtc: new Date().toISOString().slice(0, 10) }),
    })).json()) as any
    expect(counters.totalAtomic).toBe('2000000')
  })

  it('flag on: the voucher funder must be the wallet that pays (refused, no pay)', async () => {
    const other = '0x963bd9aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa7fc3'
    const calls = stub(await voucherOrder({ funder: other }), '10.00')
    const { env, kv } = makeEnv('true')
    const body = await run(env)
    expect(calls.pay).toBe(0)
    expect(body.reason).toMatch(/paying funder is not the voucher funder/)
    expect(rec(kv).status).toBe('order_binding_failed')
  })

  it('flag on: short received by one atomic unit is refused (no tolerance), no pay', async () => {
    const o = await voucherOrder()
    ;(o as any).payout = { actualAmount: '8.299999' }
    const calls = stub(o, '10.00')
    const { env, kv } = makeEnv('true', undefined, true)
    const body = await run(env)
    expect(calls.pay).toBe(0)
    expect(body.reason).toMatch(/referral subsidy refused: SHORT_PAID/)
    expect(rec(kv).status).toBe('order_binding_failed')
  })

  it('callers that do not opt in (e.g. approved-repay) refuse a voucher order outright', async () => {
    stub(await voucherOrder(), '10.00')
    const { env } = makeEnv('true', undefined, true)
    const r = await verifyCoinbaseOrderBinding(
      env,
      { plId: PL, rozoPaymentId: ROZO_ID, eventType: 'payment_payout_completed', eventAppId: null },
      { retryDelaysMs: [] },
    )
    expect(r).toEqual({ ok: false, terminal: true, reason: 'referral subsidy refused: SUBSIDY_NOT_ON_THIS_PATH', invoiceAtomic: 10_000_000n })
  })
})

async function counters(ns: DurableObjectNamespace) {
  const s = ns.get(ns.idFromName('referral-subsidy-v1'))
  return (await (await s.fetch('https://x/referral-subsidy/read', {
    method: 'POST', body: JSON.stringify({ dayUtc: new Date().toISOString().slice(0, 10) }),
  })).json()) as { dayAtomic: string; totalAtomic: string }
}

describe('item 4: the reservation is the last step before paying', () => {
  it('a later-step refusal (funder balance too low) leaves NO reservation', async () => {
    const ns = makeAtomicStoreMock()
    const calls = stub(await voucherOrder(), '10.00', 1_000_000n)
    const { env, kv } = makeEnv('true', ns, true)
    const body = await run(env)
    expect(calls.pay).toBe(0)
    expect(rec(kv).status).toBe('failed_insufficient_balance')
    expect(await counters(ns)).toEqual({ dayAtomic: '0', totalAtomic: '0' })
    expect(rec(kv).events.some((e) => e.kind === 'referral_subsidy_reserved')).toBe(false)
  })

  it('a funder-mismatch refusal leaves NO reservation', async () => {
    const ns = makeAtomicStoreMock()
    stub(await voucherOrder({ funder: '0x963bd9aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa7fc3' }), '10.00')
    const { env } = makeEnv('true', ns)
    await run(env)
    expect(await counters(ns)).toEqual({ dayAtomic: '0', totalAtomic: '0' })
  })

  it('a held reservation is always recorded on the settle record with grant, execution and reason', async () => {
    const ns = makeAtomicStoreMock()
    stub(await voucherOrder(), '10.00')
    const { env, kv } = makeEnv('true', ns, true)
    await run(env)
    const ev = rec(kv).events.find((e) => e.kind === 'referral_subsidy_reserved') as any
    expect(ev.detail.grantId).toBe('gr_router_test_1')
    expect(ev.detail.executionId).toBe('gr_router_test_1:1')
    expect(ev.detail.held).toMatch(/outcome decider/)
    expect(await counters(ns)).toMatchObject({ totalAtomic: '2000000' })
  })

  it('reservation refused (daily cap exhausted): no pay, exec gate given back, terminal with a recorded reason', async () => {
    const ns = makeAtomicStoreMock()
    const calls = stub(await voucherOrder(), '10.00')
    const { env, kv } = makeEnv('true', ns, true)
    ;(env as any).REFERRAL_SUBSIDY_CONFIG_JSON = subsidyConfig({ dailyCapAtomic: '1000000' })
    const body = await run(env)
    expect(calls.pay).toBe(0)
    expect(body.reason).toBe('referral subsidy refused: DAILY_CAP')
    const r = rec(kv)
    expect(r.status).toBe('order_binding_failed')
    expect(r.events.some((e) => e.kind === 'referral_subsidy_refused')).toBe(true)
    const { readCoinbaseExecGate } = await import('../src/routes/coinbase-exec-gate')
    expect(await readCoinbaseExecGate(env, PL)).toBeNull()
  })

  it('reservation storage error: no pay, not terminal (re-drive queued), nothing reserved', async () => {
    const ns = makeAtomicStoreMock()
    const calls = stub(await voucherOrder(), '10.00')
    const { env, kv } = makeEnv('true', ns, true)
    const realGet = ns.get.bind(ns)
    ;(ns as any).get = (id: any) => {
      const s = realGet(id)
      return {
        ...s,
        fetch: (u: any, init?: any) =>
          String(u).includes('/referral-subsidy/reserve') ? Promise.reject(new Error('DO down')) : s.fetch(u, init),
      }
    }
    const body = await run(env)
    expect(calls.pay).toBe(0)
    expect(body.deferred).toBe('referral_subsidy_unavailable')
    expect(rec(kv).status).not.toBe('paid')
    expect(rec(kv).events.some((e) => e.kind === 'referral_subsidy_deferred')).toBe(true)
  })
})

async function grantOf(ns: DurableObjectNamespace, grantId: string) {
  const s = ns.get(ns.idFromName('referral-subsidy-v1'))
  return ((await (await s.fetch('https://x/referral-subsidy/grant', { method: 'POST', body: JSON.stringify({ grantId }) })).json()) as any).grant
}

describe('P2: durable reservation intent, release before send, reconcile', () => {
  it('the reserve intent is persisted BEFORE the Durable Object call (DO down: intent on record, nothing reserved, deferred)', async () => {
    const ns = makeAtomicStoreMock()
    const calls = stub(await voucherOrder(), '10.00')
    const { env, kv } = makeEnv('true', ns, true)
    const realGet = ns.get.bind(ns)
    ;(ns as any).get = (id: any) => {
      const st = realGet(id)
      return { ...st, fetch: (u: any, i?: any) => (String(u).includes('/referral-subsidy/reserve') ? Promise.reject(new Error('DO down')) : st.fetch(u, i)) }
    }
    const body = await run(env)
    expect(calls.pay).toBe(0)
    expect(body.deferred).toBe('referral_subsidy_unavailable')
    const kinds = rec(kv).events.map((e) => e.kind)
    expect(kinds.indexOf('referral_subsidy_reserve_intent')).toBeGreaterThanOrEqual(0)
    expect(kinds.indexOf('referral_subsidy_reserve_intent')).toBeLessThan(kinds.indexOf('referral_subsidy_deferred'))
  })

  it('no execution token (no source configured): held, nothing reserved, nothing paid', async () => {
    setReferralExecTokenSource(null)
    const ns = makeAtomicStoreMock()
    const calls = stub(await voucherOrder(), '10.00')
    const { env, kv } = makeEnv('true', ns, true)
    const body = await run(env)
    expect(calls.pay).toBe(0)
    expect(body.reason).toBe('referral subsidy refused: EXEC_TOKEN_UNAVAILABLE')
    expect(await counters(ns)).toEqual({ dayAtomic: '0', totalAtomic: '0' })
    expect(rec(kv).events.some((e) => e.kind === 'referral_subsidy_reserve_intent')).toBe(false)
  })

  it('the paying save fails after the reservation: the decider fences the execution at the signer, then releases with proof', async () => {
    const ns = makeAtomicStoreMock()
    const calls = stub(await voucherOrder(), '10.00')
    const { env, kv } = makeEnv('true', ns, true)
    const put = kv.put
    kv.put = async (k: string, v: string) => {
      if (k.startsWith('invoice-fulfillment:') && v.includes('"status":"paying"')) throw new Error('KV write failed')
      return put(k, v)
    }
    await expect(run(env)).rejects.toThrow('KV write failed')
    expect(calls.pay).toBe(0)
    expect(await counters(ns)).toEqual({ dayAtomic: '0', totalAtomic: '0' })
    const g = await grantOf(ns, 'gr_router_test_1')
    expect(g.state).toBe('released')
    expect(g.releasedReason).toBe('signer cancel-or-read: fenced')
    expect(JSON.parse(g.releaseEvidence).executionId).toBe('gr_router_test_1:1')
    expect(calls.cancelOrRead).toEqual(['gr_router_test_1:1'])
    // The intent was persisted before the DO call, so the grant is findable on the record.
    expect(rec(kv).events.some((e: any) => e.kind === 'referral_subsidy_reserve_intent' && e.detail.grantId === 'gr_router_test_1')).toBe(true)
  })

  it('unknown upstream outcome (pay-invoice 500 after send) keeps the reservation', async () => {
    const ns = makeAtomicStoreMock()
    const calls = stub(await voucherOrder(), '10.00', 100_000_000n, 500)
    const { env, kv } = makeEnv('true', ns, true)
    await run(env)
    expect(calls.pay).toBeGreaterThanOrEqual(1)
    expect(rec(kv).status).not.toBe('paid')
    expect((await counters(ns)).totalAtomic).toBe('2000000')
    expect((await grantOf(ns, 'gr_router_test_1')).state).toBe('reserved')
  })

  it('reconcile by grant id: repairs a record that lost its reserved event; idempotent; absent and storage-error branches', async () => {
    const ns = makeAtomicStoreMock()
    stub(await voucherOrder(), '10.00')
    const { env, kv } = makeEnv('true', ns, true)
    await run(env)
    const r0 = rec(kv)
    r0.events = r0.events.filter((e) => e.kind !== 'referral_subsidy_reserved')
    kv._store.set(KEY, JSON.stringify(r0))
    // captured => the grant is marked signed (W4b 11b)
    expect(await reconcileSubsidyReservation(env, 'gr_router_test_1')).toEqual({ ok: true, state: 'signed', plId: PL, repaired: true })
    expect(rec(kv).events.some((e: any) => e.kind === 'referral_subsidy_reconciled' && e.detail.state === 'signed')).toBe(true)
    expect(await reconcileSubsidyReservation(env, 'gr_router_test_1')).toEqual({ ok: true, state: 'signed', plId: PL, repaired: false })
    expect(await reconcileSubsidyReservation(env, 'gr_nope')).toEqual({ ok: true, state: 'absent', plId: null, repaired: false })
    const broken = { ...env, ATOMIC_STORE: { idFromName: () => ({}), get: () => ({ fetch: async () => { throw new Error('x') } }) } } as any
    expect(await reconcileSubsidyReservation(broken, 'gr_router_test_1')).toEqual({ ok: false, state: 'storage_error', plId: null, repaired: false })
  })

  it('reconcile records a released grant on the record too', async () => {
    const ns = makeAtomicStoreMock()
    stub(await voucherOrder(), '10.00')
    const { env, kv } = makeEnv('true', ns, true)
    const put = kv.put
    kv.put = async (k: string, v: string) => {
      if (k.startsWith('invoice-fulfillment:') && v.includes('"status":"paying"')) throw new Error('KV write failed')
      return put(k, v)
    }
    await expect(run(env)).rejects.toThrow()
    kv.put = put
    const r = await reconcileSubsidyReservation(env, 'gr_router_test_1')
    expect(r).toEqual({ ok: true, state: 'released', plId: PL, repaired: true })
  })
})

// ── Item 3: every existing source of a discounted / fee-free order ──────────
//
// Outcome before this change (30b1d5f): pay iff Coinbase invoice <= order
// destination, else refuse with the exact original reason. Each source below
// must give that same outcome with REFERRAL_SUBSIDY_PAY_ENABLED "true",
// "false" and absent. Sources that never reach verifyCoinbaseOrderBinding
// (coupon / makewhole, UPI, Bitrefill gift cards, Stripe) are checked
// statically at the end.

const ORIGINAL_REFUSAL = (inv: string, dest: string) =>
  `Coinbase invoice ${BigInt(Math.round(Number(inv) * 1e6))} exceeds Rozo order destination ${BigInt(Math.round(Number(dest) * 1e6))}`

const SOURCES: Array<[string, Record<string, unknown> | string | undefined, string, string]> = [
  // [name, metadata, invoice, destination]
  ['zero-fee merchant / fee bps 0 (checkout-web-pricing.ts:49,185)', { original: '10.00', serviceFee: '0', callerPays: '10.00', feeBps: 0 }, '10.00', '10.00'],
  ['quote receipt priced at 0 bps (create-invoice.ts:1826,2786)', { original: '10.00', serviceFee: '0', callerPays: '10.00', feeBps: 0, pricingVersion: 'v3' }, '10.00', '10.00'],
  ['promotion-like discount, callerPays < original + fee, destination covers invoice', { original: '10.00', serviceFee: '0.30', callerPays: '10.00', feeBps: 300 }, '10.00', '10.00'],
  ['promotion-like discount, destination below invoice (refused as before)', { original: '10.00', serviceFee: '0.30', callerPays: '9.80', feeBps: 300 }, '10.00', '9.80'],
  ['older order without pricing metadata', undefined, '10.00', '10.30'],
  ['metadata as an unparseable string without referral markers', '{not json', '10.00', '10.30'],
  ['TRON/TON alpha order (tron-ton-alpha.ts:682, funder-address.ts:566)', { source: ALPHA_ORDER_SOURCE, original: '10.00', serviceFee: '0.30', callerPays: '10.30' }, '10.00', '10.30'],
  ['plain fee order (create-invoice.ts:2776-2799)', { original: '10.00', serviceFee: '0.30', callerPays: '10.30', feeBps: 300 }, '10.00', '10.30'],
]

describe('item 3: no-voucher sources behave exactly as before, flag on / off / absent', () => {
  for (const [name, metadata, inv, dest] of SOURCES) {
    const expectPaid = Number(inv) <= Number(dest)
    for (const flag of ['true', 'false', undefined] as const) {
      it(`settle path | ${name} | flag ${flag ?? 'absent'} => ${expectPaid ? 'paid' : 'original refusal'}`, async () => {
        const order = boundRozoOrder(ROZO_ID, PL, {
          destination: { amount: dest, chainId: '8453' },
          ...(metadata === undefined ? {} : { metadata }),
        })
        const calls = stub(order, inv)
        const { env, kv } = makeEnv(flag)
        const body = await run(env)
        if (expectPaid) {
          expect(calls.pay).toBe(1)
          expect(rec(kv).status).toBe('paid')
        } else {
          expect(calls.pay).toBe(0)
          expect(body.reason).toBe(ORIGINAL_REFUSAL(inv, dest))
        }
      })
      it(`approved-repay binding (no opt-in) | ${name} | flag ${flag ?? 'absent'}`, async () => {
        const order = boundRozoOrder(ROZO_ID, PL, {
          destination: { amount: dest, chainId: '8453' },
          ...(metadata === undefined ? {} : { metadata }),
        })
        stub(order, inv)
        const { env } = makeEnv(flag)
        const r = await verifyCoinbaseOrderBinding(
          env,
          { plId: PL, rozoPaymentId: ROZO_ID, eventType: 'payment_payout_completed', eventAppId: null },
          { retryDelaysMs: [] },
        )
        if (expectPaid) expect(r.ok).toBe(true)
        else expect(r).toEqual({ ok: false, terminal: true, reason: ORIGINAL_REFUSAL(inv, dest), invoiceAtomic: BigInt(Math.round(Number(inv) * 1e6)) })
      })
    }
  }

  it('coupon / makewhole and UPI never reach the changed gate (admin manual pay: see referral-subsidy-paysites S7)', () => {
    for (const f of ['coupon.ts', 'upi-invoice.ts']) {
      const src = readFileSync(new URL(`../src/routes/${f}`, import.meta.url), 'utf8')
      expect(src, f).not.toMatch(/verifyCoinbaseOrderBinding|referral/i)
    }
  })
})

describe('round 3: signer contract through the settle path and signer outcomes', () => {
  it('the voucher order pay-invoice body carries subsidy_voucher and subsidy_exec_token with expected_funder and rozo_payment_id', async () => {
    const o = await voucherOrder()
    const calls = stub(o, '10.00')
    const { env } = makeEnv('true', makeAtomicStoreMock(), true)
    await run(env)
    expect(calls.pay).toBe(1)
    const b = calls.payBodies[0]
    expect(Object.keys(b).sort()).toEqual(['expected_funder', 'payment_id', 'rozo_payment_id', 'subsidy_exec_token', 'subsidy_voucher'])
    expect(b.subsidy_voucher).toEqual((o as any).metadata.referralVoucher)
    expect(b).not.toHaveProperty('subsidy_voucher_chain')
    expect(b.subsidy_exec_token.payload.executionId).toBe('gr_router_test_1:1')
    expect(b).not.toHaveProperty('subsidy_execution_id')
  })

  it('tiers off: a voucher order is held before anything is reserved (the signer refuses vouchers without tiers)', async () => {
    const ns = makeAtomicStoreMock()
    const o = await voucherOrder({ funder: FUNDER })
    const calls = stub(o, '10.00')
    const { env } = makeEnv('true', ns, false)
    const body = await run(env)
    expect(calls.pay).toBe(0)
    // tiers off: the legacy funder would pay, which is not the voucher funder
    expect(body.reason).toMatch(/voucher funder|SUBSIDY_REQUIRES_FUNDER_TIERS/)
    expect(await counters(ns)).toEqual({ dayAtomic: '0', totalAtomic: '0' })
  })

  it.each([
    ['409 ORDER_NOT_PAID_OUT', 409, { code: 'ORDER_NOT_PAID_OUT', signed: false }],
    ['409 SUBSIDY_REQUIRED', 409, { code: 'SUBSIDY_REQUIRED', signed: false }],
    ['403 SUBSIDY_SIGN_DISABLED', 403, { code: 'SUBSIDY_SIGN_DISABLED', signed: false }],
    ['422 SUBSIDY_EXEC_TOKEN_REFUSED', 422, { code: 'SUBSIDY_EXEC_TOKEN_REFUSED', signed: false }],
    ['503 ORDER_UNREADABLE', 503, { code: 'ORDER_UNREADABLE', signed: false }],
    ['500 SUBSIDY_STORE_ERROR', 500, { code: 'SUBSIDY_STORE_ERROR', signed: false }],
    ['500 SUBSIDY_EXECUTION_EXISTS', 500, { code: 'SUBSIDY_EXECUTION_EXISTS', signed: false }],
    ['500 without signed:false', 500, { error: 'coinbase pay failed' }],
  ] as const)('after a send, signer %s never releases the reservation (unknown)', async (_n, status, payBody) => {
    const ns = makeAtomicStoreMock()
    const calls = stub(await voucherOrder(), '10.00', 100_000_000n, status, payBody)
    const { env, kv } = makeEnv('true', ns, true)
    await run(env)
    expect(calls.pay).toBe(1)
    expect((await grantOf(ns, 'gr_router_test_1')).state).toBe('reserved')
    expect((await counters(ns)).totalAtomic).toBe('2000000')
    const ev = rec(kv).events.find((e: any) => e.kind === 'referral_subsidy_signer_outcome') as any
    expect(ev.detail.class).toBe('unknown')
  })

  it('S1: a marker-only order (no voucher) is never paid through the settle path', async () => {
    const order = boundRozoOrder(ROZO_ID, PL, { destination: { amount: '10.30', chainId: '8453' }, metadata: { referralGiftCreditAtomic: '200000' } })
    const calls = stub(order, '10.00')
    for (const flag of ['true', 'false', undefined] as const) {
      const { env } = makeEnv(flag)
      const body = await run(env)
      expect(calls.pay).toBe(0)
      expect(body.reason).toMatch(/referral subsidy refused: (MARKER_WITHOUT_VOUCHER|SUBSIDY_DISABLED)/)
    }
  })
})

// ── Round 4: outcome authority (cancel-or-read) and the outcome decider ─────

import { decideSubsidyOutcome, sweepHeldSubsidyReservations } from '../src/routes/webhook'
import { reserveReferralSubsidy } from '../src/referral/subsidy-reservation'

describe('round 4: lost response, $100 bill, $5 fee, $10 credit, received $95', () => {
  const BIG = { principal: '100.00', fee: '5.00', credit: '10.00', due: '95.00' }
  async function bigOrder(grantId = 'gr_router_test_1') {
    const t = await signVoucher(voucherPayload({
      plId: PL, intentsOrderId: PL, funder: FUNDER, grantId, ...BIG, issuedAt: NOW_S - 60, expiresAt: NOW_S + 1800,
    }))
    return boundRozoOrder(ROZO_ID, PL, {
      source: { amount: '95.00', chainId: '8453', tokenSymbol: 'USDC', tokenAddress: BASE_USDC },
      destination: { amount: '95.00', chainId: '8453', tokenSymbol: 'USDC', receiverAddress: FUNDER },
      payout: { actualAmount: '95.00' },
      metadata: { original: '100.00', serviceFee: '5.00', callerPays: '95.00', ...(await referralMeta(t, PL)) },
    })
  }
  const bigEnv = (ns: DurableObjectNamespace) => {
    const { env, kv } = makeEnv('true', ns, true)
    ;(env as any).REFERRAL_SUBSIDY_CONFIG_JSON = subsidyConfig({ perOrderCapAtomic: '10000000', dailyCapAtomic: '100000000', totalCapAtomic: '100000000' })
    return { env, kv }
  }
  const earlierCall = (ns: DurableObjectNamespace) =>
    // The first call reserved $10 for execution :1 and sent pay-invoice; its response was lost.
    reserveReferralSubsidy({ ATOMIC_STORE: ns }, {
      grantId: 'gr_router_test_1', executionId: 'gr_router_test_1:1', amountAtomic: '10000000',
      dayUtc: new Date().toISOString().slice(0, 10),
      binding: `${PL}|${ROZO_ID}|${PL}|${FUNDER}`, creditId: 'cr_router_test_1', intentsOrderId: PL, upstreamRef: PL,
      perOrderCapAtomic: '10000000', dailyCapAtomic: '100000000', totalCapAtomic: '100000000',
    })

  it('a replay of the same execution that gets a pre-sign refusal (flag off at the signer) keeps the $10 held', async () => {
    const ns = makeAtomicStoreMock()
    expect((await earlierCall(ns)).ok).toBe(true)
    const calls = stub(await bigOrder(), '100.00', 1_000_000_000n, 403, { code: 'SUBSIDY_SIGN_DISABLED', signed: false })
    const { env } = bigEnv(ns)
    await run(env)
    expect(calls.pay).toBe(1)
    expect((await grantOf(ns, 'gr_router_test_1')).state).toBe('reserved')
    expect((await counters(ns)).totalAtomic).toBe('10000000')
  })

  it('a replay whose paying save fails asks the signer; the earlier send left it signing, so the $10 stays held', async () => {
    const ns = makeAtomicStoreMock()
    await earlierCall(ns)
    corState.value = 'signing'
    const calls = stub(await bigOrder(), '100.00', 1_000_000_000n)
    const { env, kv } = bigEnv(ns)
    const put = kv.put
    kv.put = async (k: string, v: string) => {
      if (k.startsWith('invoice-fulfillment:') && v.includes('"status":"paying"')) throw new Error('KV write failed')
      return put(k, v)
    }
    await expect(run(env)).rejects.toThrow('KV write failed')
    expect(calls.cancelOrRead).toEqual(['gr_router_test_1:1'])
    expect((await grantOf(ns, 'gr_router_test_1')).state).toBe('reserved')
    expect((await counters(ns)).totalAtomic).toBe('10000000')
  })

  it('round 5 scenario: token obtained, $10 reserved, paying save fails, the signer cannot be reached => kept and recorded', async () => {
    const ns = makeAtomicStoreMock()
    stub(await bigOrder(), '100.00', 1_000_000_000n)
    // cancel-or-read unreachable: the stub answers it with a gateway error
    const f = (globalThis as any).fetch
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: any) => {
      if (String(init?.body ?? '').includes('subsidy_cancel_or_read')) return new Response('bad gateway', { status: 502 })
      return f(input, init)
    }))
    const { env, kv } = bigEnv(ns)
    const put = kv.put
    kv.put = async (k: string, v: string) => {
      if (k.startsWith('invoice-fulfillment:') && v.includes('"status":"paying"')) throw new Error('KV write failed')
      return put(k, v)
    }
    await expect(run(env)).rejects.toThrow('KV write failed')
    expect((await grantOf(ns, 'gr_router_test_1')).state).toBe('reserved')
    expect((await counters(ns)).totalAtomic).toBe('10000000')
    expect(rec(kv).events.some((e: any) => e.kind === 'referral_subsidy_checked' && /error/.test(e.detail.state))).toBe(true)
  })

  it('a re-issued grant B for the same order cannot reserve the $10 again while A is held', async () => {
    const ns = makeAtomicStoreMock()
    await earlierCall(ns)
    const calls = stub(await bigOrder('gr_B'), '100.00', 1_000_000_000n)
    const { env } = bigEnv(ns)
    const body = await run(env)
    expect(calls.pay).toBe(0)
    expect(body.reason).toBe('referral subsidy refused: OCCUPIED')
    expect((await counters(ns)).totalAtomic).toBe('10000000')
  })

  it.each([
    ['fenced', 'released', '0'],
    ['refused', 'released', '0'],
    ['signed', 'signed', '10000000'],
    ['signing', 'kept', '10000000'],
  ] as const)('decider: cancel-or-read %s => %s', async (state, decision, total) => {
    const ns = makeAtomicStoreMock()
    await earlierCall(ns)
    stub(await bigOrder(), '100.00')
    const { env, kv } = bigEnv(ns)
    kv._store.set(KEY, JSON.stringify({ status: 'pay_invoice_unknown', events: [], plId: PL }))
    const cor = async (id: string) => ({ ok: true as const, state, record: { executionId: id, state, fencedNow: state === 'fenced', signed: false } })
    const r = await decideSubsidyOutcome(env, 'gr_router_test_1', { cancelOrRead: cor })
    expect(r.decision).toBe(decision)
    expect((await counters(ns)).totalAtomic).toBe(total)
    const g = await grantOf(ns, 'gr_router_test_1')
    expect(g.state).toBe(decision === 'released' ? 'released' : decision === 'signed' ? 'signed' : 'reserved')
    if (decision === 'released') {
      expect(g.releasedReason).toBe(`signer cancel-or-read: ${state}`)
      expect(JSON.parse(g.releaseEvidence).state).toBe(state)
    }
    const ev = rec(kv).events.find((e: any) => e.detail?.grantId === 'gr_router_test_1') as any
    expect(ev.kind).toBe(decision === 'kept' ? 'referral_subsidy_checked' : 'referral_subsidy_decided')
    expect(ev.detail.signerAnswer.state).toBe(state)
  })

  it('decider: cancel-or-read error keeps everything and records the check', async () => {
    const ns = makeAtomicStoreMock()
    await earlierCall(ns)
    const { env, kv } = bigEnv(ns)
    kv._store.set(KEY, JSON.stringify({ status: 'pay_invoice_unknown', events: [], plId: PL }))
    const r = await decideSubsidyOutcome(env, 'gr_router_test_1', { cancelOrRead: async () => ({ ok: false, error: 'HTTP 503', status: 503 }) })
    expect(r.decision).toBe('kept')
    expect((await grantOf(ns, 'gr_router_test_1')).state).toBe('reserved')
    expect(rec(kv).events.some((e: any) => e.kind === 'referral_subsidy_checked')).toBe(true)
  })

  it('decider run twice: idempotent (one release, one record event per decision)', async () => {
    const ns = makeAtomicStoreMock()
    await earlierCall(ns)
    const { env, kv } = bigEnv(ns)
    kv._store.set(KEY, JSON.stringify({ status: 'pay_invoice_unknown', events: [], plId: PL }))
    const cor = async (id: string) => ({ ok: true as const, state: 'fenced' as const, record: { executionId: id, state: 'fenced', fencedNow: true, signed: false } })
    expect((await decideSubsidyOutcome(env, 'gr_router_test_1', { cancelOrRead: cor })).decision).toBe('released')
    expect((await decideSubsidyOutcome(env, 'gr_router_test_1', { cancelOrRead: cor })).decision).toBe('already_released')
    expect((await counters(ns)).totalAtomic).toBe('0')
    expect(rec(kv).events.filter((e: any) => e.kind === 'referral_subsidy_decided')).toHaveLength(1)
    // signing twice: one check event
    const ns2 = makeAtomicStoreMock()
    await earlierCall(ns2)
    const e2 = bigEnv(ns2)
    e2.kv._store.set(KEY, JSON.stringify({ status: 'pay_invoice_unknown', events: [], plId: PL }))
    const sig = async (id: string) => ({ ok: true as const, state: 'signing' as const, record: { executionId: id, state: 'signing', fencedNow: false, signed: false } })
    await decideSubsidyOutcome(e2.env, 'gr_router_test_1', { cancelOrRead: sig })
    await decideSubsidyOutcome(e2.env, 'gr_router_test_1', { cancelOrRead: sig })
    expect(rec(e2.kv).events.filter((e: any) => e.kind === 'referral_subsidy_checked')).toHaveLength(1)
  })

  it('decider racing a retry of the same order: never two reservations, never released while a retry pays', async () => {
    const ns = makeAtomicStoreMock()
    await earlierCall(ns)
    const calls = stub(await bigOrder(), '100.00', 1_000_000_000n)
    const { env } = bigEnv(ns)
    // The signer has never seen execution :1 (fenced by the decider), so the
    // racing retry's request for :1 would be refused there: model that answer.
    vi.unstubAllGlobals()
    stub(await bigOrder(), '100.00', 1_000_000_000n, 500, { code: 'SUBSIDY_EXECUTION_EXISTS', signed: false })
    const cor = async (id: string) => ({ ok: true as const, state: 'fenced' as const, record: { executionId: id, state: 'fenced', fencedNow: true, signed: false } })
    const [d] = await Promise.all([decideSubsidyOutcome(env, 'gr_router_test_1', { cancelOrRead: cor }), run(env)])
    expect(d.decision).toBe('released')
    const g = await grantOf(ns, 'gr_router_test_1')
    expect(g.state).toBe('released')
    // no second reservation for the grant: totals never exceed one $10
    expect(BigInt((await counters(ns)).totalAtomic) <= 10000000n).toBe(true)
    // a later retry of the same execution cannot reserve again (voucher consumed)
    const again = await reserveReferralSubsidy({ ATOMIC_STORE: ns }, {
      grantId: 'gr_router_test_1', executionId: 'gr_router_test_1:1', amountAtomic: '10000000', dayUtc: '2026-12-16',
      binding: `${PL}|${ROZO_ID}|${PL}|${FUNDER}`, creditId: 'cr_router_test_1', intentsOrderId: PL, upstreamRef: PL,
      perOrderCapAtomic: '10000000', dailyCapAtomic: '100000000', totalCapAtomic: '100000000',
    })
    expect(again).toEqual({ ok: false, reason: 'ALREADY_USED' })
    void calls
  })

  it('decider on an absent grant and on a storage error', async () => {
    const ns = makeAtomicStoreMock()
    const { env } = bigEnv(ns)
    expect((await decideSubsidyOutcome(env, 'gr_none', { cancelOrRead: async () => ({ ok: false, error: 'x', status: 0 }) })).decision).toBe('absent')
    const broken = { ...env, ATOMIC_STORE: { idFromName: () => ({}), get: () => ({ fetch: async () => { throw new Error('x') } }) } } as any
    expect((await decideSubsidyOutcome(broken, 'gr_router_test_1')).decision).toBe('storage_error')
  })
})

// ── W4b end to end: Router + rewards service (fake from the contract) + signer (stub) ──
//
// $10.00 bill, $0.30 fee, $2.00 credit, user pays $8.30. The voucher is issued
// by the rewards stand-in, the execution token comes from its begin-settlement,
// outcomes are recorded through its /outcomes.

const E2E_TX = '0x' + 'b'.repeat(64)
/** The original order of grant A (metadata is immutable; B lives in the Router's chain). */
async function setupOrderFor(body: any) {
  return boundRozoOrder(ROZO_ID, PL, {
    source: { amount: '8.30', chainId: '8453', tokenSymbol: 'USDC', tokenAddress: BASE_USDC },
    destination: { amount: '8.30', chainId: '8453', tokenSymbol: 'USDC', receiverAddress: FUNDER, txHash: E2E_TX },
    payout: { actualAmount: '8.30' },
    metadata: { original: '10.00', serviceFee: '0.30', callerPays: '8.30', ...(await referralMeta(body.voucher, PL, { credit: body.metadata.referralGiftCreditAtomic, marker: body.metadata.referralSubsidy })) },
  })
}

describe('W4b end to end ($10.00 bill, $0.30 fee, $2.00 credit, paid $8.30)', () => {
  const TX = E2E_TX
  async function setup(opts: { payStatus?: number; payBody?: unknown } = {}) {
    setReferralExecTokenSource(null) // production default: begin-settlement through the client
    const fake = new FakeRewards()
    fake.addOrder('or_e2e', PL)
    rewardsRoute.fake = fake
    const ns = makeAtomicStoreMock()
    const { env, kv } = makeEnv('true', ns, true)
    ;(env as any).REFERRAL_SUBSIDY_CONFIG_JSON = subsidyConfig({ rewardsBaseUrl: FAKE_REWARDS_BASE, rewardsHmacKid: FAKE_KID })
    ;(env as any).REFERRAL_REWARDS_HMAC_KEY = FAKE_KEY
    const client = new RewardsClient(env as any, { fetch: fake.fetch as any })
    const issued = await client.issue({
      rewardsOrderId: 'or_e2e', upstreamKind: 'coinbase_link', upstreamRef: PL, intentsOrderId: PL, funder: FUNDER,
      merchant: 'merchant_openrouter', payChainId: '8453', payToken: BASE_USDC.toLowerCase(),
    }, 'issue:or_e2e:1')
    expect(issued.kind).toBe('ok')
    const body = (issued as any).body
    const order = async (voucher: unknown, credit: string, marker: unknown) => boundRozoOrder(ROZO_ID, PL, {
      source: { amount: '8.30', chainId: '8453', tokenSymbol: 'USDC', tokenAddress: BASE_USDC },
      destination: { amount: '8.30', chainId: '8453', tokenSymbol: 'USDC', receiverAddress: FUNDER, txHash: TX },
      payout: { actualAmount: '8.30' },
      // Decision 1: marker object and credit from the issue answer, voucher under referralVoucher, HMAC-bound.
      metadata: { original: '10.00', serviceFee: '0.30', callerPays: '8.30', ...(await referralMeta(voucher, PL, { credit, marker })) },
    })
    const calls = stub(await order(body.voucher, body.metadata.referralGiftCreditAtomic, body.metadata.referralSubsidy), '10.00', 100_000_000n, opts.payStatus ?? 200, opts.payBody)
    return { fake, ns, env, kv, calls, body, client, order }
  }

  it('happy path: begin-settlement token, paid once, charged recorded once', async () => {
    const { fake, ns, env, calls, body } = await setup()
    await run(env)
    expect(calls.pay).toBe(1)
    expect(calls.payBodies[0].subsidy_exec_token.payload.executionId).toBe(`${body.grantId}:1`)
    expect(fake.calls.filter((c) => c.path.endsWith('/settlements/begin'))).toHaveLength(1)
    const outcomes = fake.calls.filter((c) => c.path.endsWith('/outcomes'))
    expect(outcomes.map((c) => c.body.outcome)).toEqual(['charged'])
    // round 10/11 bound fact: type from the mapping (pl_ => coinbase_link), principal, funder, raw upstream object
    expect(outcomes[0].body.fact).toMatchObject({
      type: 'coinbase_link', upstreamRef: PL, amountAtomic: '10000000', funder: FUNDER, usageCount: 1, maxUsage: 1, fetchedBy: 'router',
    })
    expect(outcomes[0].body.fact.raw).toMatchObject({ coinbase: { captured: true } })
    // begin arrivals in canonical form: chain 8453, settle token, lower-case hash, logIndex 0 (v1: one arrival per tx)
    const begin = fake.calls.find((c) => c.path.endsWith('/settlements/begin'))!
    expect(begin.body.arrivals).toEqual([{ chain: '8453', token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', txHash: E2E_TX, logIndex: 0, amountAtomic: '8300000', funder: FUNDER }])
    expect(fake.grants.get(body.grantId)!.state).toBe('consumed')
    expect((await grantOf(ns, body.grantId)).state).toBe('signed')
    // replay of the webhook: no second payment, no second outcome
    await run(env)
    expect(calls.pay).toBe(1)
    expect(fake.calls.filter((c) => c.path.endsWith('/outcomes'))).toHaveLength(1)
  })

  it('signer answer unknown, then cancel-or-read says signed: never paid twice, reservation kept', async () => {
    const { fake, ns, env, calls, body } = await setup({ payStatus: 500, payBody: { error: 'coinbase pay failed' } })
    await run(env)
    expect(calls.pay).toBe(1)
    corState.value = 'signed'
    const r = await decideSubsidyOutcome(env, body.grantId)
    expect(r.decision).toBe('signed')
    expect((await grantOf(ns, body.grantId)).state).toBe('signed')
    // no capture fact yet (record is pay_invoice_unknown): charged not recorded, the sweep keeps visiting
    expect(r.outcomeRecorded).toBe(false)
    expect(fake.calls.filter((c) => c.path.endsWith('/outcomes'))).toHaveLength(0)
    await run(env)
    expect(calls.pay).toBe(1)
  })

  it('unknown then refused: held until proof, then AUTOMATIC grant B delivers once; credit and cap counted once', async () => {
    const { fake, ns, env, kv, body, calls } = await setup({ payStatus: 500, payBody: { error: 'coinbase pay failed' } })
    await run(env)
    expect(calls.pay).toBe(1)
    expect((await counters(ns)).totalAtomic).toBe('2000000')
    corState.value = 'refused'
    const d = await decideSubsidyOutcome(env, body.grantId)
    expect(d).toMatchObject({ decision: 'released', outcomeRecorded: true })
    expect(fake.grants.get(body.grantId)!.state).toBe('revoked')
    // automatic: replace called with the stored signer answer, B committed, gate and record cleared
    const rep = fake.calls.filter((c) => c.path.endsWith('/vouchers/replace'))
    expect(rep).toHaveLength(1)
    const sr = rep[0].body.oldExecutionSignerResponse
    expect(JSON.parse(sr.body)).toMatchObject({ executionId: `${body.grantId}:1`, state: 'refused', signed: false })
    expect(sr.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(typeof rep[0].body.fetchedAt).toBe('string')
    const nc = fake.calls.find((c) => c.path.endsWith('/outcomes') && c.body.outcome === 'not_charged')!
    expect(nc.body.signerResponse.body).toBe(sr.body)
    const bId = fake.grants.get(body.grantId)!.replacedBy!
    const { readCoinbaseExecGate } = await import('../src/routes/coinbase-exec-gate')
    expect(await readCoinbaseExecGate(env, PL)).toBeNull()
    expect(rec(kv).status).toBe('payin_seen')
    // the next webhook (or the queued re-drive) settles with B:1 through the normal path
    calls.payBodies.length = 0
    vi.unstubAllGlobals()
    const calls2 = stub((await setupOrderFor(body)), '10.00')
    await run(env)
    expect(calls2.pay).toBe(1)
    expect(calls2.payBodies[0].subsidy_exec_token.payload.executionId).toBe(`${bId}:1`)
    expect(calls2.payBodies[0].subsidy_voucher.payload.replacesGrantId).toBe(body.grantId)
    // B settles with chain [A]: the full metadata voucher A
    expect(calls2.payBodies[0].subsidy_voucher_chain).toEqual([body.voucher])
    expect((await counters(ns)).totalAtomic).toBe('2000000')
    expect(fake.grants.get(bId)!.state).toBe('consumed')
    await run(env)
    expect(calls2.pay).toBe(1)
  })

  it.each([
    ['begin-settlement', '/settlements/begin'],
    ['record-outcome', '/outcomes'],
  ] as const)('rewards service unreachable at %s: nothing paid twice, nothing released, retried later', async (_n, step) => {
    const { fake, ns, env, calls, body } = await setup()
    fake.down.push({ match: step, times: 50 })
    await run(env)
    if (step === '/settlements/begin') {
      expect(calls.pay).toBe(0)
      expect((await counters(ns)).totalAtomic).toBe('0')
    } else {
      expect(calls.pay).toBe(1)
      expect((await grantOf(ns, body.grantId)).state).toBe('signed')
      expect((await grantOf(ns, body.grantId)).outcomeRecorded).toBeFalsy()
      // service back: the sweep records it exactly once
      fake.down.length = 0
      const r = await sweepHeldSubsidyReservations(env, { olderThanMs: 0, limit: 10, nowMs: Date.now() + 1000 })
      expect(r.listed).toBe(1)
      expect((await grantOf(ns, body.grantId)).outcomeRecorded).toBe(true)
      expect(fake.calls.filter((c) => c.path.endsWith('/outcomes'))).toHaveLength(1)
      expect((await sweepHeldSubsidyReservations(env, { olderThanMs: 0, limit: 10, nowMs: Date.now() + 1000 })).listed).toBe(0)
    }
  })

  it('marker present but voucher missing: refused, nothing paid, no rewards call', async () => {
    const fake = new FakeRewards()
    rewardsRoute.fake = fake
    const { env } = makeEnv('true', makeAtomicStoreMock(), true)
    const o = boundRozoOrder(ROZO_ID, PL, { destination: { amount: '8.30', chainId: '8453' }, metadata: { referralGiftCreditAtomic: '2000000' } })
    const calls = stub(o, '10.00')
    const res = await run(env)
    expect(calls.pay).toBe(0)
    expect(res.reason).toBe('referral subsidy refused: MARKER_WITHOUT_VOUCHER')
    expect(fake.calls).toHaveLength(0)
  })
})

// ── Decision 2: automatic, proof-gated re-drive of a replacement grant ──────

import { redriveReplacement, effectiveReferralVoucher } from '../src/routes/webhook'
import { readChain, readListed } from '../src/referral/subsidy-reservation'

describe('decision 2: replacement re-drive ($10.00 / $0.30 / $2.00 / $8.30)', () => {
  async function unknownFirstSend(cfgOver: Record<string, unknown> = {}) {
    setReferralExecTokenSource(null)
    const fake = new FakeRewards()
    fake.addOrder('or_d2', PL)
    rewardsRoute.fake = fake
    const ns = makeAtomicStoreMock()
    const { env, kv } = makeEnv('true', ns, true)
    ;(env as any).REFERRAL_SUBSIDY_CONFIG_JSON = subsidyConfig({ rewardsBaseUrl: FAKE_REWARDS_BASE, rewardsHmacKid: FAKE_KID, ...cfgOver })
    ;(env as any).REFERRAL_REWARDS_HMAC_KEY = FAKE_KEY
    const client = new RewardsClient(env as any, { fetch: fake.fetch as any })
    const issued: any = await client.issue({
      rewardsOrderId: 'or_d2', upstreamKind: 'coinbase_link', upstreamRef: PL, intentsOrderId: PL, funder: FUNDER,
      merchant: 'merchant_openrouter', payChainId: '8453', payToken: BASE_USDC.toLowerCase(),
    }, 'issue:or_d2:1')
    const body = issued.body
    const order = await setupOrderFor(body)
    let calls = stub(order, '10.00', 100_000_000n, 500, { error: 'coinbase pay failed' })
    await run(env)
    expect(calls.pay).toBe(1)
    const settleAgain = async () => {
      vi.unstubAllGlobals()
      calls = stub(order, '10.00')
      await run(env)
      return calls
    }
    return { fake, ns, env, kv, body, settleAgain, getCalls: () => calls }
  }
  const gate = async (env: any) => (await import('../src/routes/coinbase-exec-gate')).readCoinbaseExecGate(env, PL)

  it('A stays signing: no replace call, nothing cleared', async () => {
    const t = await unknownFirstSend()
    corState.value = 'signing'
    for (let i = 0; i < 3; i++) await sweepHeldSubsidyReservations(t.env, { olderThanMs: 0, limit: 10, nowMs: Date.now() + 1000 })
    expect(t.fake.calls.filter((c) => c.path.endsWith('/vouchers/replace'))).toHaveLength(0)
    expect(await gate(t.env)).not.toBeNull()
    expect(rec(t.kv).status).toBe('pay_invoice_unknown')
  })

  it('replace unreachable: nothing cleared, A stays released with proof; the sweep retries and then B delivers once', async () => {
    const t = await unknownFirstSend()
    corState.value = 'refused'
    t.fake.down.push({ match: '/vouchers/replace', times: 1 })
    await decideSubsidyOutcome(t.env, t.body.grantId)
    expect((await grantOf(t.ns, t.body.grantId)).state).toBe('released')
    expect(await gate(t.env)).not.toBeNull()
    expect(rec(t.kv).status).toBe('pay_invoice_unknown')
    expect((await readChain(t.env, PL)).chain).toHaveLength(0)
    await sweepHeldSubsidyReservations(t.env, { olderThanMs: 0, limit: 10, nowMs: Date.now() + 1000 })
    expect((await readChain(t.env, PL)).chain).toHaveLength(1)
    expect(await gate(t.env)).toBeNull()
    const c = await t.settleAgain()
    expect(c.pay).toBe(1)
    expect((await counters(t.ns)).totalAtomic).toBe('2000000')
  })

  it.each(['commit', 'gate', 'record', 'done'] as const)('crash after %s, then a sweep: exactly one payment with B', async (step) => {
    const t = await unknownFirstSend()
    corState.value = 'refused'
    // the decider's own re-drive is stopped by the crash; reproduce it explicitly with the crash point
    t.fake.down.push({ match: '/vouchers/replace', times: 1 })
    await decideSubsidyOutcome(t.env, t.body.grantId)
    await expect(redriveReplacement(t.env, t.body.grantId, { crashAfter: step })).rejects.toThrow('injected crash')
    await sweepHeldSubsidyReservations(t.env, { olderThanMs: 0, limit: 10, nowMs: Date.now() + 1000 })
    const { clear, chain } = await readChain(t.env, PL)
    expect(chain).toHaveLength(1)
    expect(clear!.status).toBe('done')
    expect(await gate(t.env)).toBeNull()
    const c = await t.settleAgain()
    expect(c.pay).toBe(1)
    await run(t.env)
    expect(c.pay).toBe(1)
    expect(t.fake.calls.filter((x) => x.path.endsWith('/vouchers/replace')).length).toBeGreaterThanOrEqual(1)
  })

  it('gate holder changed between commit and clear: not cleared, listed for a human', async () => {
    const t = await unknownFirstSend()
    corState.value = 'refused'
    t.fake.down.push({ match: '/vouchers/replace', times: 1 })
    await decideSubsidyOutcome(t.env, t.body.grantId)
    await expect(redriveReplacement(t.env, t.body.grantId, { crashAfter: 'commit' })).rejects.toThrow()
    // someone else takes the gate between commit and clear
    const eg = await import('../src/routes/coinbase-exec-gate')
    const held = await eg.readCoinbaseExecGate(t.env, PL)
    await eg.releaseCoinbaseExecGate(t.env, PL, held!.holder)
    await eg.acquireCoinbaseExecGate(t.env, PL, 'someone-else')
    const r = await redriveReplacement(t.env, t.body.grantId)
    expect(r.state).toBe('listed')
    expect((await eg.readCoinbaseExecGate(t.env, PL))!.holder).toBe('someone-else')
    expect(rec(t.kv).status).toBe('pay_invoice_unknown')
    const l = await readListed(t.env)
    expect(l.count).toBe(1)
    expect(l.orders[0]).toMatchObject({ intentsOrderId: PL, reason: 'GATE_HOLDER_CHANGED' })
  })

  it('replace answered with a stored refusal: listed at once with the code, nothing cleared, not retried', async () => {
    const t = await unknownFirstSend()
    corState.value = 'refused'
    t.fake.orders.get('or_d2')!.id = 'or_d2' // keep
    // the rewards side refuses (e.g. the order is unknown there)
    t.fake.orders.delete('or_d2')
    await decideSubsidyOutcome(t.env, t.body.grantId).catch(() => undefined)
    const l = await readListed(t.env)
    expect(l.count).toBe(1)
    expect(l.orders[0].reason).toMatch(/^REPLACE_REFUSED:/)
    expect(await gate(t.env)).not.toBeNull()
    expect(rec(t.kv).status).toBe('pay_invoice_unknown')
    const before = t.fake.calls.filter((c) => c.path.endsWith('/vouchers/replace')).length
    await sweepHeldSubsidyReservations(t.env, { olderThanMs: 0, limit: 10, nowMs: Date.now() + 1000 })
    expect(t.fake.calls.filter((c) => c.path.endsWith('/vouchers/replace')).length).toBe(before)
    expect((await readListed(t.env)).count).toBe(1)
  })

  it('replacement bound reached (maxReplacements 0 here): no replace call, held and listed with a counter', async () => {
    const t = await unknownFirstSend({ maxReplacements: 0 })
    corState.value = 'refused'
    await decideSubsidyOutcome(t.env, t.body.grantId)
    expect(t.fake.calls.filter((c) => c.path.endsWith('/vouchers/replace'))).toHaveLength(0)
    expect(await gate(t.env)).not.toBeNull()
    const l = await readListed(t.env)
    expect(l).toMatchObject({ count: 1, orders: [{ intentsOrderId: PL, reason: 'MAX_REPLACEMENTS' }] })
    // listing is not repeated by later sweeps
    await sweepHeldSubsidyReservations(t.env, { olderThanMs: 0, limit: 10, nowMs: Date.now() + 1000 })
    expect((await readListed(t.env)).count).toBe(1)
  })

  it('a chain that does not start at the metadata voucher, or an unproven link, is refused as effective voucher', async () => {
    const t = await unknownFirstSend()
    corState.value = 'refused'
    await decideSubsidyOutcome(t.env, t.body.grantId)
    const { chain } = await readChain(t.env, PL)
    expect(chain).toHaveLength(1)
    expect(await effectiveReferralVoucher(t.env, PL, { payload: { grantId: 'gr_not_the_metadata_one' } })).toBe('error')
    const ok = await effectiveReferralVoucher(t.env, PL, t.body.voucher)
    expect(ok && ok !== 'error' && (ok.voucher as any).payload.replacesGrantId).toBe(t.body.grantId)
  })
})

describe('decision 2 completeness', () => {
  it('finishReplacementClear has exactly one caller function (redriveReplacement); the exact gate clear is used only there', () => {
    const src = readFileSync(new URL('../src/routes/webhook.ts', import.meta.url), 'utf8')
    const callers = new Set<string>()
    let i = src.indexOf('finishReplacementClear(')
    while (i >= 0) {
      const fnStart = src.lastIndexOf('\nasync function ', i) > src.lastIndexOf('\nexport async function ', i) ? src.lastIndexOf('\nasync function ', i) : src.lastIndexOf('\nexport async function ', i)
      const name = src.slice(fnStart).match(/function (\w+)/)![1]
      if (name !== 'finishReplacementClear' || !src.slice(fnStart, i).includes('(')) callers.add(name)
      i = src.indexOf('finishReplacementClear(', i + 1)
    }
    callers.delete('finishReplacementClear')
    expect([...callers]).toEqual(['redriveReplacement'])
    const uses = src.split('releaseExactCoinbaseExecGate(').length - 1
    expect(uses).toBe(1)
  })
})

// ── Round 12 ──────────────────────────────────────────────────────────────

import { CELO_RETRY_PREFIX } from '../src/routes/celo-retry'

describe('round 12 P2-1: the clear ends only after a confirmed re-drive enqueue', () => {
  it('enqueue fails once: clear stays at record_reset; the sweep enqueues and B is paid exactly once', async () => {
    setReferralExecTokenSource(null)
    const fake = new FakeRewards()
    fake.addOrder('or_r12', PL)
    rewardsRoute.fake = fake
    const ns = makeAtomicStoreMock()
    const { env } = makeEnv('true', ns, true)
    ;(env as any).REFERRAL_SUBSIDY_CONFIG_JSON = subsidyConfig({ rewardsBaseUrl: FAKE_REWARDS_BASE, rewardsHmacKid: FAKE_KID })
    ;(env as any).REFERRAL_REWARDS_HMAC_KEY = FAKE_KEY
    const issued: any = await new RewardsClient(env as any, { fetch: fake.fetch as any }).issue({
      rewardsOrderId: 'or_r12', upstreamKind: 'coinbase_link', upstreamRef: PL, intentsOrderId: PL, funder: FUNDER,
      merchant: 'merchant_openrouter', payChainId: '8453', payToken: BASE_USDC.toLowerCase(),
    }, 'issue:or_r12:1')
    const order = await setupOrderFor(issued.body)
    stub(order, '10.00', 100_000_000n, 500, { error: 'coinbase pay failed' })
    await run(env)
    // make the re-drive enqueue fail (its CAS commit on the retry key) a few times
    let failures = 1
    const realGet = ns.get.bind(ns)
    ;(ns as any).get = (id: any) => {
      const st = realGet(id)
      return {
        ...st,
        fetch: async (u: any, init?: any) => {
          const req = u instanceof Request ? u : new Request(u, init)
          if (req.url.endsWith('/commit') && failures > 0) {
            const b = await req.clone().json().catch(() => null)
            if (b && typeof b.key === 'string' && b.key.startsWith(CELO_RETRY_PREFIX)) { failures--; return new Response('boom', { status: 500 }) }
          }
          return st.fetch(req)
        },
      }
    }
    corState.value = 'refused'
    await decideSubsidyOutcome(env, issued.body.grantId)
    expect((await readChain(env, PL)).clear!.status).toBe('record_reset')
    await sweepHeldSubsidyReservations(env, { olderThanMs: 0, limit: 10, nowMs: Date.now() + 1000 })
    expect((await readChain(env, PL)).clear!.status).toBe('done')
    vi.unstubAllGlobals()
    const calls = stub(order, '10.00')
    await run(env)
    await run(env)
    expect(calls.pay).toBe(1)
  })
})

describe('round 12 ruling: create-unknown after issue', () => {
  it.each([
    ['order exists carrying the voucher: record dropped, no abandon, not listed', 'found_with', 0, 0],
    ['definite not-found: abandon flow runs', 'missing', 1, 0],
    ['still unknown after 30 minutes: listed once', 'error', 0, 1],
  ] as const)('%s', async (_n, lookup, abandons, listed) => {
    const { recordReferralCreateUnknown, resolveReferralCreateUnknowns } = await import('../src/referral/create-hook')
    const fake = new FakeRewards()
    fake.addOrder('or_cu', PL)
    rewardsRoute.fake = fake
    const ns = makeAtomicStoreMock()
    const { env } = makeEnv('true', ns, true)
    ;(env as any).REFERRAL_SUBSIDY_CONFIG_JSON = subsidyConfig({ rewardsBaseUrl: FAKE_REWARDS_BASE, rewardsHmacKid: FAKE_KID })
    ;(env as any).REFERRAL_REWARDS_HMAC_KEY = FAKE_KEY
    const issued: any = await new RewardsClient(env as any, { fetch: fake.fetch as any }).issue({
      rewardsOrderId: 'or_cu', upstreamKind: 'coinbase_link', upstreamRef: PL, intentsOrderId: PL, funder: FUNDER,
      merchant: 'merchant_openrouter', payChainId: '8453', payToken: BASE_USDC.toLowerCase(),
    }, 'issue:or_cu:1')
    const grantId = issued.body.grantId
    await recordReferralCreateUnknown(env as any, grantId, PL, PL)
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: any) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.startsWith(FAKE_REWARDS_BASE)) return fake.fetch(input, init)
      if (url.includes('agentapi.rozo.ai/pay-invoice') && String(init?.body ?? '').includes('subsidy_cancel_or_read')) {
        const id = JSON.parse(String(init.body)).subsidy_cancel_or_read
        return Response.json({ executionId: id, state: 'fenced', fencedNow: true, signed: false })
      }
      if (url.includes('/payments/order/')) {
        if (lookup === 'found_with') return Response.json({ id: 'x', orderId: PL, metadata: { referralVoucher: issued.body.voucher } })
        if (lookup === 'missing') return new Response('{"error":{"code":"paymentNotFound","message":"Payment not found"}}', { status: 404 })
        return new Response('down', { status: 503 })
      }
      return new Response('{}', { status: 200 })
    }))
    // early: an unknown lookup is kept, not listed
    if (lookup === 'error') {
      expect((await resolveReferralCreateUnknowns(env, { limit: 10 })).kept).toBe(1)
      expect((await readListed(env)).count).toBe(0)
    }
    const r = await resolveReferralCreateUnknowns(env, { limit: 10, nowMs: Date.now() + 31 * 60_000 })
    expect(fake.calls.filter((c) => c.path.endsWith('/vouchers/abandon'))).toHaveLength(abandons)
    expect((await readListed(env)).count).toBe(listed)
    if (lookup === 'found_with') expect(r.dropped).toBe(1)
    // the record is gone: a second pass checks nothing
    expect((await resolveReferralCreateUnknowns(env, { limit: 10, nowMs: Date.now() + 61 * 60_000 })).checked).toBe(0)
  })
})

describe('round 12 P2-2: listings are paged, never unbounded', () => {
  it('more abandon-pending, listed and held entries than the limit: each call returns at most the limit; the held cursor reaches every grant', async () => {
    const { abandonPending, listAbandons, listForHuman, reserveReferralSubsidy, listHeldSubsidyGrants } = await import('../src/referral/subsidy-reservation')
    const ns = makeAtomicStoreMock()
    const env = { ATOMIC_STORE: ns } as any
    for (let i = 0; i < 7; i++) {
      await abandonPending(env, `ga${i}`, 'add', `io${i}`)
      await listForHuman(env, `io${i}`, 'X')
      await reserveReferralSubsidy(env, {
        grantId: `gh${i}`, executionId: `gh${i}:1`, amountAtomic: '1', dayUtc: '2026-12-16', binding: 'b', creditId: `c${i}`,
        intentsOrderId: `o${i}`, upstreamRef: `u${i}`, perOrderCapAtomic: '10', dailyCapAtomic: '100', totalCapAtomic: '100',
      })
    }
    expect((await listAbandons(env, 3)).grants).toHaveLength(3)
    const l = await readListed(env, { limit: 3 })
    expect(l.orders).toHaveLength(3)
    expect(l.next).not.toBeNull()
    expect((await readListed(env, { limit: 3, startAfter: l.next! })).orders).toHaveLength(3)
    const seen = new Set<string>()
    for (let i = 0; i < 4; i++) for (const g of await listHeldSubsidyGrants(env, { olderThanMs: 0, limit: 3, nowMs: Date.now() + 1000 })) seen.add(g.grantId)
    expect(seen.size).toBe(7)
  })
})

// ── Round 13 ──────────────────────────────────────────────────────────────

describe('round 13 P1: a pending record is finished only after the human listing is confirmed', () => {
  function failingListStore(ns: DurableObjectNamespace, failures: { n: number }) {
    const realGet = ns.get.bind(ns)
    ;(ns as any).get = (id: any) => {
      const st = realGet(id)
      return {
        ...st,
        fetch: async (u: any, init?: any) => {
          const req = u instanceof Request ? u : new Request(u, init)
          if (req.url.endsWith('/referral-subsidy/list') && failures.n > 0) { failures.n--; return new Response('boom', { status: 500 }) }
          return st.fetch(req)
        },
      }
    }
  }

  it('create-unknown, still unknown after 30 min, listing write fails: record kept; next pass lists and drops it', async () => {
    const { recordReferralCreateUnknown, resolveReferralCreateUnknowns } = await import('../src/referral/create-hook')
    const ns = makeAtomicStoreMock()
    const env = { ATOMIC_STORE: ns, ROZO_INTENTS_API_KEY: 'k' } as any
    await recordReferralCreateUnknown(env, 'gr_cu1', 'pl_cu1', 'pl_cu1')
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })))
    const failures = { n: 1 }
    failingListStore(ns, failures)
    const later = Date.now() + 31 * 60_000
    expect(await resolveReferralCreateUnknowns(env, { limit: 10, nowMs: later })).toMatchObject({ listed: 0, kept: 1 })
    expect((await readListed(env)).count).toBe(0)
    expect(await resolveReferralCreateUnknowns(env, { limit: 10, nowMs: later })).toMatchObject({ listed: 1 })
    expect((await readListed(env)).count).toBe(1)
    expect((await resolveReferralCreateUnknowns(env, { limit: 10, nowMs: later })).checked).toBe(0)
  })

  it('abandon refused (cash arrived), listing write fails: abandon stays pending; next sweep lists it', async () => {
    const { abandonReferralGrant } = await import('../src/referral/create-hook')
    const { listAbandons } = await import('../src/referral/subsidy-reservation')
    const fake = new FakeRewards()
    fake.addOrder('or_l1', PL)
    const ns = makeAtomicStoreMock()
    const env: any = {
      ATOMIC_STORE: ns, PAYINVOICE_ADMIN_SECRET: 'x', REFERRAL_REWARDS_HMAC_KEY: FAKE_KEY,
      REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig({ rewardsBaseUrl: FAKE_REWARDS_BASE, rewardsHmacKid: FAKE_KID }),
    }
    const iss: any = await new RewardsClient(env, { fetch: fake.fetch as any }).issue({
      rewardsOrderId: 'or_l1', upstreamKind: 'coinbase_link', upstreamRef: PL, intentsOrderId: PL, funder: FUNDER,
      merchant: 'merchant_openrouter', payChainId: '8453', payToken: BASE_USDC.toLowerCase(),
    }, 'issue:or_l1:1')
    fake.orders.get('or_l1')!.arrivals.add('cash')
    fake.orders.get('or_l1')!.received = 1n
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: any) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.startsWith(FAKE_REWARDS_BASE)) return fake.fetch(input, init)
      const id = JSON.parse(String(init?.body ?? '{}')).subsidy_cancel_or_read
      return Response.json({ executionId: id, state: 'fenced', fencedNow: true, signed: false })
    }))
    failingListStore(ns, { n: 1 })
    expect(await abandonReferralGrant(env, iss.body.grantId, PL)).toBe('pending')
    expect((await listAbandons(env, 10)).grants.map((g) => g.grantId)).toEqual([iss.body.grantId])
    expect((await readListed(env)).count).toBe(0)
    expect(await abandonReferralGrant(env, iss.body.grantId, PL)).toBe('listed')
    expect((await readListed(env)).count).toBe(1)
    expect((await listAbandons(env, 10)).grants).toHaveLength(0)
  })
})

describe('round 13 P2: rotating cursors and the scan budget', () => {
  it('abandon-pending and create-unknown listings rotate: every entry is reached even when the first ones stay stuck', async () => {
    const { abandonPending, listAbandons, createUnknown, listCreateUnknown } = await import('../src/referral/subsidy-reservation')
    const ns = makeAtomicStoreMock()
    const env = { ATOMIC_STORE: ns } as any
    for (let i = 0; i < 7; i++) {
      await abandonPending(env, `ga${i}`, 'add', `io${i}`)
      await createUnknown(env, { grantId: `gc${i}`, intentsOrderId: `io${i}`, op: 'add' })
    }
    const a = new Set<string>(), c = new Set<string>()
    for (let i = 0; i < 3; i++) {
      for (const g of (await listAbandons(env, 3)).grants) a.add(g.grantId)
      for (const g of (await listCreateUnknown(env, 3)).items) c.add(g.grantId)
    }
    expect(a.size).toBe(7)
    expect(c.size).toBe(7)
  })

  it('pagedList: hitting the scan budget keeps next (no wrap); only an exhausted prefix returns next = null', async () => {
    const { pagedList, listWithStoredCursor } = await import('../src/referral/subsidy-reservation')
    const m = new Map<string, unknown>()
    for (let i = 0; i < 20; i++) m.set(`p:${String(i).padStart(2, '0')}`, { v: i })
    const storage: any = {
      list: async ({ prefix, limit, startAfter }: any) => {
        const out = new Map()
        for (const k of [...m.keys()].sort()) {
          if (!k.startsWith(prefix) || (startAfter !== undefined && k <= startAfter)) continue
          out.set(k, m.get(k)); if (out.size >= limit) break
        }
        return out
      },
      get: async (k: string) => m.get(k), put: async (k: string, v: unknown) => void m.set(k, v),
    }
    // keep nothing, budget 2 pages of 5: stops at p:09 with next set, items empty
    const r = await pagedList<any>(storage, 'p:', { limit: 5, pageSize: 5, maxPages: 2, keep: () => false })
    expect(r.items).toHaveLength(0)
    expect(r.next).toBe('p:09')
    const all = await pagedList<any>(storage, 'p:', { limit: 50, pageSize: 5, maxPages: 50 })
    expect(all.items).toHaveLength(20)
    expect(all.next).toBeNull()
    // the stored-cursor listing resumes after a budget stop instead of wrapping
    const keepOdd = (_k: string, v: any) => v.v % 2 === 1
    const first = await listWithStoredCursor<any>(storage, 'p:', 'cur', 3, keepOdd)
    expect(first.map(([k]) => k)).toEqual(['p:01', 'p:03', 'p:05'])
    const second = await listWithStoredCursor<any>(storage, 'p:', 'cur', 3, keepOdd)
    expect(second.map(([k]) => k)).toEqual(['p:07', 'p:09', 'p:11'])
  })
})

describe('subsidy_voucher_chain through the settle path', () => {
  it('grant C settles with chain [A, B] after two proven replacements', async () => {
    setReferralExecTokenSource(null)
    const fake = new FakeRewards()
    fake.addOrder('or_ch', PL)
    rewardsRoute.fake = fake
    const ns = makeAtomicStoreMock()
    const { env } = makeEnv('true', ns, true)
    ;(env as any).REFERRAL_SUBSIDY_CONFIG_JSON = subsidyConfig({ rewardsBaseUrl: FAKE_REWARDS_BASE, rewardsHmacKid: FAKE_KID })
    ;(env as any).REFERRAL_REWARDS_HMAC_KEY = FAKE_KEY
    const iss: any = await new RewardsClient(env as any, { fetch: fake.fetch as any }).issue({
      rewardsOrderId: 'or_ch', upstreamKind: 'coinbase_link', upstreamRef: PL, intentsOrderId: PL, funder: FUNDER,
      merchant: 'merchant_openrouter', payChainId: '8453', payToken: BASE_USDC.toLowerCase(),
    }, 'issue:or_ch:1')
    const A = iss.body
    const order = await setupOrderFor(A)
    // A: unknown, then proven refused => B
    let calls = stub(order, '10.00', 100_000_000n, 500, { error: 'coinbase pay failed' })
    await run(env)
    corState.value = 'refused'
    await decideSubsidyOutcome(env, A.grantId)
    const B = fake.grants.get(A.grantId)!.replacedBy!
    // B: unknown too, then proven refused => C
    vi.unstubAllGlobals()
    calls = stub(order, '10.00', 100_000_000n, 500, { error: 'coinbase pay failed' })
    await run(env)
    expect(calls.pay).toBe(1)
    expect(calls.payBodies[0].subsidy_voucher_chain).toEqual([A.voucher])
    const bVoucher = calls.payBodies[0].subsidy_voucher
    expect(bVoucher.payload.grantId).toBe(B)
    await decideSubsidyOutcome(env, B)
    const Cg = fake.grants.get(B)!.replacedBy!
    expect(Cg).toBeTruthy()
    vi.unstubAllGlobals()
    calls = stub(order, '10.00')
    await run(env)
    expect(calls.pay).toBe(1)
    expect(calls.payBodies[0].subsidy_voucher.payload.grantId).toBe(Cg)
    expect(calls.payBodies[0].subsidy_voucher_chain).toEqual([A.voucher, bVoucher])
    expect((await counters(ns)).totalAtomic).toBe('2000000')
  })
})

describe('replacement checks match the signer chain table (e8f556b)', () => {
  async function toReplace(mutate: (fake: FakeRewards, grantId: string) => void) {
    setReferralExecTokenSource(null)
    const fake = new FakeRewards()
    fake.addOrder('or_inv', PL)
    rewardsRoute.fake = fake
    const ns = makeAtomicStoreMock()
    const { env, kv } = makeEnv('true', ns, true)
    ;(env as any).REFERRAL_SUBSIDY_CONFIG_JSON = subsidyConfig({ rewardsBaseUrl: FAKE_REWARDS_BASE, rewardsHmacKid: FAKE_KID })
    ;(env as any).REFERRAL_REWARDS_HMAC_KEY = FAKE_KEY
    const iss: any = await new RewardsClient(env as any, { fetch: fake.fetch as any }).issue({
      rewardsOrderId: 'or_inv', upstreamKind: 'coinbase_link', upstreamRef: PL, intentsOrderId: PL, funder: FUNDER,
      merchant: 'merchant_openrouter', payChainId: '8453', payToken: BASE_USDC.toLowerCase(),
    }, 'issue:or_inv:1')
    stub(await setupOrderFor(iss.body), '10.00', 100_000_000n, 500, { error: 'coinbase pay failed' })
    await run(env)
    mutate(fake, iss.body.grantId)
    corState.value = 'refused'
    await decideSubsidyOutcome(env, iss.body.grantId)
    return { env, kv }
  }
  it('a reissue answered with a different invoice is listed for a human; nothing cleared', async () => {
    const { env, kv } = await toReplace((fake, g) => { const gr = fake.grants.get(g)!; gr.mapping = { ...gr.mapping, upstreamRef: 'pl_otherInvoice' } })
    const l = await readListed(env)
    expect(l.orders[0]).toMatchObject({ intentsOrderId: PL, reason: 'REPLACEMENT_INVALID:UPSTREAM_REF_CHANGED' })
    expect(rec(kv).status).toBe('pay_invoice_unknown')
    expect((await readChain(env, PL)).chain).toHaveLength(0)
  })
  it('a replacement whose fee differs from A (rule 5 invariant) is listed; nothing cleared', async () => {
    const { env } = await toReplace((fake) => { fake.orders.get('or_inv')!.fee = 400_000n })
    expect((await readListed(env)).orders[0].reason).toBe('REPLACEMENT_INVALID:INVARIANT:feeAtomic')
    expect((await readChain(env, PL)).chain).toHaveLength(0)
  })
})

// ── Round 16 ──────────────────────────────────────────────────────────────

describe('round 16 P1-1: begin key follows the arrivals snapshot ($10.00 / $0.30 / $2.00)', () => {
  it('begin with $8.29 refused (stored); after a top-up to $8.30 the new snapshot gets a new key and a token', async () => {
    const { rewardsBeginSource } = await import('../src/referral/subsidy-gate')
    const fake = new FakeRewards()
    fake.addOrder('or_up', PL)
    const env: any = { REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig({ rewardsBaseUrl: FAKE_REWARDS_BASE, rewardsHmacKid: FAKE_KID }), REFERRAL_REWARDS_HMAC_KEY: FAKE_KEY }
    const iss: any = await new RewardsClient(env, { fetch: fake.fetch as any }).issue({
      rewardsOrderId: 'or_up', upstreamKind: 'coinbase_link', upstreamRef: PL, intentsOrderId: PL, funder: FUNDER,
      merchant: 'merchant_openrouter', payChainId: '8453', payToken: BASE_USDC.toLowerCase(),
    }, 'issue:or_up:1')
    const src = rewardsBeginSource(env, fake.fetch as any)
    const req = (arrivals: any[]) => ({ grantId: iss.body.grantId, executionId: `${iss.body.grantId}:1`, funder: FUNDER, maxAtomic: '10000000', rewardsOrderId: 'or_up', arrivals })
    const a0 = { chain: '8453', token: BASE_USDC.toLowerCase(), txHash: '0x' + 'a'.repeat(64), logIndex: 0, amountAtomic: '8290000', funder: FUNDER }
    expect(await src(req([a0]))).toBeNull()
    expect(await src(req([a0]))).toBeNull() // identical retry: same key, stored refusal replayed
    const a1 = { ...a0, txHash: '0x' + 'c'.repeat(64), amountAtomic: '10000' }
    const tok: any = await src(req([a0, a1]))
    expect(tok?.payload?.executionId).toBe(`${iss.body.grantId}:1`)
    const begins = fake.calls.filter((c) => c.path.endsWith('/settlements/begin'))
    expect(begins).toHaveLength(3)
    expect(begins[1].body).toEqual(begins[0].body) // identical retry (answered from the stored key)
    expect(begins[2].body.arrivals).toHaveLength(2) // new snapshot, new key, no IDEMPOTENCY_CONFLICT
    expect(fake.idem.size).toBe(2 + 1) // issue + two begin keys
  })

  it('settle path: a stored begin refusal, then new arrivals after a top-up: the invoice is paid exactly once', async () => {
    setReferralExecTokenSource(null)
    const fake = new FakeRewards()
    fake.addOrder('or_up2', PL)
    fake.underpaidBy = 1n
    rewardsRoute.fake = fake
    const ns = makeAtomicStoreMock()
    const { env } = makeEnv('true', ns, true)
    ;(env as any).REFERRAL_SUBSIDY_CONFIG_JSON = subsidyConfig({ rewardsBaseUrl: FAKE_REWARDS_BASE, rewardsHmacKid: FAKE_KID })
    ;(env as any).REFERRAL_REWARDS_HMAC_KEY = FAKE_KEY
    const iss: any = await new RewardsClient(env as any, { fetch: fake.fetch as any }).issue({
      rewardsOrderId: 'or_up2', upstreamKind: 'coinbase_link', upstreamRef: PL, intentsOrderId: PL, funder: FUNDER,
      merchant: 'merchant_openrouter', payChainId: '8453', payToken: BASE_USDC.toLowerCase(),
    }, 'issue:or_up2:1')
    const order = await setupOrderFor(iss.body)
    let calls = stub(order, '10.00')
    await run(env)
    expect(calls.pay).toBe(0) // no token: begin refused, held
    // the top-up landed: intents now reports the top-up transaction
    const topped = { ...order, destination: { ...(order as any).destination, txHash: '0x' + 'd'.repeat(64) } }
    vi.unstubAllGlobals()
    calls = stub(topped, '10.00')
    await run(env)
    await run(env)
    expect(calls.pay).toBe(1)
  })
})

describe('round 16 P1-2: 409 IN_PROGRESS is retryable, never listed or finished', () => {
  it('replace answered IN_PROGRESS: nothing listed, nothing cleared; the sweep retries and B delivers', async () => {
    setReferralExecTokenSource(null)
    const fake = new FakeRewards()
    fake.addOrder('or_ip', PL)
    rewardsRoute.fake = fake
    const ns = makeAtomicStoreMock()
    const { env } = makeEnv('true', ns, true)
    ;(env as any).REFERRAL_SUBSIDY_CONFIG_JSON = subsidyConfig({ rewardsBaseUrl: FAKE_REWARDS_BASE, rewardsHmacKid: FAKE_KID })
    ;(env as any).REFERRAL_REWARDS_HMAC_KEY = FAKE_KEY
    const iss: any = await new RewardsClient(env as any, { fetch: fake.fetch as any }).issue({
      rewardsOrderId: 'or_ip', upstreamKind: 'coinbase_link', upstreamRef: PL, intentsOrderId: PL, funder: FUNDER,
      merchant: 'merchant_openrouter', payChainId: '8453', payToken: BASE_USDC.toLowerCase(),
    }, 'issue:or_ip:1')
    const order = await setupOrderFor(iss.body)
    stub(order, '10.00', 100_000_000n, 500, { error: 'coinbase pay failed' })
    await run(env)
    fake.inProgress.push({ match: '/vouchers/replace', times: 1 })
    corState.value = 'refused'
    await decideSubsidyOutcome(env, iss.body.grantId)
    expect((await readListed(env)).count).toBe(0)
    expect((await readChain(env, PL)).chain).toHaveLength(0)
    await sweepHeldSubsidyReservations(env, { olderThanMs: 0, limit: 10, nowMs: Date.now() + 1000 })
    expect((await readChain(env, PL)).chain).toHaveLength(1)
    vi.unstubAllGlobals()
    const calls = stub(order, '10.00')
    await run(env)
    expect(calls.pay).toBe(1)
    expect((await readListed(env)).count).toBe(0)
  })

  it('abandon answered IN_PROGRESS: stays pending (not listed); retry completes', async () => {
    const { abandonReferralGrant } = await import('../src/referral/create-hook')
    const { listAbandons } = await import('../src/referral/subsidy-reservation')
    const fake = new FakeRewards()
    fake.addOrder('or_ipa', PL)
    const ns = makeAtomicStoreMock()
    const env: any = { ATOMIC_STORE: ns, REFERRAL_REWARDS_HMAC_KEY: FAKE_KEY, PAYINVOICE_ADMIN_SECRET: 'x', REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig({ rewardsBaseUrl: FAKE_REWARDS_BASE, rewardsHmacKid: FAKE_KID }) }
    const iss: any = await new RewardsClient(env, { fetch: fake.fetch as any }).issue({
      rewardsOrderId: 'or_ipa', upstreamKind: 'coinbase_link', upstreamRef: PL, intentsOrderId: PL, funder: FUNDER,
      merchant: 'merchant_openrouter', payChainId: '8453', payToken: BASE_USDC.toLowerCase(),
    }, 'issue:or_ipa:1')
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: any) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.startsWith(FAKE_REWARDS_BASE)) return fake.fetch(input, init)
      const id = JSON.parse(String(init?.body ?? '{}')).subsidy_cancel_or_read
      return Response.json({ executionId: id, state: 'fenced', fencedNow: true, signed: false })
    }))
    fake.inProgress.push({ match: '/vouchers/abandon', times: 1 })
    expect(await abandonReferralGrant(env, iss.body.grantId, PL)).toBe('pending')
    expect((await readListed(env)).count).toBe(0)
    expect((await listAbandons(env, 10)).grants).toHaveLength(1)
    expect(await abandonReferralGrant(env, iss.body.grantId, PL)).toBe('abandoned')
    expect(fake.grants.get(iss.body.grantId)!.state).toBe('revoked')
  })
})

describe('ruling: 401 UNAUTHENTICATED is retryable but listed after 30 minutes', () => {
  async function setup401() {
    const { setReferralClockForTests } = await import('../src/referral/rewards-client')
    const fake = new FakeRewards()
    fake.addOrder('or_401', PL)
    const ns = makeAtomicStoreMock()
    const env: any = { ATOMIC_STORE: ns, PAYINVOICE_ADMIN_SECRET: 'x', REFERRAL_REWARDS_HMAC_KEY: FAKE_KEY, REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig({ rewardsBaseUrl: FAKE_REWARDS_BASE, rewardsHmacKid: FAKE_KID }) }
    const iss: any = await new RewardsClient(env, { fetch: fake.fetch as any }).issue({
      rewardsOrderId: 'or_401', upstreamKind: 'coinbase_link', upstreamRef: PL, intentsOrderId: PL, funder: FUNDER,
      merchant: 'merchant_openrouter', payChainId: '8453', payToken: BASE_USDC.toLowerCase(),
    }, 'issue:or_401:1')
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: any) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.startsWith(FAKE_REWARDS_BASE)) return fake.fetch(input, init)
      const id = JSON.parse(String(init?.body ?? '{}')).subsidy_cancel_or_read
      return Response.json({ executionId: id, state: 'fenced', fencedNow: true, signed: false })
    }))
    let now = Date.now()
    setReferralClockForTests(() => now)
    return { fake, env, grantId: iss.body.grantId, advance: (ms: number) => { now += ms }, reset: () => setReferralClockForTests(null) }
  }

  it('401 then success within 30 minutes: never listed', async () => {
    const { abandonReferralGrant } = await import('../src/referral/create-hook')
    const t = await setup401()
    const keys = t.fake.keys
    t.fake.keys = {} // every call answers 401 NO_KEYS
    expect(await abandonReferralGrant(t.env, t.grantId, PL)).toBe('pending')
    t.advance(10 * 60_000)
    expect(await abandonReferralGrant(t.env, t.grantId, PL)).toBe('pending')
    t.fake.keys = keys
    t.advance(10 * 60_000)
    expect(await abandonReferralGrant(t.env, t.grantId, PL)).toBe('abandoned')
    expect((await readListed(t.env)).count).toBe(0)
    t.reset()
  })

  it('401 for 30 minutes: listed once and still retried; then succeeds and completes; the sweep counts and logs 401s', async () => {
    const { abandonReferralGrant } = await import('../src/referral/create-hook')
    const { listAbandons } = await import('../src/referral/subsidy-reservation')
    const t = await setup401()
    const keys = t.fake.keys
    t.fake.keys = {}
    expect(await abandonReferralGrant(t.env, t.grantId, PL)).toBe('pending')
    t.advance(31 * 60_000)
    expect(await abandonReferralGrant(t.env, t.grantId, PL)).toBe('pending')
    let l = await readListed(t.env)
    expect(l.count).toBe(1)
    expect(l.orders[0]).toMatchObject({ intentsOrderId: PL, reason: 'REWARDS_UNAUTHENTICATED' })
    expect((await listAbandons(t.env, 10)).grants.map((g) => g.grantId)).toEqual([t.grantId]) // not dropped
    // still retried by the sweep, still 401: not listed again; the sweep reports and logs the 401s
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    t.advance(10 * 60_000)
    const r = await sweepHeldSubsidyReservations(t.env, { olderThanMs: 0, limit: 10, nowMs: Date.now() + 1000 })
    expect(r.unauthenticated).toBe(1)
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((x) => x.includes('referral_rewards_unauthenticated'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toContain(FAKE_KEY)
    expect((await readListed(t.env)).count).toBe(1)
    // keys fixed: the next retry completes and the record is finished
    t.fake.keys = keys
    expect(await abandonReferralGrant(t.env, t.grantId, PL)).toBe('abandoned')
    expect((await listAbandons(t.env, 10)).grants).toHaveLength(0)
    l = await readListed(t.env)
    expect(l.count).toBe(1)
    t.reset()
  })
})
