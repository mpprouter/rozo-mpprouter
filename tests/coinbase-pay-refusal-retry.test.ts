/**
 * Automatic retry of a definite unsigned pay-invoice refusal
 * (webhook.ts PAY_REFUSAL_RETRYABLE_CODES, retryRefusedPayInvoice, driven by
 * the Coinbase cron sweep). Incident: order 0b70af8f, 2026-11-30, a 409
 * ORDER_UNDERPAID left the invoice stranded in terminal failed_pay_invoice.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  handleRozoWebhook,
  payRefusalRetryCode,
  payRefusalRetryKey,
  retryRefusedPayInvoice,
  saveRecordGuarded,
  PAY_REFUSAL_RETRY_DELAYS_MS,
  PAY_REFUSAL_RETRY_MAX_ATTEMPTS,
  type FulfillmentRecord,
} from '../src/routes/webhook'
import { sweepCoinbaseFulfillments } from '../src/routes/coinbase-sweep'
import { readCoinbaseExecGate } from '../src/routes/coinbase-exec-gate'
import { handleCoinbaseExecGateClear } from '../src/routes/coinbase-exec-gate-admin'
import { readInvoiceClaim } from '../src/routes/invoice-claim'
import { casRead, casUpdate } from '../src/routes/stripe-atomic'
import { CHECKOUT_CONTROL_KEY } from '../src/routes/checkout-control'
import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import { boundCoinbaseLink, boundRozoOrder } from './helpers/coinbase-binding'

const WEBHOOK_SECRET = 'test-webhook-secret'
const PL = 'pl_testRefusalRetry1'
const ROZO_ID = '11111111-2222-3333-4444-666666666666'
const KEY = `invoice-fulfillment:${PL}`
const MIN = 60 * 1000

const UNDERPAID = { error: "the order's delivered amount does not cover this invoice", code: 'ORDER_UNDERPAID', signed: false }
const CAPTURED_BODY = {
  success: true,
  mode: 'admin',
  coinbase: { success: true, protocolVersion: 'v3', session: { id: PL, status: 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED' }, captured: true },
}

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

function makeEnv() {
  const store = new Map<string, string>()
  const kv = {
    _store: store,
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
    list: async (opts: { prefix?: string }) => ({
      keys: [...store.keys()].filter((k) => !opts.prefix || k.startsWith(opts.prefix)).sort().map((name) => ({ name })),
      list_complete: true,
      cursor: undefined,
    }),
  }
  const env = {
    MPP_STORE: kv,
    ATOMIC_STORE: makeAtomicStoreMock(),
    ROZO_WEBHOOK_SECRET: WEBHOOK_SECRET,
    PAYINVOICE_ADMIN_SECRET: 'test-admin-secret',
    BASE_RPC_URL: 'https://rpc.test/primary',
    DINGTALK_ACCESS_TOKEN: 'dt-test-token',
    ROZO_INTENTS_API_KEY: 'test-rozo-key',
    ROZO_DELIVERED_REPORT_ENABLED: 'true',
  }
  return { env: env as unknown as Env, kv }
}

type PayAnswer = { status: number; body: unknown } | 'throw' | { raw: string; status: number }

function stub(payAnswers: PayAnswer[]) {
  const up = { coinbase: boundCoinbaseLink(PL) as Record<string, unknown> | null, payGate: null as Promise<void> | null }
  const calls = { pay: [] as any[], dingtalk: [] as string[], delivered: 0 }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('oapi.dingtalk.com')) {
        calls.dingtalk.push(JSON.parse(String(init?.body)).text.content)
        return Response.json({ errcode: 0 })
      }
      if (url.includes('agentapi.rozo.ai/pay-invoice')) {
        calls.pay.push(JSON.parse(String(init?.body)))
        if (up.payGate) await up.payGate
        const a = payAnswers.shift() ?? { status: 409, body: UNDERPAID }
        if (a === 'throw') throw new Error('The operation was aborted due to timeout')
        if ('raw' in a) return new Response(a.raw, { status: a.status })
        return new Response(JSON.stringify(a.body), { status: a.status })
      }
      if (url.includes('payments.coinbase.com/next-api/')) {
        if (!up.coinbase) return new Response('down', { status: 500 })
        return Response.json(up.coinbase)
      }
      if (url.includes('intentapiv4.rozo.ai') && url.endsWith('/delivered')) {
        calls.delivered++
        return new Response('{}', { status: 200 })
      }
      if (url.includes('intentapiv4.rozo.ai')) return Response.json(boundRozoOrder(ROZO_ID, PL))
      // Base RPC: funder balance 10 USDC.
      return Response.json({ jsonrpc: '2.0', id: 1, result: '0x' + (10_000_000n).toString(16) })
    }),
  )
  return { up, calls }
}

let seq = 0
function payoutEvent() {
  return {
    event_id: `evt-refusal-${++seq}`,
    type: 'payment_payout_completed',
    timestamp: new Date().toISOString(),
    data: {
      id: ROZO_ID,
      orderId: PL,
      status: 'payment_completed',
      source: { amount: '1.00', chainId: '8453', txHash: null },
      destination: { amount: '1.00', chainId: '8453', txHash: '0xdeadbeef' },
    },
  }
}

const rec = (kv: { _store: Map<string, string> }): FulfillmentRecord => JSON.parse(kv._store.get(KEY)!)

/** Webhook attempt refused with `answer`; returns the event that took the gate. */
async function refusedFirst(answer: PayAnswer, rest: PayAnswer[] = []) {
  const s = stub([answer, ...rest])
  const { env, kv } = makeEnv()
  const evt = payoutEvent()
  const res = await handleRozoWebhook(await signed(evt), env)
  expect(res.status).toBe(200)
  return { ...s, env, kv, evt }
}

/** A sweep tick `m` minutes after the refusal. */
const tick = (env: Env, m: number) => sweepCoinbaseFulfillments(env, Date.now() + m * MIN)

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('payRefusalRetryCode', () => {
  it('only a 4xx with signed:false and an allowlisted code is retryable', () => {
    expect(payRefusalRetryCode(409, UNDERPAID)).toBe('ORDER_UNDERPAID')
    expect(payRefusalRetryCode(409, { code: 'ORDER_NOT_PAID_OUT', signed: false })).toBe('ORDER_NOT_PAID_OUT')
    expect(payRefusalRetryCode(409, { code: 'ALPHA_ORDER_NOT_PAID_OUT', signed: false })).toBe('ALPHA_ORDER_NOT_PAID_OUT')
    // Ambiguous or not a definite unsigned refusal.
    expect(payRefusalRetryCode(500, UNDERPAID)).toBeNull()
    expect(payRefusalRetryCode(503, { code: 'ORDER_UNREADABLE', signed: false })).toBeNull()
    expect(payRefusalRetryCode(0, UNDERPAID)).toBeNull()
    expect(payRefusalRetryCode(408, UNDERPAID)).toBeNull()
    expect(payRefusalRetryCode(409, { code: 'ORDER_UNDERPAID' })).toBeNull()
    expect(payRefusalRetryCode(409, { code: 'ORDER_UNDERPAID', signed: true })).toBeNull()
    expect(payRefusalRetryCode(409, { raw: 'not json' })).toBeNull()
    expect(payRefusalRetryCode(409, null)).toBeNull()
    // Never retried: wrong invoice / blocked / tier disagreement.
    for (const code of ['ORDER_INVOICE_MISMATCH', 'ORDER_MISMATCH', 'ORDER_RECEIVER_BLOCKED', 'funder_tier_mismatch', 'funder_tier_refused', 'ORDER_NOT_FOUND']) {
      expect(payRefusalRetryCode(409, { code, signed: false }), code).toBeNull()
    }
  })
  it('max attempts and spacing are bounded (about 30 minutes)', () => {
    expect(PAY_REFUSAL_RETRY_DELAYS_MS.length).toBeGreaterThanOrEqual(PAY_REFUSAL_RETRY_MAX_ATTEMPTS)
    expect(PAY_REFUSAL_RETRY_DELAYS_MS.slice(0, PAY_REFUSAL_RETRY_MAX_ATTEMPTS).reduce((a, b) => a + b, 0)).toBe(30 * MIN)
  })
})

describe('webhook: a retryable unsigned refusal schedules a retry', () => {
  it('stays non-terminal, no alert, gate and claim kept, a later event never pays', async () => {
    const { env, kv, calls, evt } = await refusedFirst({ status: 409, body: UNDERPAID })
    const r = rec(kv)
    expect(r.status).toBe('pay_refused_retry')
    expect(r.payRefusalRetry?.attempts).toBe(0)
    expect(r.payRefusalRetry?.gateHolder).toBe(evt.event_id)
    expect(r.payRefusalRetry?.lastCode).toBe('ORDER_UNDERPAID')
    expect(r.events.some((e) => e.kind === 'pay_invoice_refused_retry_scheduled')).toBe(true)
    expect(calls.dingtalk).toHaveLength(0)
    expect((await readCoinbaseExecGate(env, PL))?.holder).toBe(evt.event_id)
    expect((await readInvoiceClaim(env, PL))?.channel).toBe('crypto')

    const again = await handleRozoWebhook(await signed(payoutEvent()), env)
    expect(((await again.json()) as any).pay_refusal_retry_pending).toBe(true)
    expect(calls.pay).toHaveLength(1)
    // Not due yet: a sweep right away does nothing.
    await tick(env, 0)
    expect(calls.pay).toHaveLength(1)
    expect(rec(kv).status).toBe('pay_refused_retry')
  })

  it('the exec gate admin clear refuses while the retry is pending', async () => {
    const { env, evt } = await refusedFirst({ status: 409, body: UNDERPAID })
    const res = await handleCoinbaseExecGateClear(
      new Request('https://router.test/admin/coinbase-exec-gate/clear', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-admin-secret': 'test-admin-secret' },
        body: JSON.stringify({ plId: PL, evidence: 'verified on Coinbase: link still unpaid', clearedBy: 'ops-test', expectedHolder: evt.event_id }),
      }),
      env,
    )
    expect(res.status).toBe(409)
    expect(await readCoinbaseExecGate(env, PL)).not.toBeNull()
  })
})

describe('sweep retry', () => {
  it('retry succeeds: paid, success event, delivery reported, same gate holder and same request body', async () => {
    const { env, kv, calls, evt } = await refusedFirst({ status: 409, body: UNDERPAID }, [{ status: 200, body: CAPTURED_BODY }])
    await tick(env, 3)
    const r = rec(kv)
    expect(r.status).toBe('paid')
    expect(r.events.some((e) => e.kind === 'pay_refusal_retry_succeeded')).toBe(true)
    expect(r.events.some((e) => e.kind === 'pay_refusal_retry_attempt')).toBe(true)
    expect(calls.pay).toHaveLength(2)
    expect(calls.pay[1]).toEqual(calls.pay[0])
    expect(calls.delivered).toBe(1)
    expect(calls.dingtalk).toHaveLength(0)
    expect((await readCoinbaseExecGate(env, PL))?.holder).toBe(evt.event_id)
    await tick(env, 60)
    expect(calls.pay).toHaveLength(2)
  })

  it('Coinbase already settled at retry time: stops without paying, terminal, one alert', async () => {
    const { env, kv, calls, up } = await refusedFirst({ status: 409, body: UNDERPAID })
    up.coinbase = boundCoinbaseLink(PL, '1.00', { usageCount: 1 })
    await tick(env, 3)
    expect(calls.pay).toHaveLength(1)
    const r = rec(kv)
    expect(r.status).toBe('failed_pay_invoice')
    expect(r.failureReason).toContain('already settled')
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.dingtalk[0]).toContain('Invoice fulfillment FAILED')
    await tick(env, 60)
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.pay).toHaveLength(1)
  })

  it('retries exhausted: bounded sends, then failed_pay_invoice and exactly one alert; gate holder never changes', async () => {
    const { env, kv, calls, evt } = await refusedFirst({ status: 409, body: UNDERPAID })
    let m = 0
    for (let i = 0; i < PAY_REFUSAL_RETRY_MAX_ATTEMPTS + 3; i++) {
      m += 11
      await tick(env, m)
      expect((await readCoinbaseExecGate(env, PL))?.holder).toBe(evt.event_id)
    }
    expect(calls.pay).toHaveLength(1 + PAY_REFUSAL_RETRY_MAX_ATTEMPTS)
    const r = rec(kv)
    expect(r.status).toBe('failed_pay_invoice')
    expect(r.payRefusalRetry?.attempts).toBe(PAY_REFUSAL_RETRY_MAX_ATTEMPTS)
    expect(r.events.filter((e) => e.kind === 'pay_refusal_retry_refused')).toHaveLength(PAY_REFUSAL_RETRY_MAX_ATTEMPTS - 1)
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.dingtalk[0]).toContain('Invoice fulfillment FAILED')
  })

  it('respects the spacing: a tick before the next attempt time sends nothing', async () => {
    const { env, kv, calls } = await refusedFirst({ status: 409, body: UNDERPAID })
    await tick(env, 3) // retry 1 refused, next in 4 min
    expect(calls.pay).toHaveLength(2)
    await tick(env, 5)
    expect(calls.pay).toHaveLength(2)
    await tick(env, 8)
    expect(calls.pay).toHaveLength(3)
    expect(rec(kv).payRefusalRetry?.attempts).toBe(2)
  })

  it('a retry answering 5xx is unknown: no further retries, gate kept', async () => {
    const { env, kv, calls } = await refusedFirst({ status: 409, body: UNDERPAID }, [{ status: 500, body: { error: 'boom' } }])
    await tick(env, 3)
    expect(rec(kv).status).toBe('pay_invoice_unknown')
    expect(calls.dingtalk.some((t) => t.includes('UNKNOWN'))).toBe(true)
    await tick(env, 60)
    expect(calls.pay).toHaveLength(2)
    expect(await readCoinbaseExecGate(env, PL)).not.toBeNull()
  })

  it('a retry answering a non-retryable unsigned refusal goes terminal with one alert', async () => {
    const { env, kv, calls } = await refusedFirst({ status: 409, body: UNDERPAID }, [
      { status: 409, body: { code: 'ORDER_INVOICE_MISMATCH', signed: false } },
    ])
    await tick(env, 3)
    expect(rec(kv).status).toBe('failed_pay_invoice')
    expect(calls.dingtalk).toHaveLength(1)
    await tick(env, 60)
    expect(calls.pay).toHaveLength(2)
  })

  it('checkout pause: no send and no attempt used', async () => {
    const { env, kv, calls } = await refusedFirst({ status: 409, body: UNDERPAID })
    await casUpdate(env, CHECKOUT_CONTROL_KEY, () => ({ op: 'set', value: JSON.stringify({ paused: true }), result: null }))
    await tick(env, 3)
    expect(calls.pay).toHaveLength(1)
    expect(rec(kv).payRefusalRetry?.attempts).toBe(0)
    expect(rec(kv).status).toBe('pay_refused_retry')
  })

  it('a different gate holder stops the retry without paying', async () => {
    const { env, kv, calls } = await refusedFirst({ status: 409, body: UNDERPAID })
    const r = rec(kv)
    r.payRefusalRetry!.gateHolder = 'someone-else'
    kv._store.set(KEY, JSON.stringify(r))
    await tick(env, 3)
    expect(calls.pay).toHaveLength(1)
    expect(rec(kv).status).toBe('failed_pay_invoice')
  })

  it('two overlapping runners send a given attempt once', async () => {
    const { env, calls, up } = await refusedFirst({ status: 409, body: UNDERPAID }, [{ status: 200, body: CAPTURED_BODY }])
    let release!: () => void
    up.payGate = new Promise<void>((r) => (release = r))
    const now = Date.now() + 3 * MIN
    const p1 = retryRefusedPayInvoice(env, PL, now)
    const p2 = retryRefusedPayInvoice(env, PL, now)
    await new Promise((r) => setTimeout(r, 20))
    release()
    await Promise.all([p1, p2])
    expect(calls.pay).toHaveLength(2)
  })
})

describe('in-flight retry coordination (codex P1 follow-ups)', () => {
  it('past the window, a runner cannot go terminal while another attempt is being sent', async () => {
    const { env, kv, calls, up } = await refusedFirst({ status: 409, body: UNDERPAID }, [{ status: 200, body: CAPTURED_BODY }])
    let release!: () => void
    up.payGate = new Promise<void>((r) => (release = r))
    const p1 = retryRefusedPayInvoice(env, PL, Date.now() + 3 * MIN)
    await new Promise((r) => setTimeout(r, 20))
    expect(calls.pay).toHaveLength(2) // attempt 1 is in flight
    // A stale runner reads a waiting copy whose 2 h window has ended (before
    // the hard deadline) while attempt 1 is a minute into its send.
    const stale = rec(kv)
    stale.status = 'pay_refused_retry'
    stale.payRefusalRetry!.firstRefusedAt = new Date(Date.now() - 125 * MIN).toISOString()
    const realGet = kv.get
    kv.get = async (k: string) => (k === KEY ? JSON.stringify(stale) : realGet(k))
    expect(await retryRefusedPayInvoice(env, PL, Date.now() + 4 * MIN)).toBeNull()
    kv.get = realGet
    expect(rec(kv).status).toBe('paying')
    expect(calls.dingtalk).toHaveLength(0)
    release()
    await p1
    expect(rec(kv).status).toBe('paid')
    expect(calls.pay).toHaveLength(2)
    expect(calls.dingtalk).toHaveLength(0)
  })

  it('a stale waiting write never replaces the paying of an in-flight retry', async () => {
    const { env, kv, up } = await refusedFirst({ status: 409, body: UNDERPAID }, ['throw'])
    const staleWaiting = rec(kv)
    let release!: () => void
    up.payGate = new Promise<void>((r) => (release = r))
    const p1 = retryRefusedPayInvoice(env, PL, Date.now() + 3 * MIN)
    await new Promise((r) => setTimeout(r, 20))
    expect(rec(kv).status).toBe('paying')
    // A webhook event that loaded the record before the retry started saves it.
    await saveRecordGuarded(env, PL, staleWaiting)
    expect(rec(kv).status).toBe('paying')
    release()
    await p1
    expect(rec(kv).status).toBe('pay_invoice_unknown')
  })

  it('the retry may still record its own refusal over its paying', async () => {
    const { env, kv } = await refusedFirst({ status: 409, body: UNDERPAID })
    await retryRefusedPayInvoice(env, PL, Date.now() + 3 * MIN)
    expect(rec(kv).status).toBe('pay_refused_retry')
    expect(rec(kv).payRefusalRetry?.attempts).toBe(1)
  })
})

describe('stranding bounds (codex round 2 follow-ups)', () => {
  const setSlot = (env: Env, slot: Record<string, unknown>) =>
    casUpdate(env, payRefusalRetryKey(PL), () => ({ op: 'set', value: JSON.stringify(slot), result: null }))
  const slotOf = async (env: Env) => JSON.parse((await casRead(env, payRefusalRetryKey(PL))).value as string)

  it('crash after a stale save (record waiting, DO sending): no send, then terminal with one alert at the hard deadline', async () => {
    const { env, kv, calls } = await refusedFirst({ status: 409, body: UNDERPAID })
    // Fresh `sending` slot for attempt 1 that the record never learned about.
    await setSlot(env, { n: 1, final: false, phase: 'sending', token: 'lost', at: new Date(Date.now() + 3 * MIN).toISOString() })
    await tick(env, 4)
    expect(calls.pay).toHaveLength(1)
    expect(rec(kv).status).toBe('pay_refused_retry')
    // At the hard deadline the unresolved send becomes an unknown outcome
    // (it may have signed): never failed_pay_invoice, never a send.
    await tick(env, 3 * 60 + 1)
    expect(rec(kv).status).toBe('pay_invoice_unknown')
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.dingtalk[0]).toContain('UNKNOWN')
    await tick(env, 3 * 60 + 2)
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.pay).toHaveLength(1)
  })

  it('crash before the DO done mark without a persisted outcome: unknown outcome, zero further sends', async () => {
    const { env, kv, calls } = await refusedFirst({ status: 409, body: UNDERPAID }, [{ status: 200, body: CAPTURED_BODY }])
    // Attempt 1 committed to send, the worker died before writing anything.
    await setSlot(env, { n: 1, final: false, phase: 'sending', token: 'lost', at: new Date(Date.now()).toISOString() })
    await tick(env, 10) // 10 min: possibly still in flight, nothing happens
    expect(calls.pay).toHaveLength(1)
    expect(rec(kv).status).toBe('pay_refused_retry')
    await tick(env, 20) // abandoned: unknown outcome, no send
    expect(rec(kv).status).toBe('pay_invoice_unknown')
    expect(rec(kv).events.some((e) => e.kind === 'pay_refusal_retry_send_abandoned')).toBe(true)
    expect(calls.dingtalk).toHaveLength(1)
    for (const m of [22, 30, 60]) await tick(env, m)
    // The signer is called at most once per attempt: the webhook attempt only.
    expect(calls.pay).toHaveLength(1)
    expect(await readCoinbaseExecGate(env, PL)).not.toBeNull()
    expect((await readInvoiceClaim(env, PL))?.channel).toBe('crypto')
  })

  it('lost done mark after a persisted refusal (a definite no-send): the next retry proceeds', async () => {
    const { env, kv, calls } = await refusedFirst({ status: 409, body: UNDERPAID }, [
      { status: 409, body: UNDERPAID },
      { status: 200, body: CAPTURED_BODY },
    ])
    await tick(env, 3)
    expect(rec(kv).payRefusalRetry?.attempts).toBe(1)
    const s = await slotOf(env)
    await setSlot(env, { ...s, phase: 'sending' }) // done mark lost
    await tick(env, 8)
    expect(calls.pay).toHaveLength(3)
    expect(rec(kv).status).toBe('paid')
  })

  it('a long checkout pause still ends terminal with one alert and never sends', async () => {
    const { env, kv, calls } = await refusedFirst({ status: 409, body: UNDERPAID })
    await casUpdate(env, CHECKOUT_CONTROL_KEY, () => ({ op: 'set', value: JSON.stringify({ paused: true }), result: null }))
    for (const m of [3, 30, 60, 119]) await tick(env, m)
    expect(rec(kv).status).toBe('pay_refused_retry')
    await tick(env, 121)
    expect(rec(kv).status).toBe('failed_pay_invoice')
    await tick(env, 3 * 60 + 5)
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.pay).toHaveLength(1)
  })

  it('hard deadline with the DO unreachable: terminal, alerted, noted in the event, never sends', async () => {
    const { env, kv, calls } = await refusedFirst({ status: 409, body: UNDERPAID })
    ;(env as any).ATOMIC_STORE = {
      idFromName: () => {
        throw new Error('DO down')
      },
      get: () => {
        throw new Error('DO down')
      },
    }
    await retryRefusedPayInvoice(env, PL, Date.now() + 3 * 60 * MIN + MIN)
    const r = rec(kv)
    expect(r.status).toBe('failed_pay_invoice')
    expect(r.events.some((e) => e.kind === 'pay_refusal_retry_gave_up' && (e.detail as any)?.final_mark_unavailable)).toBe(true)
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.pay).toHaveLength(1)
  })

  it('hard deadline, DO throwing, two overlapping sweeps: one terminal record, exactly one alert', async () => {
    const { env, kv, calls } = await refusedFirst({ status: 409, body: UNDERPAID })
    ;(env as any).ATOMIC_STORE = {
      idFromName: () => {
        throw new Error('DO down')
      },
      get: () => {
        throw new Error('DO down')
      },
    }
    const at = Date.now() + 3 * 60 * MIN + MIN
    await Promise.all([sweepCoinbaseFulfillments(env, at), sweepCoinbaseFulfillments(env, at)])
    expect(rec(kv).status).toBe('failed_pay_invoice')
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.dingtalk[0]).toContain('Invoice fulfillment FAILED')
    expect(calls.pay).toHaveLength(1)
  })
})

describe('unchanged behaviour', () => {
  const cases: Array<[string, PayAnswer, string]> = [
    ['transport error', 'throw', 'pay_invoice_unknown'],
    ['5xx with signed:false', { status: 503, body: { code: 'ORDER_UNREADABLE', signed: false } }, 'pay_invoice_unknown'],
    ['409 unparseable body', { raw: 'conflict', status: 409 }, 'failed_pay_invoice'],
    ['409 without signed', { status: 409, body: { code: 'ORDER_UNDERPAID' } }, 'failed_pay_invoice'],
    ['409 signed:true', { status: 409, body: { code: 'ORDER_UNDERPAID', signed: true } }, 'failed_pay_invoice'],
    ['409 non-retryable code', { status: 409, body: { code: 'ORDER_INVOICE_MISMATCH', signed: false } }, 'failed_pay_invoice'],
    ['403 receiver blocked', { status: 403, body: { code: 'ORDER_RECEIVER_BLOCKED', signed: false } }, 'failed_pay_invoice'],
  ]
  for (const [label, answer, status] of cases) {
    it(`${label} → ${status}, alerted once, never retried`, async () => {
      const { env, kv, calls } = await refusedFirst(answer)
      expect(rec(kv).status).toBe(status)
      expect(calls.dingtalk).toHaveLength(1)
      await tick(env, 3)
      await tick(env, 40)
      expect(calls.pay).toHaveLength(1)
      expect(rec(kv).payRefusalRetry).toBeUndefined()
    })
  }
})
