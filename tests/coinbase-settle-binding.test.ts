/**
 * Coinbase settle path hardening (webhook.ts settleCoinbaseEvent):
 *   A. order binding: re-read the Rozo order and the Coinbase invoice before
 *      pay-invoice; refuse on mismatch.
 *   B. daily spend ledger ('coinbase' ledger of reserveDailySpend).
 *   C. fast capture confirmation + delivered ack after pay-invoice.
 *   D. constant-time secret comparison helper.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import {
  FAST_CONFIRM_OFFSETS_MS,
  fastConfirmAfterPay,
  handleRozoWebhook,
  type FulfillmentRecord,
} from '../src/routes/webhook'
import { readDailySpentAtomic, reserveDailySpend } from '../src/routes/stripe-fulfillment'
import { readCoinbaseExecGate } from '../src/routes/coinbase-exec-gate'
import { casRead } from '../src/routes/stripe-atomic'
import { sweepCeloRetries } from '../src/routes/celo-retry-run'
import { timingSafeEqualStr } from '../src/utils/timing-safe'
import type { Env } from '../src/index'
import { FUNDER_COINBASE_ORDER_CAP_USD, ORDER_CAP_USD } from '../src/routes/native-sources'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import { boundCoinbaseLink, boundRozoOrder } from './helpers/coinbase-binding'

const WEBHOOK_SECRET = 'test-webhook-secret'
const PL = 'pl_testBinding1'
const ROZO_ID = '22222222-3333-4444-5555-666666666666'
const KEY = `invoice-fulfillment:${PL}`

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message))
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function signed(evt: unknown): Promise<Request> {
  const body = JSON.stringify(evt)
  const ts = Date.now().toString()
  const sig = await hmacSha256Hex(WEBHOOK_SECRET, `${ts}.${body}`)
  return new Request('https://apiserver.mpprouter.dev/v1/services/rozo-agent-api/webhook', {
    method: 'POST',
    headers: { 'x-rozo-timestamp': ts, 'x-rozo-signature': `sha256=${sig}`, 'content-type': 'application/json' },
    body,
  })
}

function makeKv() {
  const store = new Map<string, string>()
  return {
    _store: store,
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
    list: async () => ({ keys: [], list_complete: true, cursor: undefined }),
  }
}

function makeEnv(overrides: Record<string, unknown> = {}) {
  const kv = makeKv()
  const env = {
    MPP_STORE: kv,
    ATOMIC_STORE: makeAtomicStoreMock(),
    ROZO_WEBHOOK_SECRET: WEBHOOK_SECRET,
    PAYINVOICE_ADMIN_SECRET: 'test-admin-secret',
    BASE_RPC_URL: 'https://rpc.test/primary',
    DINGTALK_ACCESS_TOKEN: 'dt-test-token',
    ROZO_INTENTS_API_KEY: 'test-rozo-key',
    ROZO_DELIVERED_REPORT_ENABLED: 'true',
    ...overrides,
  }
  return { env: env as unknown as Env, kv }
}

const CAPTURED = {
  success: true,
  coinbase: { protocolVersion: 'v1', captured: true, link: { usageCount: 1, maxUsage: 1 } },
}
const PENDING = {
  success: false,
  coinbase: { protocolVersion: 'v3', captured: false, session: { status: 'PAYMENT_SESSION_STATUS_CAPTURE_PENDING' } },
}

interface Up {
  order: Record<string, unknown> | null
  coinbase: Record<string, unknown> | null
  payStatus: number
  payBody: unknown
  balanceAtomic: bigint
  delivered: number[] // successive /delivered statuses; last one repeats
}

function stub(cfg: Partial<Up> = {}) {
  const up: Up = {
    order: boundRozoOrder(ROZO_ID, PL),
    coinbase: boundCoinbaseLink(PL),
    payStatus: 200,
    payBody: CAPTURED,
    balanceAtomic: 100_000_000n,
    delivered: [200],
    ...cfg,
  }
  const calls = { pay: 0, coinbase: 0, orderGet: 0, delivered: 0, dingtalk: [] as string[] }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('oapi.dingtalk.com')) {
        calls.dingtalk.push(JSON.parse(String(init?.body)).text.content)
        return Response.json({ errcode: 0 })
      }
      if (url.includes('agentapi.rozo.ai/pay-invoice')) {
        calls.pay++
        return new Response(JSON.stringify(up.payBody), { status: up.payStatus })
      }
      if (url.includes('payments.coinbase.com/next-api/')) {
        calls.coinbase++
        return up.coinbase ? Response.json(up.coinbase) : new Response('down', { status: 500 })
      }
      if (url.includes('intentapiv4.rozo.ai') && url.endsWith('/delivered')) {
        const status = up.delivered[Math.min(calls.delivered, up.delivered.length - 1)]
        calls.delivered++
        return new Response('{}', { status })
      }
      if (url.includes('intentapiv4.rozo.ai')) {
        calls.orderGet++
        return up.order ? Response.json(up.order) : new Response('nf', { status: 404 })
      }
      return Response.json({ jsonrpc: '2.0', id: 1, result: '0x' + up.balanceAtomic.toString(16) })
    }),
  )
  return { up, calls }
}

let seq = 0
function event(type = 'payment_payout_completed', data: Record<string, unknown> = {}) {
  return {
    event_id: `evt-binding-${++seq}`,
    type,
    timestamp: new Date().toISOString(),
    data: {
      id: ROZO_ID,
      appId: 'merchant_openrouter',
      orderId: PL,
      status: 'payment_payout_completed',
      source: { amount: '1.00', chainId: '8453', txHash: null },
      destination: { amount: '1.00', chainId: '8453', txHash: '0xdeadbeef' },
      ...data,
    },
  }
}

// Runs the webhook with setTimeout faked so the binding retry backoff
// (BINDING_RETRY_DELAYS_MS) does not slow the suite down.
async function handleFast(req: Request, env: Env): Promise<Response> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    return await drive(handleRozoWebhook(req, env))
  } finally {
    vi.useRealTimers()
  }
}

// Advances faked timers until `p` settles (the handler awaits real crypto and
// fetch stubs between timers, so a single runAllTimers is not enough).
// The loop is bounded by real wall-clock time, not an iteration count: real
// WebCrypto work runs off the event loop and can take an unpredictable number
// of macrotask turns on a loaded CI runner. An iteration cap that expired
// early left `p` waiting on a faked timer nobody advanced (5 s test timeout).
async function drive<T>(p: Promise<T>): Promise<T> {
  let done = false
  p.then(() => (done = true), () => (done = true))
  const deadline = Date.now() + 4_000
  while (!done && Date.now() < deadline) {
    await new Promise((r) => setImmediate(r))
    await vi.advanceTimersByTimeAsync(1_000)
  }
  return p
}

// Yields macrotask turns until `cond` holds or a real-time deadline passes
// (Date is not faked here; only setTimeout/clearTimeout are).
async function until(cond: () => boolean, ms = 4_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!cond() && Date.now() < deadline) await new Promise((r) => setImmediate(r))
}

function rec(kv: ReturnType<typeof makeKv>): FulfillmentRecord {
  return JSON.parse(kv._store.get(KEY)!)
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// ── A. order binding ────────────────────────────────────────────────────────

describe('Coinbase settle: order binding', () => {
  it('a paid order bound to the link pays once, using the Coinbase amount', async () => {
    const { calls } = stub({ coinbase: boundCoinbaseLink(PL, '0.99') })
    const { env, kv } = makeEnv()
    // The webhook amount is not what gets paid; the Coinbase invoice is.
    await handleRozoWebhook(await signed(event('payment_payout_completed', { destination: { amount: '0.01' } })), env)
    expect(calls.orderGet).toBeGreaterThanOrEqual(1)
    expect(calls.pay).toBe(1)
    const r = rec(kv)
    expect(r.status).toBe('paid')
    expect(r.invoiceAmountAtomic).toBe('990000')
  })

  it('a __retry2 sibling order binds to its base link', async () => {
    const { calls } = stub({ order: boundRozoOrder(ROZO_ID, `${PL}__retry2`) })
    const { env, kv } = makeEnv()
    await handleRozoWebhook(await signed(event('payment_payout_completed', { orderId: `${PL}__retry2` })), env)
    expect(calls.pay).toBe(1)
    expect(rec(kv).status).toBe('paid')
  })

  const refusals: Array<[string, Partial<Up>, Record<string, unknown>, RegExp]> = [
    ['order for another link', { order: boundRozoOrder(ROZO_ID, 'pl_someoneElse') }, {}, /different invoice/],
    ['order on another app', { order: boundRozoOrder(ROZO_ID, PL, { appId: 'rozoDemo' }) }, {}, /appId rozoDemo/],
    ['webhook on another app', {}, { appId: 'wallet_rozopay' }, /webhook appId wallet_rozopay/],
    ['order not paid on a payout event', { order: boundRozoOrder(ROZO_ID, PL, { status: 'payment_unpaid' }) }, {}, /not paid/],
    ['order expired', { order: boundRozoOrder(ROZO_ID, PL, { status: 'payment_expired' }) }, {}, /payment_expired/],
    [
      'Coinbase invoice above the order destination',
      { coinbase: boundCoinbaseLink(PL, '3500.00'), order: boundRozoOrder(ROZO_ID, PL, { destination: { amount: '1.00' } }) },
      {},
      /exceeds Rozo order destination/,
    ],
  ]

  for (const [name, up, data, reason] of refusals) {
    it(`refuses (terminal, alert, no pay): ${name}`, async () => {
      const { calls } = stub(up)
      const { env, kv } = makeEnv()
      const res = await handleRozoWebhook(await signed(event('payment_payout_completed', data)), env)
      const body = (await res.json()) as any
      expect(calls.pay).toBe(0)
      expect(body.status).toBe('order_binding_failed')
      expect(body.reason).toMatch(reason)
      const r = rec(kv)
      expect(r.status).toBe('order_binding_failed')
      expect(r.failureReason).toMatch(reason)
      expect(r.events.some((e) => e.kind === 'order_binding_failed')).toBe(true)
      expect(calls.dingtalk).toHaveLength(1)
      expect(calls.dingtalk[0]).toContain('Rozo order does not match the invoice')
      // Never reaches the exec gate, and a replay stays refused.
      expect(await readCoinbaseExecGate(env, PL)).toBeNull()
      await handleRozoWebhook(await signed(event('payment_payout_completed', data)), env)
      expect(calls.pay).toBe(0)
    })
  }

  it('the exact destination amount is accepted (no tolerance either way)', async () => {
    const { calls } = stub({
      coinbase: boundCoinbaseLink(PL, '10.00'),
      order: boundRozoOrder(ROZO_ID, PL, { destination: { amount: '10.000000' } }),
    })
    const { env } = makeEnv()
    await handleRozoWebhook(await signed(event()), env)
    expect(calls.pay).toBe(1)
  })

  const deferrals: Array<[string, Partial<Up>, string, RegExp]> = [
    ['Rozo order unreadable', { order: null }, 'payment_payout_completed', /unreadable/],
    ['Coinbase unreadable', { coinbase: null }, 'payment_payout_completed', /Coinbase invoice amount unreadable/],
    ['order still unpaid on a payin event', { order: boundRozoOrder(ROZO_ID, PL, { status: 'payment_unpaid' }) }, 'payment_payin_completed', /not paid yet/],
  ]
  for (const [name, up, type, reason] of deferrals) {
    it(`defers without paying (not terminal): ${name}`, async () => {
      const { calls } = stub(up)
      const { env, kv } = makeEnv()
      const evt = event(type)
      const res = await handleFast(await signed(evt), env)
      const body = (await res.json()) as any
      expect(calls.pay).toBe(0)
      expect(body.deferred).toBe('order_binding_unverified')
      // Retried in-process (3 attempts) before deferring.
      expect(calls.orderGet).toBe(3)
      // The dedup marker is released, so a resend of the same event reruns.
      expect(kv._store.has(`webhook-event:${evt.event_id}`)).toBe(false)
      expect(body.reason).toMatch(reason)
      expect(rec(kv).status).toBe('payin_seen')
      expect(calls.dingtalk).toHaveLength(0)
    })
  }

  it('a transient read failure is retried in-process and then pays', async () => {
    const { up, calls } = stub({ order: null })
    const { env, kv } = makeEnv()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const p = handleRozoWebhook(await signed(event()), env)
      await until(() => calls.orderGet >= 1)
      expect(calls.orderGet).toBe(1)
      up.order = boundRozoOrder(ROZO_ID, PL)
      await drive(p)
    } finally {
      vi.useRealTimers()
    }
    expect(calls.pay).toBe(1)
    expect(rec(kv).status).toBe('paid')
  })

  it('a resent payout event after a deferral is processed again and pays', async () => {
    const { up, calls } = stub({ order: null })
    const { env, kv } = makeEnv()
    const evt = event()
    await handleFast(await signed(evt), env)
    expect(calls.pay).toBe(0)
    up.order = boundRozoOrder(ROZO_ID, PL)
    const res = await handleRozoWebhook(await signed(evt), env)
    expect(((await res.json()) as any).dedup).toBeUndefined()
    expect(calls.pay).toBe(1)
    expect(rec(kv).status).toBe('paid')
  })

  it('a deferred binding settles on the next event once the reads succeed', async () => {
    const { up, calls } = stub({ order: null })
    const { env, kv } = makeEnv()
    await handleFast(await signed(event('payment_payin_completed')), env)
    expect(calls.pay).toBe(0)
    up.order = boundRozoOrder(ROZO_ID, PL)
    await handleRozoWebhook(await signed(event('payment_payout_completed')), env)
    expect(calls.pay).toBe(1)
    expect(rec(kv).status).toBe('paid')
  })

  it('a missing intents API key fails closed (defers)', async () => {
    const { calls } = stub()
    const { env } = makeEnv({ ROZO_INTENTS_API_KEY: undefined })
    const res = await handleFast(await signed(event()), env)
    expect(((await res.json()) as any).deferred).toBe('order_binding_unverified')
    expect(calls.pay).toBe(0)
  })
})

// ── B. daily spend ledger ───────────────────────────────────────────────────

describe('Coinbase settle: daily spend ledger', () => {
  it('record-only when COINBASE_SETTLE_DAILY_CAP_USD is unset: counted, never refused', async () => {
    const { calls } = stub({ coinbase: boundCoinbaseLink(PL, '3500.00'), order: boundRozoOrder(ROZO_ID, PL, { destination: { amount: '3535.00' } }), balanceAtomic: 10_000_000_000n })
    const { env } = makeEnv()
    await handleRozoWebhook(await signed(event()), env)
    expect(calls.pay).toBe(1)
    expect(await readDailySpentAtomic(env, new Date(), 'coinbase')).toBe(3_500_000_000n)
    // The Stripe ledger (shared by Stripe, UPI, Stripe coupons) is untouched.
    expect(await readDailySpentAtomic(env, new Date())).toBe(0n)
  })

  it('over the cap on a payout event: no pay, failed_insufficient_balance, one alert', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv({ COINBASE_SETTLE_DAILY_CAP_USD: '1.5' })
    await reserveDailySpend(env, new Date(), 1_000_000n, 'coinbase')
    const res = await handleRozoWebhook(await signed(event()), env)
    expect(((await res.json()) as any).deferred).toBe('daily_cap_reached')
    expect(calls.pay).toBe(0)
    const r = rec(kv)
    expect(r.status).toBe('failed_insufficient_balance')
    expect(r.events.some((e) => e.kind === 'daily_cap_reached')).toBe(true)
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.dingtalk[0]).toContain('daily settlement cap reached')
    expect(await readDailySpentAtomic(env, new Date(), 'coinbase')).toBe(1_000_000n)
    expect(await readCoinbaseExecGate(env, PL)).toBeNull()
  })

  it('over the cap on a payin event: defers quietly (payout event alerts)', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv({ COINBASE_SETTLE_DAILY_CAP_USD: '0.5' })
    await handleRozoWebhook(await signed(event('payment_payin_completed')), env)
    expect(calls.pay).toBe(0)
    expect(rec(kv).status).toBe('payin_seen')
    expect(calls.dingtalk).toHaveLength(0)
  })

  it('within the cap: reserves the invoice amount and pays', async () => {
    const { calls } = stub()
    const { env } = makeEnv({ COINBASE_SETTLE_DAILY_CAP_USD: '1' })
    await handleRozoWebhook(await signed(event()), env)
    expect(calls.pay).toBe(1)
    expect(await readDailySpentAtomic(env, new Date(), 'coinbase')).toBe(1_000_000n)
  })

  it('a definite 4xx refusal from pay-invoice gives the reservation back', async () => {
    stub({ payStatus: 422, payBody: { error: 'refused' } })
    const { env, kv } = makeEnv({ COINBASE_SETTLE_DAILY_CAP_USD: '10' })
    await handleRozoWebhook(await signed(event()), env)
    expect(rec(kv).status).toBe('failed_pay_invoice')
    expect(await readDailySpentAtomic(env, new Date(), 'coinbase')).toBe(0n)
  })

  it('an ambiguous 5xx keeps the reservation counted', async () => {
    stub({ payStatus: 502, payBody: { error: 'bad gateway' } })
    const { env } = makeEnv({ COINBASE_SETTLE_DAILY_CAP_USD: '10' })
    await handleRozoWebhook(await signed(event()), env)
    expect(await readDailySpentAtomic(env, new Date(), 'coinbase')).toBe(1_000_000n)
  })

  it('a second event stopped by the exec gate releases its own reservation', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv({ COINBASE_SETTLE_DAILY_CAP_USD: '10' })
    await handleRozoWebhook(await signed(event()), env)
    // Lost KV update: record rolled back, so the next event reaches the gate.
    const r = rec(kv)
    kv._store.set(KEY, JSON.stringify({ ...r, status: 'payin_seen' }))
    const res = await handleRozoWebhook(await signed(event()), env)
    expect(((await res.json()) as any).exec_gate_held).toBe(true)
    expect(calls.pay).toBe(1)
    expect(await readDailySpentAtomic(env, new Date(), 'coinbase')).toBe(1_000_000n)
  })
})

// ── C. fast capture confirmation ────────────────────────────────────────────

describe('Coinbase settle: fast confirmation after pay-invoice', () => {
  it('uses bounded offsets inside the waitUntil budget', () => {
    expect([...FAST_CONFIRM_OFFSETS_MS]).toEqual([5_000, 10_000, 20_000])
    expect(Math.max(...FAST_CONFIRM_OFFSETS_MS)).toBeLessThan(30_000)
  })

  it('capture_pending: the webhook schedules a follow-up without awaiting it', async () => {
    stub({ payBody: PENDING })
    const { env, kv } = makeEnv()
    const scheduled: Promise<unknown>[] = []
    const waitUntil = vi.fn((p: Promise<unknown>) => void scheduled.push(p))
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      await handleRozoWebhook(await signed(event()), env, { waitUntil } as any)
      // settlement + fast confirm
      expect(waitUntil).toHaveBeenCalledTimes(2)
      expect(rec(kv).status).toBe('capture_pending')
    } finally {
      vi.useRealTimers()
    }
  })

  it('capture_pending → paid at the first tick Coinbase reports the capture, then acks once', async () => {
    const { up, calls } = stub({ payBody: PENDING, coinbase: boundCoinbaseLink(PL) })
    const { env, kv } = makeEnv()
    await handleRozoWebhook(await signed(event()), env)
    expect(rec(kv).status).toBe('capture_pending')
    let ticks = 0
    const sleep = async () => {
      ticks++
      // Coinbase captures between the first and second tick.
      if (ticks === 2) up.coinbase = boundCoinbaseLink(PL, '1.00', { status: 'COMPLETED', usageCount: 1 })
    }
    const out = await fastConfirmAfterPay(env, PL, { sleep })
    expect(out).toBe('paid')
    expect(ticks).toBe(2)
    const r = rec(kv)
    expect(r.status).toBe('paid')
    expect(r.paidAt).toBeTruthy()
    expect(r.deliveredReported).toBe(true)
    expect(r.events.some((e) => e.kind === 'fast_confirm_coinbase_settled')).toBe(true)
    expect(calls.delivered).toBe(1)
    expect(calls.pay).toBe(1)
  })

  it('never pays again and never gives up: still pending after the last tick stays capture_pending', async () => {
    const { calls } = stub({ payBody: PENDING })
    const { env, kv } = makeEnv()
    await handleRozoWebhook(await signed(event()), env)
    const out = await fastConfirmAfterPay(env, PL, { sleep: async () => {} })
    expect(out).toBe('capture_pending')
    expect(rec(kv).status).toBe('capture_pending')
    expect(calls.pay).toBe(1)
    expect(calls.coinbase).toBeGreaterThanOrEqual(3)
  })

  it('paid but Rozo answered 409 (payout pending): retried at the next tick, not counted as a failure', async () => {
    const { calls } = stub({ delivered: [409, 409, 200] })
    const { env, kv } = makeEnv()
    const waitUntil = vi.fn()
    // The scheduled background follow-up sleeps on a faked timer that never
    // fires; the explicit run below drives the ticks instead.
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      await handleRozoWebhook(await signed(event()), env, { waitUntil } as any)
    } finally {
      vi.useRealTimers()
    }
    expect(rec(kv).deliveredReported).toBeFalsy()
    expect(waitUntil).toHaveBeenCalledTimes(2)
    const out = await fastConfirmAfterPay(env, PL, { sleep: async () => {} })
    expect(out).toBe('paid')
    const r = rec(kv)
    expect(r.deliveredReported).toBe(true)
    expect(r.deliveredReportAttempts ?? 0).toBe(0)
    expect(calls.delivered).toBe(3)
  })

  it('already acknowledged: no follow-up is scheduled and a manual run does nothing', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv()
    const waitUntil = vi.fn()
    await handleRozoWebhook(await signed(event()), env, { waitUntil } as any)
    expect(rec(kv).deliveredReported).toBe(true)
    expect(waitUntil).toHaveBeenCalledTimes(1)
    const before = calls.delivered
    expect(await fastConfirmAfterPay(env, PL, { sleep: async () => {} })).toBe('paid')
    expect(calls.delivered).toBe(before)
  })

  it('never throws when an upstream read blows up', async () => {
    stub({ payBody: PENDING })
    const { env } = makeEnv()
    await handleRozoWebhook(await signed(event()), env)
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down') }))
    await expect(fastConfirmAfterPay(env, PL, { sleep: async () => {} })).resolves.toBe('capture_pending')
  })
})

// ── D. constant-time compare ────────────────────────────────────────────────

describe('timingSafeEqualStr', () => {
  it('matches equal strings only', () => {
    expect(timingSafeEqualStr('s3cret-token', 's3cret-token')).toBe(true)
    expect(timingSafeEqualStr('s3cret-token', 's3cret-tokeN')).toBe(false)
    expect(timingSafeEqualStr('s3cret-token', 's3cret-toke')).toBe(false)
  })
  it('never matches a missing or empty side', () => {
    expect(timingSafeEqualStr(undefined, undefined)).toBe(false)
    expect(timingSafeEqualStr('', '')).toBe(false)
    expect(timingSafeEqualStr('x', undefined)).toBe(false)
    expect(timingSafeEqualStr(null, 'x')).toBe(false)
  })
})

// ── E. tiered funders (FUNDER_TIERS_ENABLED) ────────────────────────────────

describe('Coinbase settle: tiered funders', () => {
  const T1 = '0x1000000000000000000000000000000000000001'
  const T2 = '0x2000000000000000000000000000000000000002'
  const T3A = '0x3000000000000000000000000000000000000003'
  const T3B = '0x4000000000000000000000000000000000000004'
  const TIERS = { FUNDER_TIERS_ENABLED: 'true', FUNDER_T1_ADDRESS: T1, FUNDER_T2_ADDRESS: T2, FUNDER_T3A_ADDRESS: T3A, FUNDER_T3B_ADDRESS: T3B }
  const LEGACY = '0x282bE0C42E5c944b0285CEc363117AB077cC084A'

  function tierStub(order: Record<string, unknown>, invoiceAmount: string, payStatus = 200, payBody: unknown = CAPTURED) {
    const seen = { payBodies: [] as any[], balanceOf: [] as string[] }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input)
        if (url.includes('oapi.dingtalk.com')) return Response.json({ errcode: 0 })
        if (url.includes('agentapi.rozo.ai/pay-invoice')) {
          seen.payBodies.push(JSON.parse(String(init?.body)))
          return new Response(JSON.stringify(payBody), { status: payStatus })
        }
        if (url.includes('payments.coinbase.com/next-api/')) return Response.json(boundCoinbaseLink(PL, invoiceAmount))
        if (url.includes('intentapiv4.rozo.ai') && url.endsWith('/delivered')) return new Response('{}', { status: 200 })
        if (url.includes('intentapiv4.rozo.ai')) return Response.json(order)
        const body = JSON.parse(String(init?.body ?? '{}'))
        const data: string = body?.params?.[0]?.data ?? ''
        if (data.startsWith('0x70a08231')) seen.balanceOf.push('0x' + data.slice(-40))
        return Response.json({ jsonrpc: '2.0', id: 1, result: '0x' + (10_000_000_000n).toString(16) })
      }),
    )
    return seen
  }
  const ev = (amount: string) =>
    event('payment_payout_completed', { destination: { amount, chainId: '8453', txHash: '0xdeadbeef' } })

  it('flag off: legacy body { payment_id } and legacy balance address (unchanged)', async () => {
    const seen = tierStub(boundRozoOrder(ROZO_ID, PL, { destination: { amount: '250.00', chainId: '8453', receiverAddress: LEGACY } }), '250.00')
    const { env, kv } = makeEnv()
    await handleRozoWebhook(await signed(ev('250.00')), env)
    expect(seen.payBodies).toEqual([{ payment_id: PL }])
    expect(seen.balanceOf).toEqual([LEGACY.toLowerCase()])
    expect(rec(kv).status).toBe('paid')
    expect('funderAddress' in rec(kv)).toBe(false)
  })

  it('flag on, $250 invoice: order paid to T3A, balance of T3A, expected_funder T3A', async () => {
    const seen = tierStub(boundRozoOrder(ROZO_ID, PL, { destination: { amount: '250.00', chainId: '8453', receiverAddress: T3A } }), '250.00')
    const { env, kv } = makeEnv(TIERS)
    await handleRozoWebhook(await signed(ev('250.00')), env)
    expect(seen.payBodies).toEqual([{ payment_id: PL, expected_funder: T3A, rozo_payment_id: ROZO_ID }])
    expect(seen.balanceOf).toEqual([T3A.toLowerCase()])
    expect(rec(kv).status).toBe('paid')
    expect(rec(kv).funderAddress).toBe(T3A)
  })

  it('flag on, $199.99 invoice uses T2', async () => {
    const seen = tierStub(boundRozoOrder(ROZO_ID, PL, { destination: { amount: '199.99', chainId: '8453', receiverAddress: T2 } }), '199.99')
    const { env } = makeEnv(TIERS)
    await handleRozoWebhook(await signed(ev('199.99')), env)
    expect(seen.payBodies).toEqual([{ payment_id: PL, expected_funder: T2, rozo_payment_id: ROZO_ID }])
  })

  it('phase 2a (FUNDER_T3_BACKEND=legacy): $250 settles on the legacy funder exactly as today, plus the cross-check fields', async () => {
    const seen = tierStub(boundRozoOrder(ROZO_ID, PL, { destination: { amount: '250.00', chainId: '8453', receiverAddress: LEGACY } }), '250.00')
    const { env, kv } = makeEnv({ ...TIERS, FUNDER_T3A_ADDRESS: undefined, FUNDER_T3B_ADDRESS: undefined, FUNDER_T3_BACKEND: 'legacy' })
    await handleRozoWebhook(await signed(ev('250.00')), env)
    expect(seen.payBodies).toEqual([{ payment_id: PL, expected_funder: LEGACY, rozo_payment_id: ROZO_ID }])
    expect(seen.balanceOf).toEqual([LEGACY.toLowerCase()])
    expect(rec(kv).status).toBe('paid')
  })

  it('phase 2a: an alpha-created $20 order settles on the legacy funder with payment_kind and rozo_payment_id', async () => {
    const order = boundRozoOrder(ROZO_ID, PL, {
      destination: { amount: '20.00', chainId: '8453', receiverAddress: LEGACY },
      metadata: { source: 'mpprouter-tron-ton-alpha' },
    })
    const seen = tierStub(order, '20.00')
    const { env, kv } = makeEnv({ ...TIERS, FUNDER_T3A_ADDRESS: undefined, FUNDER_T3B_ADDRESS: undefined, FUNDER_T3_BACKEND: 'legacy' })
    await handleRozoWebhook(await signed(ev('20.00')), env)
    expect(seen.payBodies).toEqual([{ payment_id: PL, expected_funder: LEGACY, rozo_payment_id: ROZO_ID, payment_kind: 'tron_ton_alpha' }])
    expect(seen.balanceOf).toEqual([LEGACY.toLowerCase()])
    expect(rec(kv).status).toBe('paid')
  })

  it('phase 2a: an alpha order answered 503 ALPHA_ORDER_UNREADABLE (signed:false) steps back and queues a re-drive, gate released, no alert', async () => {
    const order = boundRozoOrder(ROZO_ID, PL, {
      destination: { amount: '20.00', chainId: '8453', receiverAddress: LEGACY },
      metadata: { source: 'mpprouter-tron-ton-alpha' },
    })
    const seen = tierStub(order, '20.00', 503, { error: 'intents order read failed', code: 'ALPHA_ORDER_UNREADABLE', signed: false })
    const { env, kv } = makeEnv({ ...TIERS, FUNDER_T3A_ADDRESS: undefined, FUNDER_T3B_ADDRESS: undefined, FUNDER_T3_BACKEND: 'legacy' })
    const res = await handleRozoWebhook(await signed(ev('20.00')), env)
    expect((await res.json() as any).deferred).toBe('awaiting_payout')
    expect(seen.payBodies).toEqual([{ payment_id: PL, expected_funder: LEGACY, rozo_payment_id: ROZO_ID, payment_kind: 'tron_ton_alpha' }])
    expect(rec(kv).status).toBe('payin_seen')
    // Exactly status + code, plus the acquisition it answered (holder id + at).
    const { gate_holder, gate_at, ...alphaRest } = (rec(kv).events.find((e) => e.kind === 'pay_invoice_order_unreadable')?.detail ?? {}) as any
    expect(alphaRest).toEqual({ status: 503, code: 'ALPHA_ORDER_UNREADABLE' })
    expect(typeof gate_holder).toBe('string')
    expect(Number.isFinite(Date.parse(gate_at))).toBe(true)
    expect(await readCoinbaseExecGate(env, PL)).toBeNull()
    expect(JSON.parse((await casRead(env, `celo-retry:v1:${PL}`)).value!).ref).toBe(PL)
  })

  it('alpha-created order, flag off: legacy body, no payment_kind (unchanged)', async () => {
    const order = boundRozoOrder(ROZO_ID, PL, {
      destination: { amount: '20.00', chainId: '8453', receiverAddress: LEGACY },
      metadata: { source: 'mpprouter-tron-ton-alpha' },
    })
    const seen = tierStub(order, '20.00')
    const { env } = makeEnv()
    await handleRozoWebhook(await signed(ev('20.00')), env)
    expect(seen.payBodies).toEqual([{ payment_id: PL }])
  })

  it('alpha-created order with the legacy destination, phase 2b: still paid by the legacy funder (drain)', async () => {
    const order = boundRozoOrder(ROZO_ID, PL, {
      destination: { amount: '20.00', chainId: '8453', receiverAddress: LEGACY },
      metadata: { source: 'mpprouter-tron-ton-alpha' },
    })
    const seen = tierStub(order, '20.00')
    const { env } = makeEnv(TIERS)
    await handleRozoWebhook(await signed(ev('20.00')), env)
    expect(seen.payBodies).toEqual([{ payment_id: PL, expected_funder: LEGACY, rozo_payment_id: ROZO_ID, payment_kind: 'tron_ton_alpha' }])
  })

  it('alpha-created order with the T3A destination, phase 2b: paid by T3A', async () => {
    const order = boundRozoOrder(ROZO_ID, PL, {
      destination: { amount: '250.00', chainId: '8453', receiverAddress: T3A },
      metadata: { source: 'mpprouter-tron-ton-alpha' },
    })
    const seen = tierStub(order, '250.00')
    const { env } = makeEnv(TIERS)
    await handleRozoWebhook(await signed(ev('250.00')), env)
    expect(seen.payBodies).toEqual([{ payment_id: PL, expected_funder: T3A, rozo_payment_id: ROZO_ID, payment_kind: 'tron_ton_alpha' }])
  })

  it('non-alpha phase 2a $20 Coinbase settle never carries payment_kind', async () => {
    const seen = tierStub(boundRozoOrder(ROZO_ID, PL, { destination: { amount: '20.00', chainId: '8453', receiverAddress: T2 } }), '20.00')
    const { env } = makeEnv({ ...TIERS, FUNDER_T3_BACKEND: 'legacy' })
    await handleRozoWebhook(await signed(ev('20.00')), env)
    expect(seen.payBodies).toEqual([{ payment_id: PL, expected_funder: T2, rozo_payment_id: ROZO_ID }])
  })

  it('phase 2a: a $199.99 order that paid out to the legacy funder is paid by the legacy funder (warning, not blocked)', async () => {
    const seen = tierStub(boundRozoOrder(ROZO_ID, PL, { destination: { amount: '199.99', chainId: '8453', receiverAddress: LEGACY } }), '199.99')
    const { env, kv } = makeEnv({ ...TIERS, FUNDER_T3A_ADDRESS: undefined, FUNDER_T3B_ADDRESS: undefined, FUNDER_T3_BACKEND: 'legacy' })
    await handleRozoWebhook(await signed(ev('199.99')), env)
    expect(seen.payBodies).toEqual([{ payment_id: PL, expected_funder: LEGACY, rozo_payment_id: ROZO_ID }])
    expect(seen.balanceOf).toEqual([LEGACY.toLowerCase()])
    expect(rec(kv).status).toBe('paid')
  })

  it('receiving wallet pays: T2 destination + $230 order -> paid by T2 with a range warning and ops alert', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const seen = tierStub(boundRozoOrder(ROZO_ID, PL, { destination: { amount: '230.00', chainId: '8453', receiverAddress: T2 } }), '230.00')
    const alerts: string[] = []
    const inner = globalThis.fetch as any
    vi.stubGlobal('fetch', async (input: any, init?: any) => {
      const u = String(input instanceof Request ? input.url : input)
      if (u.includes('oapi.dingtalk.com')) alerts.push(JSON.parse(String(init?.body)).text.content)
      return inner(input, init)
    })
    const { env, kv } = makeEnv(TIERS)
    await handleRozoWebhook(await signed(ev('230.00')), env)
    expect(seen.payBodies).toEqual([{ payment_id: PL, expected_funder: T2, rozo_payment_id: ROZO_ID }])
    expect(seen.balanceOf).toEqual([T2.toLowerCase()])
    expect(rec(kv).status).toBe('paid')
    expect(rec(kv).funderAddress).toBe(T2)
    expect(warn.mock.calls.some((c) => String(c[0]).includes('"event":"funder_tier_range_warning"'))).toBe(true)
    await vi.waitFor(() =>
      expect(alerts.some((a) => a.includes('Funder tier range') && a.includes('T2') && a.includes('230.00') && a.includes('nominal wallet T3A'))).toBe(true),
    )
  })

  it('a hung ops alert channel never blocks the payment', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const seen = tierStub(boundRozoOrder(ROZO_ID, PL, { destination: { amount: '230.00', chainId: '8453', receiverAddress: T2 } }), '230.00')
    const inner = globalThis.fetch as any
    vi.stubGlobal('fetch', (input: any, init?: any) => {
      const u = String(input instanceof Request ? input.url : input)
      if (u.includes('oapi.dingtalk.com')) return new Promise(() => {}) // never answers
      return inner(input, init)
    })
    const { env, kv } = makeEnv(TIERS)
    await handleRozoWebhook(await signed(ev('230.00')), env)
    expect(seen.payBodies).toHaveLength(1)
    expect(rec(kv).status).toBe('paid')
  })

  it('receiving wallet pays: T3A destination + $50 order -> paid by T3A', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const seen = tierStub(boundRozoOrder(ROZO_ID, PL, { destination: { amount: '50.00', chainId: '8453', receiverAddress: T3A } }), '50.00')
    const { env, kv } = makeEnv(TIERS)
    await handleRozoWebhook(await signed(ev('50.00')), env)
    expect(seen.payBodies).toEqual([{ payment_id: PL, expected_funder: T3A, rozo_payment_id: ROZO_ID }])
    expect(rec(kv).status).toBe('paid')
  })

  it('receiving wallet pays: a T3A order above ORDER_CAP_USD but within the Coinbase ceiling (ZEC-sized 4,900) is paid by T3A', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const amount = '4900.00'
    expect(Number(amount)).toBeGreaterThan(ORDER_CAP_USD)
    const seen = tierStub(boundRozoOrder(ROZO_ID, PL, { source: { amount, chainId: '9133', tokenSymbol: 'ZEC' }, destination: { amount, chainId: '8453', receiverAddress: T3A } }), amount)
    const { env, kv } = makeEnv(TIERS)
    await handleRozoWebhook(await signed(ev(amount)), env)
    expect(seen.payBodies).toEqual([{ payment_id: PL, expected_funder: T3A, rozo_payment_id: ROZO_ID }])
    expect(rec(kv).status).toBe('paid')
  })

  it('receiving wallet pays: a destination that is not a tier wallet, T1, or above the cap is refused', async () => {
    for (const [dest, amount] of [
      ['0x9999999999999999999999999999999999999999', '50.00'],
      [T1, '1.00'],
      [T3A, (FUNDER_COINBASE_ORDER_CAP_USD + 0.01).toFixed(2)],
    ] as const) {
      const seen = tierStub(boundRozoOrder(ROZO_ID, PL, { destination: { amount, chainId: '8453', receiverAddress: dest } }), amount)
      const { env, kv } = makeEnv(TIERS)
      await handleRozoWebhook(await signed(ev(amount)), env)
      expect(seen.payBodies, dest).toEqual([])
      expect(rec(kv).status, dest).toBe('order_binding_failed')
    }
  })

  it('settle cap follows the order source: auto-return stablecoin up to 10,700, ZEC up to 5,000, anything else up to 3,500', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const [source, amount] of [
      // The stub funder balance is 10,000 USDC.
      [{ chainId: '8453', tokenSymbol: 'USDC' }, '9990.00'],
      [{ chainId: '900', tokenSymbol: 'USDT' }, '7000.00'],
      [{ chainId: '9133', tokenSymbol: 'ZEC' }, '5000.00'],
      [{ chainId: '1500', tokenSymbol: 'USDC' }, '3500.00'],
      [{ chainId: 'lightning', tokenSymbol: 'BTC' }, '3500.00'],
    ] as const) {
      const seen = tierStub(boundRozoOrder(ROZO_ID, PL, { source: { amount, ...source }, destination: { amount, chainId: '8453', receiverAddress: T3A } }), amount)
      const { env, kv } = makeEnv(TIERS)
      await handleRozoWebhook(await signed(ev(amount)), env)
      expect(seen.payBodies, JSON.stringify(source)).toEqual([{ payment_id: PL, expected_funder: T3A, rozo_payment_id: ROZO_ID }])
      expect(rec(kv).status, JSON.stringify(source)).toBe('paid')
    }
    for (const [source, amount] of [
      [{ chainId: '8453', tokenSymbol: 'USDC' }, '10700.01'],
      [{ chainId: '9133', tokenSymbol: 'ZEC' }, '5000.01'],
      [{ chainId: '1500', tokenSymbol: 'USDC' }, '3500.01'],
      [{ chainId: '728126428', tokenSymbol: 'USDT' }, '3500.01'],
      [{ chainId: 'lightning', tokenSymbol: 'BTC' }, '3500.01'],
      [{ chainId: '8453', tokenSymbol: 'ETH' }, '3500.01'],
      [{ chainId: '8453' }, '3500.01'],
      [null, '3500.01'],
    ] as const) {
      const seen = tierStub(boundRozoOrder(ROZO_ID, PL, { source: source === null ? null : { amount, ...source }, destination: { amount, chainId: '8453', receiverAddress: T3A } }), amount)
      const { env, kv } = makeEnv(TIERS)
      await handleRozoWebhook(await signed(ev(amount)), env)
      expect(seen.payBodies, JSON.stringify(source)).toEqual([])
      // A row without a source object stops earlier (binding), still nothing paid.
      if (source !== null) expect(rec(kv).status, JSON.stringify(source)).toBe('order_binding_failed')
    }
  })

  it('flag on: an order paid out to another wallet is refused, nothing paid', async () => {
    const other = '0x9999999999999999999999999999999999999999'
    const seen = tierStub(boundRozoOrder(ROZO_ID, PL, { destination: { amount: '250.00', chainId: '8453', receiverAddress: other } }), '250.00')
    const { env, kv } = makeEnv(TIERS)
    await handleRozoWebhook(await signed(ev('250.00')), env)
    expect(seen.payBodies).toEqual([])
    expect(rec(kv).status).toBe('order_binding_failed')
    expect(rec(kv).failureReason).toMatch(/FUNDER_TIER_RECEIVER_MISMATCH/)
  })

  it('flag on, phase 2b: a $250 order created before the switch (legacy destination) is paid by the legacy funder', async () => {
    const seen = tierStub(boundRozoOrder(ROZO_ID, PL, { destination: { amount: '250.00', chainId: '8453', receiverAddress: LEGACY } }), '250.00')
    const { env } = makeEnv(TIERS)
    await handleRozoWebhook(await signed(ev('250.00')), env)
    expect(seen.payBodies).toEqual([{ payment_id: PL, expected_funder: LEGACY, rozo_payment_id: ROZO_ID }])
    expect(seen.balanceOf).toEqual([LEGACY.toLowerCase()])
  })

  it('flag on: a missing tier address refuses, nothing paid', async () => {
    const seen = tierStub(boundRozoOrder(ROZO_ID, PL, { destination: { amount: '250.00', chainId: '8453', receiverAddress: T3A } }), '250.00')
    const { env, kv } = makeEnv({ ...TIERS, FUNDER_T3A_ADDRESS: undefined })
    await handleRozoWebhook(await signed(ev('250.00')), env)
    expect(seen.payBodies).toEqual([])
    expect(rec(kv).status).toBe('order_binding_failed')
    // T3A not configured: its address is not a paying wallet.
    expect(rec(kv).failureReason).toMatch(/FUNDER_TIER_RECEIVER_MISMATCH/)
  })

  it('flag on: a 409 funder_tier_mismatch is a definite refusal (failed_pay_invoice, not unknown)', async () => {
    tierStub(
      boundRozoOrder(ROZO_ID, PL, { destination: { amount: '250.00', chainId: '8453', receiverAddress: T3A } }),
      '250.00',
      409,
      { signed: false, code: 'funder_tier_mismatch' },
    )
    const { env, kv } = makeEnv(TIERS)
    await handleRozoWebhook(await signed(ev('250.00')), env)
    expect(rec(kv).status).toBe('failed_pay_invoice')
    expect(rec(kv).failureReason).toMatch(/funder_tier_mismatch/)
  })

  // ── Pay only after the order paid out (2026-11-24 stranded orders) ─────────
  // The signer refuses an order-backed pay request until the order is paid
  // out; payin_completed arrives seconds before the payout.

  const NOT_PAID_OUT = { error: 'order status payment_payin_completed is not paid out', code: 'ORDER_NOT_PAID_OUT', signed: false }

  // Mutable upstream: the order status and the signer answers can change
  // between events, like the real payout landing a few seconds later.
  function raceStub(receiver: string, invoiceAmount: string) {
    const state = {
      orderStatus: 'payment_payin_completed',
      settledAtPayCount: Infinity,
      // `raw` set: the signer body is sent verbatim (not JSON-encoded).
      payAnswers: [] as Array<{ status: number; body: unknown; raw?: string }>,
      payBodies: [] as any[],
      dingtalk: [] as string[],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input)
        if (url.includes('oapi.dingtalk.com')) {
          state.dingtalk.push(JSON.parse(String(init?.body)).text.content)
          return Response.json({ errcode: 0 })
        }
        if (url.includes('agentapi.rozo.ai/pay-invoice')) {
          state.payBodies.push(JSON.parse(String(init?.body)))
          const a = state.payAnswers.shift() ?? { status: 200, body: CAPTURED }
          return new Response(a.raw ?? JSON.stringify(a.body), { status: a.status })
        }
        if (url.includes('payments.coinbase.com/next-api/')) {
          return Response.json(boundCoinbaseLink(PL, invoiceAmount, {
            usageCount: Number(state.payBodies.length >= state.settledAtPayCount),
          }))
        }
        if (url.includes('intentapiv4.rozo.ai') && url.endsWith('/delivered')) return new Response('{}', { status: 200 })
        if (url.includes('intentapiv4.rozo.ai')) {
          return Response.json(
            boundRozoOrder(ROZO_ID, PL, {
              status: state.orderStatus,
              destination: { amount: invoiceAmount, chainId: '8453', receiverAddress: receiver },
            }),
          )
        }
        return Response.json({ jsonrpc: '2.0', id: 1, result: '0x' + (10_000_000_000n).toString(16) })
      }),
    )
    return state
  }
  const payinEv = (amount: string) =>
    event('payment_payin_completed', { status: 'payment_payin_completed', destination: { amount, chainId: '8453', txHash: null } })

  it('flag on + payin_completed (order not paid out): no pay attempt, record stays payin_seen, gate free, re-drive queued, no alert', async () => {
    const st = raceStub(T2, '105.00')
    const { env, kv } = makeEnv(TIERS)
    const res = await handleRozoWebhook(await signed(payinEv('105.00')), env)
    expect(res.status).toBe(200)
    expect((await res.json() as any).deferred).toBe('awaiting_payout')
    expect(st.payBodies).toEqual([])
    expect(rec(kv).status).toBe('payin_seen')
    expect(rec(kv).events.some((e) => e.kind === 'awaiting_payout')).toBe(true)
    expect(await readCoinbaseExecGate(env, PL)).toBeNull()
    expect(await readDailySpentAtomic(env, new Date(), 'coinbase')).toBe(0n)
    const queued = await casRead(env, `celo-retry:v1:${PL}`)
    expect(JSON.parse(queued.value!).rozoPaymentId).toBe(ROZO_ID)
    expect(st.dingtalk).toEqual([])
  })

  it('flag on: payin_completed waits, then payout_completed pays exactly once', async () => {
    const st = raceStub(T2, '105.00')
    const { env, kv } = makeEnv(TIERS)
    await handleRozoWebhook(await signed(payinEv('105.00')), env)
    expect(st.payBodies).toEqual([])
    st.orderStatus = 'payment_payout_completed'
    await handleRozoWebhook(await signed(ev('105.00')), env)
    expect(st.payBodies).toEqual([{ payment_id: PL, expected_funder: T2, rozo_payment_id: ROZO_ID }])
    expect(rec(kv).status).toBe('paid')
    // A third (replayed / re-driven) event never pays again.
    await handleRozoWebhook(await signed(ev('105.00')), env)
    expect(st.payBodies).toHaveLength(1)
  })

  it('flag on: if the payout webhook never arrives, the queued re-drive pays once after the payout lands', async () => {
    const st = raceStub(T2, '105.00')
    const { env, kv } = makeEnv({ ...TIERS, CELO_FULFILLMENT_PAUSED: 'off' })
    await handleRozoWebhook(await signed(payinEv('105.00')), env)
    expect(st.payBodies).toEqual([])
    // Still not paid out at the first re-drive: kept, nothing sent.
    const later = (min: number) => new Date(Date.now() + min * 60_000)
    expect((await sweepCeloRetries(env, later(3)))[0].outcome).toBe('still_deferred')
    expect(st.payBodies).toEqual([])
    st.orderStatus = 'payment_payout_completed'
    const run = await sweepCeloRetries(env, later(10))
    expect(run[0].outcome).toBe('handed_back')
    expect(st.payBodies).toHaveLength(1)
    expect(rec(kv).status).toBe('paid')
    expect(await sweepCeloRetries(env, later(30))).toEqual([])
    expect(st.payBodies).toHaveLength(1)
  })

  it('flag on: a late payin_completed for an order that already paid out pays (decided by the order, not the event)', async () => {
    const st = raceStub(T2, '105.00')
    st.orderStatus = 'payment_payout_completed'
    const { env, kv } = makeEnv(TIERS)
    await handleRozoWebhook(await signed(payinEv('105.00')), env)
    expect(st.payBodies).toHaveLength(1)
    expect(rec(kv).status).toBe('paid')
  })

  it('flag off + payin_completed: pays on the payin event with the legacy body (unchanged)', async () => {
    const st = raceStub(LEGACY, '105.00')
    const { env, kv } = makeEnv()
    await handleRozoWebhook(await signed(payinEv('105.00')), env)
    expect(st.payBodies).toEqual([{ payment_id: PL }])
    expect(rec(kv).status).toBe('paid')
  })

  it('flag on: signer 409 ORDER_NOT_PAID_OUT is not ready: retryable, gate and reservation released, no alert; payout_completed then pays once', async () => {
    const st = raceStub(T2, '105.00')
    // The router's order read already shows the payout, the signer's does not yet.
    st.orderStatus = 'payment_payout_completed'
    st.payAnswers.push({ status: 409, body: NOT_PAID_OUT })
    const { env, kv } = makeEnv({ ...TIERS, COINBASE_SETTLE_DAILY_CAP_USD: '5000' })
    const first = await handleRozoWebhook(await signed(ev('105.00')), env)
    expect((await first.json() as any).deferred).toBe('awaiting_payout')
    expect(st.payBodies).toHaveLength(1)
    expect(rec(kv).status).toBe('payin_seen')
    expect(rec(kv).payingAt).toBeNull()
    expect(rec(kv).events.some((e) => e.kind === 'pay_invoice_not_paid_out_yet')).toBe(true)
    expect(await readCoinbaseExecGate(env, PL)).toBeNull()
    expect(await readDailySpentAtomic(env, new Date(), 'coinbase')).toBe(0n)
    expect(st.dingtalk).toEqual([])
    expect(JSON.parse((await casRead(env, `celo-retry:v1:${PL}`)).value!).ref).toBe(PL)

    await handleRozoWebhook(await signed(ev('105.00')), env)
    expect(st.payBodies).toHaveLength(2)
    expect(rec(kv).status).toBe('paid')
    expect(await readDailySpentAtomic(env, new Date(), 'coinbase')).toBe(105_000_000n)
    await handleRozoWebhook(await signed(ev('105.00')), env)
    expect(st.payBodies).toHaveLength(2)
  })

  it('flag on: an event that raced a stepped-back attempt never writes the stale paying status back', async () => {
    const st = raceStub(T2, '105.00')
    st.orderStatus = 'payment_payout_completed'
    const { env, kv } = makeEnv(TIERS)
    const base = { ...JSON.parse(JSON.stringify({ status: 'paying', pl_id: PL, rozoPaymentId: ROZO_ID })), invoiceAmountAtomic: null, funderBalanceAtomic: null, paidAt: null, payingAt: '2026-11-24T09:00:00.000Z', coinbaseResult: null, failureReason: null, webhookEventIds: [], events: [] }
    kv._store.set(KEY, JSON.stringify(base))
    // The first read (this event's load) still sees `paying`; the racing
    // attempt then steps the record back before this event saves.
    const realGet = kv.get
    let reads = 0
    kv.get = async (k: string) => {
      if (k === KEY && ++reads === 2) kv._store.set(KEY, JSON.stringify({ ...base, status: 'payin_seen', payingAt: null }))
      return realGet(k)
    }
    const res = await handleRozoWebhook(await signed(ev('105.00')), env)
    expect((await res.json() as any).already_paying).toBe(true)
    expect(st.payBodies).toEqual([])
    expect(rec(kv).status).toBe('payin_seen')
  })

  it('flag on: ALPHA_ORDER_NOT_PAID_OUT is not ready too', async () => {
    const st = raceStub(LEGACY, '20.00')
    st.orderStatus = 'payment_payout_completed'
    st.payAnswers.push({ status: 409, body: { code: 'ALPHA_ORDER_NOT_PAID_OUT', signed: false } })
    const { env, kv } = makeEnv({ ...TIERS, FUNDER_T3A_ADDRESS: undefined, FUNDER_T3B_ADDRESS: undefined, FUNDER_T3_BACKEND: 'legacy' })
    await handleRozoWebhook(await signed(ev('20.00')), env)
    expect(rec(kv).status).toBe('payin_seen')
    expect(await readCoinbaseExecGate(env, PL)).toBeNull()
  })

  it('a not-paid-out code without signed:false, or a different 409 code, stays a terminal refusal', async () => {
    for (const body of [
      { code: 'ORDER_NOT_PAID_OUT' },
      { code: 'ORDER_NOT_PAID_OUT', signed: true },
      { code: 'funder_tier_mismatch', signed: false },
      { code: 'ORDER_UNDERPAID', signed: false },
    ]) {
      const st = raceStub(T2, '105.00')
      st.orderStatus = 'payment_payout_completed'
      st.payAnswers.push({ status: 409, body })
      const { env, kv } = makeEnv(TIERS)
      await handleRozoWebhook(await signed(ev('105.00')), env)
      expect(rec(kv).status, JSON.stringify(body)).toBe('failed_pay_invoice')
      expect(await readCoinbaseExecGate(env, PL), JSON.stringify(body)).not.toBeNull()
    }
  })

  // ── Signer pre-signature read failures (2026-12-13 order ec689bc6; A0) ──
  // pay-invoice answers each allowlisted (status, code) pair with signed:false
  // before it selects a funder or signs anything: 503 ORDER_UNREADABLE
  // (readOrderDestination), 503 ALPHA_ORDER_UNREADABLE (verifyAlphaOrder) and
  // 502 COINBASE_PAYMENT_UNREADABLE (getCoinbasePayment). Exactly those answers
  // take the not-paid-out step-back; every other 5xx stays an unknown outcome.

  const UNREADABLE = { error: 'intents order read failed', code: 'ORDER_UNREADABLE', signed: false }
  const ALPHA_UNREADABLE = { error: 'intents order read failed', code: 'ALPHA_ORDER_UNREADABLE', signed: false }
  const COINBASE_UNREADABLE = { error: 'failed to fetch Coinbase payment: Coinbase API 503', code: 'COINBASE_PAYMENT_UNREADABLE', signed: false }
  const ALLOWLISTED = [
    ['503 ORDER_UNREADABLE', { status: 503, body: UNREADABLE }],
    ['503 ALPHA_ORDER_UNREADABLE', { status: 503, body: ALPHA_UNREADABLE }],
    ['502 COINBASE_PAYMENT_UNREADABLE', { status: 502, body: COINBASE_UNREADABLE }],
  ] as const

  it.each(ALLOWLISTED)('flag on: signer %s (signed:false) steps back like 409 not-paid-out: gate and reservation released, re-drive queued, no alert', async (_label, answer) => {
    const st = raceStub(T2, '105.00')
    st.orderStatus = 'payment_payout_completed'
    st.payAnswers.push(answer)
    const { env, kv } = makeEnv({ ...TIERS, COINBASE_SETTLE_DAILY_CAP_USD: '5000' })
    const first = await handleRozoWebhook(await signed(ev('105.00')), env)
    expect(first.status).toBe(200)
    expect((await first.json() as any).deferred).toBe('awaiting_payout')
    expect(st.payBodies).toHaveLength(1)
    expect(rec(kv).status).toBe('payin_seen')
    expect(rec(kv).payingAt).toBeNull()
    expect(rec(kv).failureReason).toBeNull()
    const ev0 = rec(kv).events.find((e) => e.kind === 'pay_invoice_order_unreadable')
    // Exactly status + code, plus the acquisition it answered (holder id + at).
    const { gate_holder, gate_at, ...rest } = (ev0?.detail ?? {}) as any
    expect(rest).toEqual({ status: answer.status, code: answer.body.code })
    expect(typeof gate_holder).toBe('string')
    expect(Number.isFinite(Date.parse(gate_at))).toBe(true)
    expect(rec(kv).events.some((e) => e.kind === 'pay_invoice_unknown')).toBe(false)
    expect(await readCoinbaseExecGate(env, PL)).toBeNull()
    expect(await readDailySpentAtomic(env, new Date(), 'coinbase')).toBe(0n)
    expect(st.dingtalk).toEqual([])
    expect(JSON.parse((await casRead(env, `celo-retry:v1:${PL}`)).value!).ref).toBe(PL)
  })

  it.each(ALLOWLISTED)('flag on: %s then the queued re-drive pays exactly once when the signer succeeds', async (_label, answer) => {
    const st = raceStub(T2, '105.00')
    st.orderStatus = 'payment_payout_completed'
    st.payAnswers.push(answer)
    const { env, kv } = makeEnv({ ...TIERS, CELO_FULFILLMENT_PAUSED: 'off' })
    await handleRozoWebhook(await signed(ev('105.00')), env)
    expect(st.payBodies).toHaveLength(1)
    const later = (min: number) => new Date(Date.now() + min * 60_000)
    const run = await sweepCeloRetries(env, later(3))
    expect(run[0].outcome).toBe('handed_back')
    expect(st.payBodies).toHaveLength(2)
    expect(st.payBodies[1]).toEqual({ payment_id: PL, expected_funder: T2, rozo_payment_id: ROZO_ID })
    expect(rec(kv).status).toBe('paid')
    expect(st.dingtalk).toEqual([])
    // Nothing left to re-drive; a replayed webhook never pays again.
    expect(await sweepCeloRetries(env, later(30))).toEqual([])
    await handleRozoWebhook(await signed(ev('105.00')), env)
    expect(st.payBodies).toHaveLength(2)
  })

  it.each(ALLOWLISTED)('flag on: two concurrent events after a %s step-back send pay-invoice at most once', async (_label, answer) => {
    const st = raceStub(T2, '105.00')
    st.orderStatus = 'payment_payout_completed'
    st.payAnswers.push(answer)
    const { env, kv } = makeEnv(TIERS)
    await handleRozoWebhook(await signed(ev('105.00')), env)
    expect(st.payBodies).toHaveLength(1)
    expect(rec(kv).status).toBe('payin_seen')
    const [a, b] = await Promise.all([
      handleRozoWebhook(await signed(ev('105.00')), env),
      handleRozoWebhook(await signed(ev('105.00')), env),
    ])
    expect([a.status, b.status]).toEqual([200, 200])
    expect(st.payBodies).toHaveLength(2)
    expect(rec(kv).status).toBe('paid')
    expect(await readCoinbaseExecGate(env, PL)).not.toBeNull()
  })

  it.each([
    ['503 with another code', { status: 503, body: { error: 'x', code: 'ORDER_NOT_PAID_OUT', signed: false } }],
    ['503 with signed:true', { status: 503, body: { ...UNREADABLE, signed: true } }],
    ['503 with signed missing', { status: 503, body: { error: 'intents order read failed', code: 'ORDER_UNREADABLE' } }],
    ['503 with signed "false" (string)', { status: 503, body: { ...UNREADABLE, signed: 'false' } }],
    ['503 ALPHA_ORDER_UNREADABLE with signed missing', { status: 503, body: { error: 'x', code: 'ALPHA_ORDER_UNREADABLE' } }],
    ['503 with no JSON body', { status: 503, body: null, raw: 'Service Unavailable' }],
    ['503 with the Coinbase code (wrong status)', { status: 503, body: COINBASE_UNREADABLE }],
    ['503 tier config error (signed:false, not allowlisted)', { status: 503, body: { error: 'server misconfigured', code: 'FUNDER_TIER_STORE_NOT_CONFIGURED', tier: 'T2', signed: false } }],
    ['500 with the allowlisted code', { status: 500, body: UNREADABLE }],
    ['500 with the Coinbase code', { status: 500, body: COINBASE_UNREADABLE }],
    ['500 TIER_GUARD_VALIDITY (signed:false, not allowlisted)', { status: 500, body: { error: 'refused', code: 'TIER_GUARD_VALIDITY', signed: false } }],
    ['500 BAD_RESPONSE (signed:false, may follow a signature)', { status: 500, body: { error: 'refused', code: 'BAD_RESPONSE', signed: false } }],
    ['500 SIGNATURE_UNRECOVERABLE (signed:false, may follow a signature)', { status: 500, body: { error: 'refused', code: 'SIGNATURE_UNRECOVERABLE', signed: false } }],
    ['500 KMS_SIGN_FAILED', { status: 500, body: { error: 'kms', code: 'KMS_SIGN_FAILED' } }],
    ['500 signed:false without a code', { status: 500, body: { error: 'server misconfigured: PRIVATE_KEY not set', signed: false } }],
    ['502 with the order code (wrong status)', { status: 502, body: UNREADABLE }],
    ['502 with the alpha code (wrong status)', { status: 502, body: ALPHA_UNREADABLE }],
    ['502 with no JSON body (gateway)', { status: 502, body: null, raw: 'Bad Gateway' }],
    ['502 with another code (signed:false)', { status: 502, body: { error: 'stripe tier guard refused', code: 'TIER_GUARD_AMOUNT', signed: false } }],
    ['502 signed:false without a code (old pre-sign shape)', { status: 502, body: { error: 'stripe pre-sign step failed', signed: false } }],
    ['502 Coinbase read failure without signed (old signer)', { status: 502, body: { error: 'failed to fetch Coinbase payment: x' } }],
    ['502 Coinbase code with signed:true', { status: 502, body: { ...COINBASE_UNREADABLE, signed: true } }],
    ['502 Coinbase code with signed missing', { status: 502, body: { error: 'x', code: 'COINBASE_PAYMENT_UNREADABLE' } }],
    ['504 with the Coinbase code', { status: 504, body: COINBASE_UNREADABLE }],
  ] as const)('flag on: %s stays pay_invoice_unknown with the gate and reservation kept and one alert (unchanged)', async (_label, answer) => {
    const st = raceStub(T2, '105.00')
    st.orderStatus = 'payment_payout_completed'
    st.payAnswers.push(answer as { status: number; body: unknown; raw?: string })
    const { env, kv } = makeEnv({ ...TIERS, COINBASE_SETTLE_DAILY_CAP_USD: '5000' })
    const evt = ev('105.00')
    const res = await handleRozoWebhook(await signed(evt), env)
    expect((await res.json() as any).deferred).toBeUndefined()
    expect(st.payBodies).toHaveLength(1)
    expect(rec(kv).status).toBe('pay_invoice_unknown')
    expect(rec(kv).failureReason).toBe(`agentapi pay-invoice ${answer.status} (outcome unknown)`)
    expect(rec(kv).events.some((e) => e.kind === 'pay_invoice_order_unreadable')).toBe(false)
    expect((await readCoinbaseExecGate(env, PL))?.holder).toBe(evt.event_id)
    expect(await readDailySpentAtomic(env, new Date(), 'coinbase')).toBe(105_000_000n)
    expect((await casRead(env, `celo-retry:v1:${PL}`)).value).toBeNull()
    expect(st.dingtalk).toHaveLength(1)
    // A later event cannot pay while the outcome is unknown.
    await handleRozoWebhook(await signed(ev('105.00')), env)
    expect(st.payBodies).toHaveLength(1)
  })

  it('flag off: a 503 ORDER_UNREADABLE stays pay_invoice_unknown (the step-back is tiers-only)', async () => {
    const st = raceStub(LEGACY, '105.00')
    st.payAnswers.push({ status: 503, body: UNREADABLE })
    const { env, kv } = makeEnv()
    await handleFast(await signed(ev('105.00')), env)
    expect(st.payBodies).toHaveLength(1)
    expect(rec(kv).status).toBe('pay_invoice_unknown')
    expect(await readCoinbaseExecGate(env, PL)).not.toBeNull()
  })

  it.each(['ORDER_NOT_PAID_OUT', 'ALPHA_ORDER_NOT_PAID_OUT'])('recovers unsigned %s under the original gate', async code => {
    const st = raceStub(LEGACY, '105.00')
    st.orderStatus = 'payment_payout_completed'
    st.payAnswers.push({ status: 409, body: { code, signed: false } })
    const { env, kv } = makeEnv()
    const evt = ev('105.00')
    await handleFast(await signed(evt), env)
    expect(st.payBodies).toEqual([{ payment_id: PL }, { payment_id: PL }])
    expect(rec(kv).status).toBe('paid')
    expect((await readCoinbaseExecGate(env, PL))?.holder).toBe(evt.event_id)
    expect(st.dingtalk).toHaveLength(0)
  })

  it('exhausts two retries with one FAILED alert, including after webhook replay', async () => {
    const st = raceStub(LEGACY, '105.00')
    st.payAnswers.push(...Array(3).fill({ status: 409, body: NOT_PAID_OUT }))
    const { env, kv } = makeEnv()
    const evt = await signed(ev('105.00'))
    await handleFast(evt.clone(), env)
    await handleFast(evt, env)
    expect(rec(kv).status).toBe('failed_pay_invoice')
    expect(st.payBodies).toHaveLength(3)
    expect(st.dingtalk.filter(text => text.includes('FAILED'))).toHaveLength(1)
  })

  it.each([0, 1])('stops when Coinbase settles after %i calls', async settledAt => {
    const st = raceStub(LEGACY, '105.00')
    st.settledAtPayCount = settledAt
    st.payAnswers.push({ status: 409, body: NOT_PAID_OUT })
    const { env } = makeEnv()
    await handleFast(await signed(ev('105.00')), env)
    expect(st.payBodies).toHaveLength(settledAt)
    expect(await readCoinbaseExecGate(env, PL)).not.toBeNull()
  })

  it.each([
    [503, 'ORDER_NOT_PAID_OUT', 'pay_invoice_unknown'],
    [408, 'ORDER_NOT_PAID_OUT', 'pay_invoice_unknown'],
    [409, 'ORDER_UNDERPAID', 'failed_pay_invoice'],
  ] as const)('preserves a %i %s reply on retry', async (status, code, expected) => {
    const st = raceStub(LEGACY, '105.00')
    st.payAnswers.push({ status: 409, body: NOT_PAID_OUT }, { status, body: { code, signed: false } })
    const { env, kv } = makeEnv()
    await handleFast(await signed(ev('105.00')), env)
    expect(st.payBodies).toHaveLength(2)
    expect(rec(kv).status).toBe(expected)
    expect(await readCoinbaseExecGate(env, PL)).not.toBeNull()
  })

  it.each([
    [200, CAPTURED, 'paid'],
    [503, { error: 'outcome unknown' }, 'pay_invoice_unknown'],
    [409, { code: 'ORDER_UNDERPAID', signed: false }, 'failed_pay_invoice'],
  ] as const)('losing the final %i write preserves paying and blocks another send', async (status, body, finalStatus) => {
    const st = raceStub(LEGACY, '105.00')
    st.payAnswers.push({ status: 409, body: NOT_PAID_OUT }, { status, body })
    const { env, kv } = makeEnv()
    const put = kv.put.bind(kv)
    vi.spyOn(kv, 'put').mockImplementation(async (key, value) => {
      if (key === KEY && JSON.parse(value).status === finalStatus) throw new Error('interrupted before final save')
      return put(key, value)
    })
    await handleFast(await signed(ev('105.00')), env).catch(() => undefined)
    expect(rec(kv).status).toBe('paying')
    await handleFast(await signed(ev('105.00')), env)
    expect(st.payBodies).toHaveLength(2)
    expect(await readCoinbaseExecGate(env, PL)).not.toBeNull()
    if (finalStatus === 'failed_pay_invoice') {
      expect(st.dingtalk.filter(text => text.includes('FAILED'))).toHaveLength(1)
    }
  })

  it('does not start a signer call if paying could not be persisted', async () => {
    const st = raceStub(LEGACY, '105.00')
    const { env, kv } = makeEnv()
    const put = kv.put.bind(kv)
    vi.spyOn(kv, 'put').mockImplementation(async (key, value) => {
      if (key === KEY && JSON.parse(value).status === 'paying') throw new Error('interrupted before send')
      return put(key, value)
    })
    await handleFast(await signed(ev('105.00')), env).catch(() => undefined)
    expect(st.payBodies).toHaveLength(0)
    expect(await readCoinbaseExecGate(env, PL)).toBeNull()
  })
})
