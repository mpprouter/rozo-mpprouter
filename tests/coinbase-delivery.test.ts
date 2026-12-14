/**
 * Coinbase fulfillment: capture-truth, execution gate, cron sweep, delivery
 * report, guarded saves, and removal of the shared reservation counter.
 *
 * Plan: ainative todos/20260926-openrouter-delivery-status.md (M1–M5).
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  handleRozoWebhook,
  payInvoiceCaptured,
  payInvoiceRefusedBeforeSend,
  saveRecordGuarded,
  type FulfillmentRecord,
} from '../src/routes/webhook'
import { sweepCoinbaseFulfillments } from '../src/routes/coinbase-sweep'
import { acquireCoinbaseExecGate, readCoinbaseExecGate } from '../src/routes/coinbase-exec-gate'
import { handleCoinbaseExecGateClear, coinbaseExecGateClearLogKey } from '../src/routes/coinbase-exec-gate-admin'
import { casRead } from '../src/routes/stripe-atomic'
import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import { boundCoinbaseLink, boundRozoOrder } from './helpers/coinbase-binding'

// ── helpers (same shape as webhook-alerts.test.ts) ─────────────────────────

const WEBHOOK_SECRET = 'test-webhook-secret'
const PL = 'pl_testDelivery1'
const ROZO_ID = '11111111-2222-3333-4444-555555555555'
const KEY = `invoice-fulfillment:${PL}`

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message))
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function signedWebhookRequest(evt: unknown): Promise<Request> {
  const body = JSON.stringify(evt)
  const ts = Date.now().toString()
  const sig = await hmacSha256Hex(WEBHOOK_SECRET, `${ts}.${body}`)
  return new Request('https://apiserver.mpprouter.dev/v1/services/rozo-agent-api/webhook', {
    method: 'POST',
    headers: { 'x-rozo-timestamp': ts, 'x-rozo-signature': `sha256=${sig}`, 'content-type': 'application/json' },
    body,
  })
}

function makeKvMock() {
  const store = new Map<string, string>()
  const touched: string[] = []
  return {
    _store: store,
    _touched: touched,
    get: async (k: string) => {
      touched.push(k)
      return store.get(k) ?? null
    },
    put: async (k: string, v: string, _opts?: unknown) => {
      touched.push(k)
      store.set(k, v)
    },
    delete: async (k: string) => {
      touched.push(k)
      store.delete(k)
    },
    list: async (opts: { prefix?: string; cursor?: string }) => {
      const keys = [...store.keys()]
        .filter((k) => !opts.prefix || k.startsWith(opts.prefix))
        .sort()
        .map((name) => ({ name }))
      return { keys, list_complete: true, cursor: undefined }
    },
  }
}

function makeEnv(overrides: Record<string, unknown> = {}) {
  const kv = makeKvMock()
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

const CAPTURED_BODY = {
  success: true,
  mode: 'admin',
  coinbase: {
    success: true,
    protocolVersion: 'v3',
    session: { id: PL, status: 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED' },
    captured: true,
  },
}
// Real live shape seen 2026-09-26: HTTP 200 but not captured.
const PENDING_BODY = {
  success: false,
  mode: 'admin',
  coinbase: {
    success: false,
    protocolVersion: 'v3',
    session: { id: PL, status: 'PAYMENT_SESSION_STATUS_CAPTURE_PENDING' },
    captured: false,
  },
}

interface Upstream {
  balanceAtomic: bigint
  payStatus: number
  payBody: unknown
  // Held pay-invoice responses (lets two events overlap inside `paying`).
  payGate?: Promise<void>
  // pay-invoice fetch throws (transport error / timeout) instead of answering.
  payThrows?: boolean
  // Coinbase public read: v1 link object, or null → HTTP 500.
  coinbase: Record<string, unknown> | null
  rozo: Record<string, unknown> | null
  deliveredStatus: number
  // Intercom POST /tickets: HTTP status, or 'throw' for a network error.
  intercom: number | 'throw'
  // Funder USDC transfers on a simulated 0.2 s Base chain (amount atomic, or
  // { amount, agoSec } seconds before now; a bare amount lands at
  // DEFAULT_TRANSFER_AGO_SEC, 4 s after the default 10 min old gate), or 'fail'.
  funderTransfers: Array<bigint | { amount: bigint; agoSec: number }> | 'fail'
}

const CHAIN_HEAD = 0x2000000
// Default exec gate age in adoption tests, and a transfer 4 s after it.
const GATE_AGO_MIN = 10
const DEFAULT_TRANSFER_AGO_SEC = GATE_AGO_MIN * 60 - 4

function stubFetch(cfg: Partial<Upstream> = {}) {
  const up: Upstream = {
    balanceAtomic: 10_000_000n,
    payStatus: 200,
    payBody: CAPTURED_BODY,
    coinbase: boundCoinbaseLink(PL),
    // Paid order bound to PL (order binding). payin_completed, so the sweep's
    // stuck check (payout_completed only) ignores it unless a test overrides.
    rozo: boundRozoOrder(ROZO_ID, PL, { status: 'payment_payin_completed' }),
    deliveredStatus: 200,
    intercom: 200,
    funderTransfers: [],
    ...cfg,
  }
  const calls = { getLogs: 0, pay: 0, coinbase: 0, rozoGet: 0, delivered: [] as Array<{ url: string; body: any; key: string | null }>, dingtalk: [] as string[], intercom: [] as Array<{ body: any; auth: string | null; version: string | null }> }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('oapi.dingtalk.com')) {
        calls.dingtalk.push(JSON.parse(String(init?.body)).text.content)
        return Response.json({ errcode: 0 })
      }
      if (url.includes('api.intercom.io/tickets')) {
        const headers = new Headers(init?.headers)
        calls.intercom.push({ body: JSON.parse(String(init?.body)), auth: headers.get('Authorization'), version: headers.get('Intercom-Version') })
        if (up.intercom === 'throw') throw new TypeError('network down')
        if (up.intercom !== 200) return Response.json({ type: 'error.list', errors: [{ code: 'server_error', message: 'boom' }] }, { status: up.intercom })
        return Response.json({ type: 'ticket', id: '777', ticket_id: '12' })
      }
      if (url.includes('agentapi.rozo.ai/pay-invoice')) {
        calls.pay++
        if (up.payGate) await up.payGate
        if (up.payThrows) throw new Error('The operation was aborted due to timeout')
        return new Response(JSON.stringify(up.payBody), { status: up.payStatus })
      }
      if (url.includes('payments.coinbase.com/next-api/')) {
        calls.coinbase++
        if (!up.coinbase) return new Response('down', { status: 500 })
        return Response.json(up.coinbase)
      }
      if (url.includes('intentapiv4.rozo.ai') && url.endsWith('/delivered')) {
        const headers = new Headers(init?.headers)
        calls.delivered.push({ url, body: JSON.parse(String(init?.body)), key: headers.get('X-API-Key') })
        return new Response('{}', { status: up.deliveredStatus })
      }
      if (url.includes('intentapiv4.rozo.ai')) {
        calls.rozoGet++
        if (!up.rozo) return new Response('nf', { status: 404 })
        return Response.json(up.rozo)
      }
      const rpcBody = init?.body ? JSON.parse(String(init.body)) : {}
      // Simulated Base chain: 5 blocks per second, head stamped now.
      const headSec = Math.floor(Date.now() / 1000)
      if (rpcBody.method === 'eth_getBlockByNumber') {
        const tag = rpcBody.params[0]
        const n = tag === 'latest' ? CHAIN_HEAD : Number(tag)
        const ts = headSec - Math.floor((CHAIN_HEAD - n) / 5)
        return Response.json({ jsonrpc: '2.0', id: 1, result: { number: '0x' + n.toString(16), timestamp: '0x' + ts.toString(16) } })
      }
      if (rpcBody.method === 'eth_getLogs') {
        calls.getLogs++
        if (up.funderTransfers === 'fail') return new Response('down', { status: 500 })
        const { fromBlock, toBlock } = rpcBody.params[0]
        const result = up.funderTransfers
          .map((t) => (typeof t === 'bigint' ? { amount: t, agoSec: DEFAULT_TRANSFER_AGO_SEC } : t))
          .map((t) => ({ data: '0x' + t.amount.toString(16).padStart(64, '0'), n: CHAIN_HEAD - t.agoSec * 5 }))
          .filter((t) => t.n >= Number(fromBlock) && t.n <= Number(toBlock))
          .map((t) => ({ data: t.data, blockNumber: '0x' + t.n.toString(16) }))
        return Response.json({ jsonrpc: '2.0', id: 1, result })
      }
      return Response.json({ jsonrpc: '2.0', id: 1, result: '0x' + up.balanceAtomic.toString(16) })
    }),
  )
  return { up, calls }
}

let seq = 0
function payoutEvent(type = 'payment_payout_completed') {
  return {
    event_id: `evt-delivery-${++seq}`,
    type,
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

function readRec(kv: ReturnType<typeof makeKvMock>, key = KEY): FulfillmentRecord {
  return JSON.parse(kv._store.get(key)!)
}

function seedRec(kv: ReturnType<typeof makeKvMock>, rec: Partial<FulfillmentRecord>, plId = PL) {
  const full: FulfillmentRecord = {
    status: 'payin_seen',
    pl_id: plId,
    rozoPaymentId: ROZO_ID,
    invoiceAmountAtomic: '1000000',
    funderBalanceAtomic: null,
    paidAt: null,
    payingAt: null,
    coinbaseResult: null,
    failureReason: null,
    webhookEventIds: [],
    events: [],
    ...rec,
  }
  kv._store.set(`invoice-fulfillment:${plId}`, JSON.stringify(full))
}

const MIN = 60 * 1000
const ago = (m: number) => new Date(Date.now() - m * MIN).toISOString()

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// ── M2: capture truth ───────────────────────────────────────────────────────

describe('payInvoiceCaptured', () => {
  it('reads captured / session status / v1 usage, not the HTTP status', () => {
    expect(payInvoiceCaptured(CAPTURED_BODY)).toBe(true)
    expect(payInvoiceCaptured(PENDING_BODY)).toBe(false)
    expect(payInvoiceCaptured({ coinbase: { session: { status: 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED' } } })).toBe(true)
    expect(payInvoiceCaptured({ coinbase: { protocolVersion: 'v1', link: { usageCount: 1, maxUsage: 1 }, captured: false } })).toBe(true)
    expect(payInvoiceCaptured({ ok: true })).toBe(false)
    expect(payInvoiceCaptured(null)).toBe(false)
  })
})

describe('webhook Coinbase settlement (M1/M2/M5)', () => {
  it('2xx + captured → paid, payingAt set, delivery reported to Rozo on 200', async () => {
    const { calls } = stubFetch()
    const { env, kv } = makeEnv()
    const waitUntil = vi.fn()
    const res = await handleRozoWebhook(await signedWebhookRequest(payoutEvent()), env, { waitUntil } as any)
    expect(res.status).toBe(200)
    // M1: the settlement promise is registered with waitUntil.
    expect(waitUntil).toHaveBeenCalledTimes(1)
    const rec = readRec(kv)
    expect(rec.status).toBe('paid')
    expect(rec.payingAt).toBeTruthy()
    expect(calls.pay).toBe(1)
    expect(calls.delivered).toHaveLength(1)
    expect(calls.delivered[0].url).toBe(
      `https://intentapiv4.rozo.ai/functions/v1/payment-api/payments/${ROZO_ID}/delivered`,
    )
    expect(calls.delivered[0].body).toEqual({ reference: PL })
    expect(calls.delivered[0].key).toBe('test-rozo-key')
    expect(rec.deliveredReported).toBe(true)
  })

  it('2xx + CAPTURE_PENDING → capture_pending; a later payout event never calls pay-invoice again', async () => {
    const { calls } = stubFetch({ payBody: PENDING_BODY })
    const { env, kv } = makeEnv()
    await handleRozoWebhook(await signedWebhookRequest(payoutEvent()), env)
    expect(readRec(kv).status).toBe('capture_pending')
    expect(calls.pay).toBe(1)
    expect(calls.delivered).toHaveLength(0)

    const res2 = await handleRozoWebhook(await signedWebhookRequest(payoutEvent()), env)
    expect(((await res2.json()) as any).alreadyTerminal).toBe('capture_pending')
    expect(calls.pay).toBe(1)
  })

  it('exec gate: two concurrent payout events for the same link → pay-invoice called once', async () => {
    let release!: () => void
    const payGate = new Promise<void>((r) => (release = r))
    const { calls } = stubFetch({ payGate })
    const { env, kv } = makeEnv()
    // Model KV eventual consistency: until pay-invoice answers, reads of the
    // record see nothing, so neither request sees the other's `paying`.
    let stale = true
    const realGet = kv.get
    kv.get = async (k: string) => (stale && k === KEY ? null : realGet(k))
    const p1 = handleRozoWebhook(await signedWebhookRequest(payoutEvent()), env)
    const p2 = handleRozoWebhook(await signedWebhookRequest(payoutEvent()), env)
    // Let both requests run up to (and one of them into) pay-invoice.
    await new Promise((r) => setTimeout(r, 20))
    stale = false
    release()
    const bodies = (await Promise.all([p1, p2])).map((r) => r.json())
    const out = (await Promise.all(bodies)) as any[]
    expect(calls.pay).toBe(1)
    // Both events read the record before either wrote `paying` (KV is not
    // atomic), so the loser is stopped by the exec gate, not the KV status.
    expect(out.filter((b) => b.exec_gate_held)).toHaveLength(1)
    expect(readRec(kv).status).toBe('paid')
  })

  it('exec gate: a later event after a lost KV update (record back to payin_seen) does not pay again', async () => {
    const { calls } = stubFetch()
    const { env, kv } = makeEnv()
    const first = payoutEvent()
    await handleRozoWebhook(await signedWebhookRequest(first), env)
    expect(calls.pay).toBe(1)
    // Simulate KV non-atomicity: the record is rolled back by a stale writer.
    seedRec(kv, { status: 'payin_seen' })
    const res = await handleRozoWebhook(await signedWebhookRequest(payoutEvent()), env)
    expect(((await res.json()) as any).exec_gate_held).toBe(true)
    expect(calls.pay).toBe(1)
    expect(readRec(kv).events.some((e) => e.kind === 'exec_gate_held')).toBe(true)
    expect((await readCoinbaseExecGate(env, PL))?.holder).toBe(first.event_id)
  })

  it('balance check uses the real funder balance only (no reservation counter)', async () => {
    const { calls } = stubFetch({ balanceAtomic: 1_000_000n })
    const { env, kv } = makeEnv()
    // A stale value in the old counter key must not block the payment.
    kv._store.set('funder-reserved-atomic', '165980000')
    await handleRozoWebhook(await signedWebhookRequest(payoutEvent()), env)
    expect(calls.pay).toBe(1)
    expect(readRec(kv).status).toBe('paid')
  })
})

// ── saveRecordGuarded ───────────────────────────────────────────────────────

// ── G3: definite refusal vs unknown outcome after pay-invoice ───────────────

describe('pay-invoice outcome split: refused (failed_pay_invoice) vs unknown (pay_invoice_unknown)', () => {
  it('payInvoiceRefusedBeforeSend: only 4xx refusals, never timeouts, 5xx or transport errors', () => {
    for (const s of [400, 401, 403, 404, 409, 410, 422, 429]) expect(payInvoiceRefusedBeforeSend(s)).toBe(true)
    for (const s of [0, 200, 302, 408, 499, 500, 502, 503, 504, 546]) expect(payInvoiceRefusedBeforeSend(s)).toBe(false)
  })

  for (const status of [400, 409, 410, 422]) {
    it(`pay-invoice ${status} → failed_pay_invoice (nothing paid); gate stays held, a later event never pays`, async () => {
      const { calls } = stubFetch({ payStatus: status, payBody: { error: 'refused' } })
      const { env, kv } = makeEnv()
      const res = await handleRozoWebhook(await signedWebhookRequest(payoutEvent()), env)
      expect(((await res.json()) as any).status).toBe('failed_pay_invoice')
      const rec = readRec(kv)
      expect(rec.status).toBe('failed_pay_invoice')
      expect(rec.events.some((e) => e.kind === 'pay_invoice_failed')).toBe(true)
      // The answer is bound to this acquisition of the gate (holder id + at),
      // the evidence the approved re-pay entry point requires.
      const gateNow = await readCoinbaseExecGate(env, PL)
      const failed = rec.events.find((e) => e.kind === 'pay_invoice_failed')!.detail as any
      expect(failed.gate_holder).toBe(gateNow!.holder)
      expect(failed.gate_at).toBe(gateNow!.at)
      expect(calls.dingtalk).toHaveLength(1)
      expect(calls.dingtalk[0]).toContain('FAILED')
      expect(await readCoinbaseExecGate(env, PL)).not.toBeNull()
      await handleRozoWebhook(await signedWebhookRequest(payoutEvent()), env)
      expect(calls.pay).toBe(1)
    })
  }

  const unknownCases: Array<[string, Partial<Upstream>]> = [
    ['transport error / timeout (fetch throws)', { payThrows: true }],
    ['408 request timeout', { payStatus: 408, payBody: { error: 'timeout' } }],
    ['500', { payStatus: 500, payBody: { error: 'coinbase pay failed (admin mode): boom' } }],
    ['502', { payStatus: 502, payBody: { error: 'bad gateway' } }],
    ['504', { payStatus: 504, payBody: { raw: 'gateway timeout' } }],
  ]
  for (const [label, cfg] of unknownCases) {
    it(`pay-invoice ${label} → pay_invoice_unknown; never re-paid, gate never released`, async () => {
      const { calls } = stubFetch(cfg)
      const { env, kv } = makeEnv()
      const res = await handleRozoWebhook(await signedWebhookRequest(payoutEvent()), env)
      expect(((await res.json()) as any).status).toBe('pay_invoice_unknown')
      const rec = readRec(kv)
      expect(rec.status).toBe('pay_invoice_unknown')
      expect(rec.failureReason).toContain('outcome unknown')
      expect(rec.events.some((e) => e.kind === 'pay_invoice_unknown')).toBe(true)
      const unknownDetail = rec.events.find((e) => e.kind === 'pay_invoice_unknown')!.detail as any
      const heldGate = await readCoinbaseExecGate(env, PL)
      expect(unknownDetail.gate_holder).toBe(heldGate!.holder)
      expect(unknownDetail.gate_at).toBe(heldGate!.at)
      expect(calls.pay).toBe(1)
      expect(calls.dingtalk).toHaveLength(1)
      expect(calls.dingtalk[0]).toContain('UNKNOWN')
      expect(calls.dingtalk[0]).toContain('Do NOT re-pay')
      expect(await readCoinbaseExecGate(env, PL)).not.toBeNull()

      // Replays of both settle events stay terminal and never pay again.
      for (const type of ['payment_payout_completed', 'payment_payin_completed']) {
        const again = await handleRozoWebhook(await signedWebhookRequest(payoutEvent(type)), env)
        expect(((await again.json()) as any).alreadyTerminal).toBe('pay_invoice_unknown')
      }
      expect(calls.pay).toBe(1)
      expect(await readCoinbaseExecGate(env, PL)).not.toBeNull()
    })
  }

  it('an unknown outcome is never lowered back to a pre-pay state', async () => {
    const { env, kv } = makeEnv()
    seedRec(kv, { status: 'pay_invoice_unknown' })
    for (const st of ['paying', 'payin_seen', 'failed_insufficient_balance'] as const) {
      await saveRecordGuarded(env, PL, { ...readRec(kv), status: st })
      expect(readRec(kv).status).toBe('pay_invoice_unknown')
    }
  })

  it('sweep: unknown + Coinbase settled → paid and delivery reported; no pay, gate kept', async () => {
    const { calls, up } = stubFetch({ payStatus: 502, payBody: { error: 'bad gateway' } })
    const { env, kv } = makeEnv()
    await handleRozoWebhook(await signedWebhookRequest(payoutEvent()), env)
    expect(readRec(kv).status).toBe('pay_invoice_unknown')
    up.coinbase = { ...boundCoinbaseLink(PL), status: 'COMPLETED', usageCount: 1, maxUsage: 1 }
    await sweepCoinbaseFulfillments(env)
    const rec = readRec(kv)
    expect(rec.status).toBe('paid')
    expect(rec.events.some((e) => e.kind === 'sweep_coinbase_settled' && (e.detail as any)?.from === 'pay_invoice_unknown')).toBe(true)
    expect(rec.deliveredReported).toBe(true)
    expect(calls.pay).toBe(1)
    expect(await readCoinbaseExecGate(env, PL)).not.toBeNull()
  })

  it('sweep: unknown + Coinbase still unpaid → stays unknown inside 30 min, then manual_review + one alert; never paid', async () => {
    const { calls } = stubFetch({ coinbase: boundCoinbaseLink(PL) })
    const { env, kv } = makeEnv()
    await acquireCoinbaseExecGate(env, PL, 'evt-1')
    seedRec(kv, { status: 'pay_invoice_unknown', payingAt: ago(5) })
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).status).toBe('pay_invoice_unknown')
    expect(calls.coinbase).toBe(1)
    expect(calls.dingtalk).toHaveLength(0)

    seedRec(kv, { ...readRec(kv), payingAt: ago(31) })
    await sweepCoinbaseFulfillments(env)
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).status).toBe('manual_review')
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.dingtalk[0]).toContain('NEVER retried automatically')
    expect(calls.pay).toBe(0)
    expect((await readCoinbaseExecGate(env, PL))?.holder).toBe('evt-1')
  })

  it('sweep: unknown + Coinbase failed/expired → manual_review immediately; never paid', async () => {
    const { calls } = stubFetch({ coinbase: { paymentSessionId: PL, status: 'PAYMENT_SESSION_STATUS_CAPTURE_FAILED', expiresAt: new Date(Date.now() + 86400_000).toISOString() } })
    const { env, kv } = makeEnv()
    seedRec(kv, { status: 'pay_invoice_unknown', payingAt: ago(2) })
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).status).toBe('manual_review')
    expect(calls.pay).toBe(0)
  })

  it('sweep: unknown + Coinbase read fails → stays unknown (alert only after 30 min of failures); never paid', async () => {
    const { calls } = stubFetch({ coinbase: null })
    const { env, kv } = makeEnv()
    await acquireCoinbaseExecGate(env, PL, 'evt-1')
    seedRec(kv, { status: 'pay_invoice_unknown', payingAt: ago(45) })
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).status).toBe('pay_invoice_unknown')
    expect(calls.dingtalk).toHaveLength(0)
    seedRec(kv, { ...readRec(kv), coinbaseQueryFailingSince: ago(31) })
    await sweepCoinbaseFulfillments(env)
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).status).toBe('pay_invoice_unknown')
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.pay).toBe(0)
    expect((await readCoinbaseExecGate(env, PL))?.holder).toBe('evt-1')
  })
})

describe('saveRecordGuarded', () => {
  it('never downgrades paid; merges events; deliveredReported only goes false → true', async () => {
    const { env, kv } = makeEnv()
    seedRec(kv, { status: 'paid', paidAt: ago(1), deliveredReported: true, events: [{ kind: 'a', at: ago(2) }] })
    const stale = { ...readRec(kv), status: 'paying' as const, deliveredReported: false, events: [{ kind: 'b', at: ago(1) }] }
    const out = await saveRecordGuarded(env, PL, stale)
    expect(out.status).toBe('paid')
    const rec = readRec(kv)
    expect(rec.status).toBe('paid')
    expect(rec.deliveredReported).toBe(true)
    expect(rec.events.map((e) => e.kind)).toEqual(['a', 'b'])
  })

  it('never lowers the status rank between terminal states', async () => {
    const { env, kv } = makeEnv()
    // Stale capture_pending (rank 2) over manual_review (rank 3) → manual_review kept.
    seedRec(kv, { status: 'manual_review', alertedManualReview: true })
    await saveRecordGuarded(env, PL, { ...readRec(kv), status: 'capture_pending', alertedManualReview: false })
    expect(readRec(kv).status).toBe('manual_review')
    expect(readRec(kv).alertedManualReview).toBe(true)
    // Equal rank 3: failed_pay_invoice does not replace manual_review.
    await saveRecordGuarded(env, PL, { ...readRec(kv), status: 'failed_pay_invoice' })
    expect(readRec(kv).status).toBe('manual_review')
    // paid (rank 4) is never downgraded by anything.
    for (const st of ['manual_review', 'failed_pay_invoice', 'claimed_by_other_channel', 'capture_pending', 'pay_invoice_unknown', 'paying', 'payin_seen'] as const) {
      seedRec(kv, { status: 'paid' })
      await saveRecordGuarded(env, PL, { ...readRec(kv), status: st })
      expect(readRec(kv).status).toBe('paid')
    }
    // Rank 0 transitions still work: payin_seen → failed_insufficient_balance.
    seedRec(kv, { status: 'payin_seen' })
    await saveRecordGuarded(env, PL, { ...readRec(kv), status: 'failed_insufficient_balance' })
    expect(readRec(kv).status).toBe('failed_insufficient_balance')
  })

  it('a terminal stored status wins over a non-terminal write, a terminal write goes through', async () => {
    const { env, kv } = makeEnv()
    seedRec(kv, { status: 'capture_pending' })
    await saveRecordGuarded(env, PL, { ...readRec(kv), status: 'payin_seen' })
    expect(readRec(kv).status).toBe('capture_pending')
    await saveRecordGuarded(env, PL, { ...readRec(kv), status: 'manual_review' })
    expect(readRec(kv).status).toBe('manual_review')
  })
})

// ── M3: cron sweep ──────────────────────────────────────────────────────────

describe('sweepCoinbaseFulfillments', () => {
  it('paying > 10 min + Coinbase settled → paid, delivery reported, never calls pay-invoice', async () => {
    const { calls } = stubFetch({ coinbase: { id: PL, status: 'COMPLETED', usageCount: 1, maxUsage: 1 } })
    const { env, kv } = makeEnv()
    seedRec(kv, { status: 'paying', payingAt: ago(11) })
    await sweepCoinbaseFulfillments(env)
    const rec = readRec(kv)
    expect(rec.status).toBe('paid')
    expect(rec.deliveredReported).toBe(true)
    expect(calls.pay).toBe(0)
  })

  it('paying < 10 min is left alone (no Coinbase read)', async () => {
    const { calls } = stubFetch()
    const { env, kv } = makeEnv()
    seedRec(kv, { status: 'paying', payingAt: ago(3) })
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).status).toBe('paying')
    expect(calls.coinbase).toBe(0)
    expect(calls.pay).toBe(0)
  })

  it('capture_pending still pending > 30 min → manual_review + exactly one NOT-delivered alert', async () => {
    const { calls } = stubFetch({
      coinbase: { paymentSessionId: PL, status: 'PAYMENT_SESSION_STATUS_CAPTURE_PENDING', expiresAt: new Date(Date.now() + 86400_000).toISOString() },
    })
    const { env, kv } = makeEnv()
    seedRec(kv, { status: 'capture_pending', payingAt: ago(31) })
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).status).toBe('manual_review')
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.dingtalk[0]).toContain('NOT delivered')
    expect(calls.dingtalk[0]).not.toContain(ROZO_ID)
    await sweepCoinbaseFulfillments(env)
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.pay).toBe(0)
  })

  it('capture_pending with Coinbase failure status → manual_review immediately', async () => {
    stubFetch({ coinbase: { paymentSessionId: PL, status: 'PAYMENT_SESSION_STATUS_CAPTURE_FAILED', expiresAt: new Date(Date.now() + 86400_000).toISOString() } })
    const { env, kv } = makeEnv()
    seedRec(kv, { status: 'capture_pending', payingAt: ago(2) })
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).status).toBe('manual_review')
  })

  it('Coinbase query failure → no state change, no alert until failing > 30 min', async () => {
    const { calls } = stubFetch({ coinbase: null })
    const { env, kv } = makeEnv()
    seedRec(kv, { status: 'capture_pending', payingAt: ago(40) })
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).status).toBe('capture_pending')
    expect(calls.dingtalk).toHaveLength(0)
    // Failing since 31 minutes ago → one alert, still no state change.
    seedRec(kv, { ...readRec(kv), coinbaseQueryFailingSince: ago(31) })
    await sweepCoinbaseFulfillments(env)
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).status).toBe('capture_pending')
    expect(calls.dingtalk).toHaveLength(1)
  })

  it('payin_seen + Rozo payout_completed + unsettled link → one alert, no pay-invoice call', async () => {
    const { calls } = stubFetch({
      rozo: { id: ROZO_ID, status: 'payment_payout_completed', destination: { confirmedAt: ago(15) } },
    })
    const { env, kv } = makeEnv()
    seedRec(kv, { status: 'payin_seen', events: [{ kind: 'payment_payin_completed', at: ago(20) }] })
    await sweepCoinbaseFulfillments(env)
    expect(calls.pay).toBe(0)
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.dingtalk[0]).toContain('NOT delivered')
    expect(readRec(kv).alertedStuck).toBe(true)
    expect(readRec(kv).status).toBe('payin_seen')
    await sweepCoinbaseFulfillments(env)
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.pay).toBe(0)
  })

  const settledLink = { id: PL, status: 'COMPLETED', usageCount: 1, maxUsage: 1, maxAmount: '1.00' }
  const payoutDone = { id: ROZO_ID, status: 'payment_payout_completed', destination: { confirmedAt: ago(15) } }

  it('payin_seen + gate held by this order + funder transfer on-chain + Coinbase settled → paid, delivery reported, no alert, no pay', async () => {
    const { calls } = stubFetch({ coinbase: settledLink, rozo: payoutDone, funderTransfers: [500n, 1_000_000n] })
    const { env, kv } = makeEnv()
    await acquireCoinbaseExecGate(env, PL, 'evt-lost-write', new Date(Date.now() - GATE_AGO_MIN * MIN), ROZO_ID)
    seedRec(kv, { status: 'payin_seen', events: [{ kind: 'payment_payin_completed', at: ago(20) }] })
    await sweepCoinbaseFulfillments(env)
    const rec = readRec(kv)
    expect(rec.status).toBe('paid')
    expect(rec.deliveredReported).toBe(true)
    expect(calls.delivered).toHaveLength(1)
    expect(calls.pay).toBe(0)
    expect(calls.dingtalk).toHaveLength(0)
  })

  it('webhook stores the Rozo order id on the exec gate', async () => {
    stubFetch()
    const { env } = makeEnv()
    await handleRozoWebhook(await signedWebhookRequest(payoutEvent()), env)
    expect((await readCoinbaseExecGate(env, PL))?.rozoPaymentId).toBe(ROZO_ID)
  })

  for (const [name, gate, extra, transfers] of [
    ['no exec gate (someone else paid)', null, {}, [1_000_000n]],
    ['coupon holds the gate', { holder: 'coupon:ABC', order: ROZO_ID }, {}, [1_000_000n]],
    ['gate has no order id (pre-fix gate)', { holder: 'evt-x', order: undefined }, {}, [1_000_000n]],
    ['gate held by a sibling order (lost sibling write)', { holder: 'evt-x', order: 'sibling-order' }, {}, [1_000_000n]],
    ['another Rozo order settled the link', { holder: 'evt-x', order: ROZO_ID }, { settlingRozoPaymentId: 'other-order' }, [1_000_000n]],
    ['duplicate orders recorded', { holder: 'evt-x', order: ROZO_ID }, { duplicateRozoPaymentIds: ['dup-order'] }, [1_000_000n]],
    ['no funder transfer on-chain (user paid Coinbase directly / request failed)', { holder: 'evt-x', order: ROZO_ID }, {}, []],
    ['funder transfer of a different amount only', { holder: 'evt-x', order: ROZO_ID }, {}, [999_999n]],
    ['funder transfer older than the window (gate 20 min before it)', { holder: 'evt-x', order: ROZO_ID, at: 20 }, {}, [1_000_000n]],
    ['two same-amount funder transfers in the window (ambiguous)', { holder: 'evt-x', order: ROZO_ID }, {}, [1_000_000n, 1_000_000n]],
    ['on-chain read fails (unknown)', { holder: 'evt-x', order: ROZO_ID }, {}, 'fail'],
  ] as const) {
    it(`payin_seen + Coinbase settled but ${name} → left alone`, async () => {
      const { calls } = stubFetch({ coinbase: settledLink, rozo: payoutDone, funderTransfers: transfers as any })
      const { env, kv } = makeEnv()
      if (gate) await acquireCoinbaseExecGate(env, PL, gate.holder, new Date(Date.now() - ((gate as any).at ?? GATE_AGO_MIN) * MIN), gate.order)
      seedRec(kv, { status: 'payin_seen', events: [{ kind: 'payment_payin_completed', at: ago(20) }], ...extra })
      await sweepCoinbaseFulfillments(env)
      expect(readRec(kv).status).toBe('payin_seen')
      expect(calls.delivered).toHaveLength(0)
      expect(calls.pay).toBe(0)
      expect(calls.dingtalk).toHaveLength(0)
    })
  }

  // 4de56fc1 (2026-11-29): v3 session, 0.2 s blocks, the shared funder paid
  // another same-priced invoice minutes later. Coinbase `updatedAt` (capture
  // time) bounds the window so only this order's transfer counts.
  describe('adoption bounded by the v3 capture time', () => {
    const v3Settled = (captureAgoSec: number) => ({
      paymentSessionId: PL,
      status: 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED',
      amount: '1.00',
      asset: 'USD',
      updatedAt: new Date(Date.now() - captureAgoSec * 1000).toISOString(),
    })
    const gateSec = GATE_AGO_MIN * 60

    async function run(coinbase: Record<string, unknown>, funderTransfers: Upstream['funderTransfers'], gateAgoSec = gateSec) {
      const { calls } = stubFetch({ coinbase, rozo: payoutDone, funderTransfers })
      const { env, kv } = makeEnv()
      await acquireCoinbaseExecGate(env, PL, 'evt-lost-write', new Date(Date.now() - gateAgoSec * 1000), ROZO_ID)
      seedRec(kv, { status: 'payin_seen', events: [{ kind: 'payment_payin_completed', at: ago(20) }] })
      await sweepCoinbaseFulfillments(env)
      return { calls, rec: readRec(kv) }
    }

    it('two same-amount transfers in 5 min, capture between them → paid (only the first counts)', async () => {
      const { rec, calls } = await run(v3Settled(gateSec - 8), [
        { amount: 1_000_000n, agoSec: gateSec - 4 },
        { amount: 1_000_000n, agoSec: gateSec - 170 },
      ])
      expect(rec.status).toBe('paid')
      expect(rec.events.at(-2)?.detail).toMatchObject({ capture_bounded: true })
      expect(calls.delivered).toHaveLength(1)
      expect(calls.pay).toBe(0)
    })

    it('two same-amount transfers both before capture + slack → left alone', async () => {
      const { rec, calls } = await run(v3Settled(gateSec - 30), [
        { amount: 1_000_000n, agoSec: gateSec - 4 },
        { amount: 1_000_000n, agoSec: gateSec - 20 },
      ])
      expect(rec.status).toBe('payin_seen')
      expect(calls.delivered).toHaveLength(0)
      expect(calls.pay).toBe(0)
    })

    it('capture long before the gate (someone else paid) → no chain read, left alone', async () => {
      const { rec, calls } = await run(v3Settled(gateSec + 600), [{ amount: 1_000_000n, agoSec: gateSec - 4 }])
      expect(rec.status).toBe('payin_seen')
      expect(calls.getLogs).toBe(0)
    })

    it('v1 link (no capture time) with two same-amount transfers in the window → left alone', async () => {
      const { rec } = await run(settledLink, [
        { amount: 1_000_000n, agoSec: gateSec - 4 },
        { amount: 1_000_000n, agoSec: gateSec - 170 },
      ])
      expect(rec.status).toBe('payin_seen')
    })

    it('found hours after the gate on a 0.2 s chain → paid', async () => {
      const g = 3 * 3600
      const { rec } = await run(v3Settled(g - 8), [{ amount: 1_000_000n, agoSec: g - 4 }], g)
      expect(rec.status).toBe('paid')
    })
  })

  it('delivery is marked reported only on HTTP 200; alerts once after 5 failures', async () => {
    const { up, calls } = stubFetch({
      coinbase: { id: PL, status: 'COMPLETED', usageCount: 1, maxUsage: 1 },
      deliveredStatus: 409,
    })
    const { env, kv } = makeEnv()
    // 409 after the 2h pending window counts as a real failure.
    seedRec(kv, { status: 'paid', paidAt: ago(180) })
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).deliveredReported).toBeFalsy()
    expect(readRec(kv).deliveredReportAttempts).toBe(1)

    up.deliveredStatus = 200
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).deliveredReported).toBe(true)
    expect(calls.delivered).toHaveLength(2)

    // Give-up path: 5 failures → one alert, then no further attempts.
    seedRec(kv, { status: 'paid', paidAt: ago(5), deliveredReportAttempts: 4 }, 'pl_testDelivery2')
    up.deliveredStatus = 500
    await sweepCoinbaseFulfillments(env)
    await sweepCoinbaseFulfillments(env)
    const r2 = readRec(kv, 'invoice-fulfillment:pl_testDelivery2')
    expect(r2.deliveredReportAttempts).toBe(5)
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.pay).toBe(0)
  })

  it('a 409 shortly after paid is waiting for the Rozo payout: not counted, never alerted', async () => {
    const { up, calls } = stubFetch({
      coinbase: { id: PL, status: 'COMPLETED', usageCount: 1, maxUsage: 1 },
      deliveredStatus: 409,
    })
    const { env, kv } = makeEnv()
    seedRec(kv, { status: 'paid', paidAt: ago(30), deliveredReportAttempts: 4 })
    // Simulate 2-minute cron ticks over 24 minutes.
    const t0 = Date.now()
    for (let i = 0; i < 12; i++) await sweepCoinbaseFulfillments(env, t0 + i * 2 * 60_000)
    // Re-asked every 6 min (ticks 0, 3, 6, 9), never counted.
    expect(calls.delivered).toHaveLength(4)
    expect(readRec(kv).deliveredReportAttempts).toBe(4)
    expect(readRec(kv).alertedDeliveredGiveUp).toBeFalsy()
    expect(calls.dingtalk).toHaveLength(0)

    // Rozo payout completes → next due tick's report is accepted.
    up.deliveredStatus = 200
    await sweepCoinbaseFulfillments(env, t0 + 30 * 60_000)
    expect(readRec(kv).deliveredReported).toBe(true)
    expect(calls.dingtalk).toHaveLength(0)
    expect(calls.pay).toBe(0)
  })

  it('pending delivered reports rotate instead of holding the per-run budget', async () => {
    stubFetch({
      coinbase: { id: PL, status: 'COMPLETED', usageCount: 1, maxUsage: 1 },
      deliveredStatus: 409,
    })
    const { env, kv } = makeEnv()
    const ids = Array.from({ length: 30 }, (_, i) => `pl_testPending${String(i).padStart(2, '0')}`)
    for (const id of ids) seedRec(kv, { status: 'paid', paidAt: ago(10) }, id)
    const t0 = Date.now()
    await sweepCoinbaseFulfillments(env, t0)
    await sweepCoinbaseFulfillments(env, t0 + 2 * 60_000)
    // Two ticks cover all 30 records (20 + 10): the first 20 wait their recheck.
    for (const id of ids) {
      expect(readRec(kv, `invoice-fulfillment:${id}`).deliveredPendingAt).toBeTruthy()
      expect(readRec(kv, `invoice-fulfillment:${id}`).deliveredReportAttempts ?? 0).toBe(0)
    }
  })

  it('a non-409 failure inside the window still counts', async () => {
    const { calls } = stubFetch({
      coinbase: { id: PL, status: 'COMPLETED', usageCount: 1, maxUsage: 1 },
      deliveredStatus: 500,
    })
    const { env, kv } = makeEnv()
    seedRec(kv, { status: 'paid', paidAt: ago(5) })
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).deliveredReportAttempts).toBe(1)
    expect(calls.pay).toBe(0)
  })

  it('delivery reporting is off unless ROZO_DELIVERED_REPORT_ENABLED=true (no POST, no attempts)', async () => {
    const { calls, up } = stubFetch()
    const { env, kv } = makeEnv({ ROZO_DELIVERED_REPORT_ENABLED: undefined })
    await handleRozoWebhook(await signedWebhookRequest(payoutEvent()), env)
    expect(calls.pay).toBe(1)
    up.coinbase = boundCoinbaseLink(PL, '1.00', { status: 'COMPLETED', usageCount: 1 })
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).status).toBe('paid')
    expect(calls.delivered).toHaveLength(0)
    expect(readRec(kv).deliveredReportAttempts ?? 0).toBe(0)
  })

  it('skips Stripe records', async () => {
    const { calls } = stubFetch()
    const { env, kv } = makeEnv()
    kv._store.set('invoice-fulfillment:v2:stripe_crypto:cpis_x', JSON.stringify({ status: 'paying' }))
    const out = await sweepCoinbaseFulfillments(env)
    expect(out.scanned).toBe(0)
    expect(calls.coinbase).toBe(0)
  })
})

// ── Admin exec-gate clear (manual re-pay escape hatch) ─────────────────────

describe('stuck-order Intercom tickets (S3)', () => {
  const TICKET_ENV = {
    INTERCOM_TICKET_TOKEN: 'ic-test-token',
    INTERCOM_TICKET_TYPE_ID: '4',
    INTERCOM_TICKET_CONTACT_ID: 'contact-internal',
  }
  const stuckRozo = {
    id: ROZO_ID,
    status: 'payment_payout_completed',
    source: { chainId: '8453', confirmedAt: ago(18) },
    destination: { confirmedAt: ago(15) },
  }

  it('stuck alert opens exactly one ticket with order data and the status link', async () => {
    const { calls } = stubFetch({ rozo: stuckRozo })
    const { env, kv } = makeEnv(TICKET_ENV)
    seedRec(kv, { status: 'payin_seen', events: [{ kind: 'payment_payin_completed', at: ago(20) }] })
    await sweepCoinbaseFulfillments(env)
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.intercom).toHaveLength(1)
    const t = calls.intercom[0]
    expect(t.auth).toBe('Bearer ic-test-token')
    expect(t.version).toBeTruthy()
    expect(t.body.ticket_type_id).toBe('4')
    expect(t.body.contacts).toEqual([{ id: 'contact-internal' }])
    expect(t.body.skip_notifications).toBe(true)
    const desc: string = t.body.ticket_attributes._default_description_
    expect(t.body.ticket_attributes._default_title_).toContain(ROZO_ID)
    expect(desc).toContain(`https://checkout.rozo.ai/status?id=${ROZO_ID}`)
    expect(desc).toContain(PL)
    expect(desc).toContain('1.00 USD')
    expect(desc).toContain('Chain: 8453')
    expect(desc).toContain(stuckRozo.source.confirmedAt)
    expect(desc).not.toMatch(/@/)
    // Dedupe: later sweeps reuse alertedStuck, so no second ticket.
    await sweepCoinbaseFulfillments(env)
    await sweepCoinbaseFulfillments(env)
    expect(calls.intercom).toHaveLength(1)
    expect(calls.dingtalk).toHaveLength(1)
  })

  it('no INTERCOM_TICKET_TOKEN → no ticket request, DingTalk alert still sent', async () => {
    const { calls } = stubFetch({ rozo: stuckRozo })
    const { env, kv } = makeEnv({ ...TICKET_ENV, INTERCOM_TICKET_TOKEN: undefined })
    seedRec(kv, { status: 'payin_seen', events: [{ kind: 'payment_payin_completed', at: ago(20) }] })
    await sweepCoinbaseFulfillments(env)
    expect(calls.intercom).toHaveLength(0)
    expect(calls.dingtalk).toHaveLength(1)
    expect(readRec(kv).alertedStuck).toBe(true)
  })

  it.each([500, 401, 'throw'] as const)('Intercom failure (%s) → alert unaffected, logged, never retried', async (mode) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { calls } = stubFetch({ rozo: stuckRozo, intercom: mode })
    const { env, kv } = makeEnv(TICKET_ENV)
    seedRec(kv, { status: 'payin_seen', events: [{ kind: 'payment_payin_completed', at: ago(20) }] })
    await sweepCoinbaseFulfillments(env)
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.intercom).toHaveLength(1)
    expect(readRec(kv).alertedStuck).toBe(true)
    await sweepCoinbaseFulfillments(env)
    expect(calls.intercom).toHaveLength(1)
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n')
    expect(logged).toContain('[intercom-ticket]')
    expect(logged).not.toContain('ic-test-token')
    expect(logged).not.toContain('boom')
  })

  it('manual_review alert also opens one ticket', async () => {
    const { calls } = stubFetch({
      coinbase: { paymentSessionId: PL, status: 'PAYMENT_SESSION_STATUS_CAPTURE_PENDING', expiresAt: new Date(Date.now() + 86400_000).toISOString() },
    })
    const { env, kv } = makeEnv(TICKET_ENV)
    seedRec(kv, { status: 'capture_pending', payingAt: ago(31), events: [{ kind: 'payment_payin_completed', at: ago(40) }] })
    await sweepCoinbaseFulfillments(env)
    await sweepCoinbaseFulfillments(env)
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.intercom).toHaveLength(1)
    expect(calls.intercom[0].body.ticket_attributes._default_description_).toContain('manual_review')
  })

  it('DO claim dedupes even if the KV one-shot flag is lost (overlapping sweeps)', async () => {
    const { calls } = stubFetch({ rozo: stuckRozo })
    const { env, kv } = makeEnv(TICKET_ENV)
    const seedStuck = () => seedRec(kv, { status: 'payin_seen', events: [{ kind: 'payment_payin_completed', at: ago(20) }] })
    seedStuck()
    await sweepCoinbaseFulfillments(env)
    // Simulate a racing sweep that read the record before alertedStuck landed.
    seedStuck()
    await sweepCoinbaseFulfillments(env)
    expect(calls.dingtalk).toHaveLength(2) // existing alert behaviour unchanged
    expect(calls.intercom).toHaveLength(1)
  })

  it('stuck then manual_review on the same order → still one ticket', async () => {
    const { calls, up } = stubFetch({ rozo: stuckRozo })
    const { env, kv } = makeEnv(TICKET_ENV)
    seedRec(kv, { status: 'payin_seen', events: [{ kind: 'payment_payin_completed', at: ago(20) }] })
    await sweepCoinbaseFulfillments(env)
    expect(calls.intercom).toHaveLength(1)
    up.coinbase = { paymentSessionId: PL, status: 'PAYMENT_SESSION_STATUS_CAPTURE_PENDING', expiresAt: new Date(Date.now() + 86400_000).toISOString() }
    seedRec(kv, { ...readRec(kv), status: 'capture_pending', payingAt: ago(31) })
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).status).toBe('manual_review')
    expect(calls.dingtalk).toHaveLength(2)
    expect(calls.intercom).toHaveLength(1)
  })

  it('free text in an Intercom error code is never logged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    stubFetch({ rozo: stuckRozo })
    const inner = (globalThis.fetch as any).getMockImplementation()
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: any) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('api.intercom.io/tickets')) return Response.json({ errors: [{ code: 'Bearer leaked-value here' }] }, { status: 400 })
      return inner(input, init)
    }))
    const { env, kv } = makeEnv(TICKET_ENV)
    seedRec(kv, { status: 'payin_seen', events: [{ kind: 'payment_payin_completed', at: ago(20) }] })
    await sweepCoinbaseFulfillments(env)
    const logged = warn.mock.calls.flat().join(' ')
    expect(logged).toContain('HTTP 400')
    expect(logged).not.toContain('leaked-value')
  })

  it('order settled by a concurrent webhook during the stuck check → no ticket', async () => {
    const { calls } = stubFetch({ rozo: stuckRozo })
    const { env, kv } = makeEnv(TICKET_ENV)
    seedRec(kv, { status: 'payin_seen', events: [{ kind: 'payment_payin_completed', at: ago(20) }] })
    const inner = (globalThis.fetch as any).getMockImplementation()
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: any) => {
      const url = String(input instanceof Request ? input.url : input)
      // The webhook marks it paid while the sweep is reading Coinbase.
      if (url.includes('payments.coinbase.com/next-api/')) seedRec(kv, { ...readRec(kv), status: 'paid', paidAt: ago(0) })
      return inner(input, init)
    }))
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).status).toBe('paid')
    expect(calls.intercom).toHaveLength(0)
  })

  it('DO claim failure → ticket skipped, alert still sent', async () => {
    const { calls } = stubFetch({ rozo: stuckRozo })
    const { env, kv } = makeEnv({ ...TICKET_ENV, ATOMIC_STORE: { idFromName: () => ({}), get: () => ({ fetch: async () => new Response('boom', { status: 500 }) }) } })
    seedRec(kv, { status: 'payin_seen', events: [{ kind: 'payment_payin_completed', at: ago(20) }] })
    await sweepCoinbaseFulfillments(env)
    expect(calls.dingtalk).toHaveLength(1)
    expect(calls.intercom).toHaveLength(0)
  })

  it('not stuck yet (payout < 10 min ago) → no alert, no ticket', async () => {
    const { calls } = stubFetch({ rozo: { ...stuckRozo, destination: { confirmedAt: ago(3) } } })
    const { env, kv } = makeEnv(TICKET_ENV)
    seedRec(kv, { status: 'payin_seen', events: [{ kind: 'payment_payin_completed', at: ago(4) }] })
    await sweepCoinbaseFulfillments(env)
    expect(calls.dingtalk).toHaveLength(0)
    expect(calls.intercom).toHaveLength(0)
  })
})

describe('POST /admin/coinbase-exec-gate/clear', () => {
  const V3_CREATED = { paymentSessionId: PL, status: 'PAYMENT_SESSION_STATUS_CREATED', expiresAt: new Date(Date.now() + 86400_000).toISOString() }
  const clearReq = (body: Record<string, unknown>) =>
    new Request('https://router.test/admin/coinbase-exec-gate/clear', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-secret': 'test-admin-secret' },
      body: JSON.stringify({ plId: PL, evidence: 'verified on Coinbase: session still CREATED', clearedBy: 'ops-test', ...body }),
    })

  async function setup(recStatus: FulfillmentRecord['status'] | null, coinbase: Record<string, unknown> | null) {
    const { calls } = stubFetch({ coinbase })
    const { env, kv } = makeEnv()
    if (recStatus) seedRec(kv, { status: recStatus })
    expect((await acquireCoinbaseExecGate(env, PL, 'evt-1')).ok).toBe(true)
    return { env, kv, calls }
  }

  it('happy path: manual_review + Coinbase CREATED + matching holder → cleared and recorded', async () => {
    const { env, kv, calls } = await setup('manual_review', V3_CREATED)
    const res = await handleCoinbaseExecGateClear(clearReq({ expectedHolder: 'evt-1' }), env)
    expect(res.status).toBe(200)
    expect(((await res.json()) as any).changed).toBe(true)
    expect(await readCoinbaseExecGate(env, PL)).toBeNull()
    const log = JSON.parse((await casRead(env, coinbaseExecGateClearLogKey(PL))).value!)
    expect(log).toHaveLength(1)
    expect(log[0].clearedBy).toBe('ops-test')
    expect(readRec(kv).events.some((e) => e.kind === 'exec_gate_cleared_by_admin')).toBe(true)
    expect(readRec(kv).status).toBe('manual_review')
    expect(calls.pay).toBe(0)
  })

  it('happy path also for failed_pay_invoice with a v1 link usageCount < maxUsage', async () => {
    const { env } = await setup('failed_pay_invoice', { id: PL, status: 'ACTIVE', usageCount: 0, maxUsage: 1 })
    const res = await handleCoinbaseExecGateClear(clearReq({ expectedHolder: 'evt-1' }), env)
    expect(res.status).toBe(200)
    expect(await readCoinbaseExecGate(env, PL)).toBeNull()
  })

  for (const st of ['paying', 'capture_pending', 'pay_invoice_unknown', 'paid', 'payin_seen', null] as const) {
    it(`refuses when the record is ${st ?? 'missing'} (pay may be in flight / settled)`, async () => {
      const { env, calls } = await setup(st, V3_CREATED)
      const res = await handleCoinbaseExecGateClear(clearReq({ expectedHolder: 'evt-1' }), env)
      expect(res.status).toBe(409)
      expect((await readCoinbaseExecGate(env, PL))?.holder).toBe('evt-1')
      expect(calls.coinbase).toBe(0)
    })
  }

  const notExplicitlyUnsettled: Array<[string, Record<string, unknown>]> = [
    ['v3 CAPTURE_PENDING', { paymentSessionId: PL, status: 'PAYMENT_SESSION_STATUS_CAPTURE_PENDING' }],
    ['v3 CAPTURE_SUCCEEDED', { paymentSessionId: PL, status: 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED' }],
    ['v3 empty status', { paymentSessionId: PL }],
    ['v1 settled', { id: PL, usageCount: 1, maxUsage: 1 }],
    ['v1 non-numeric usage', { id: PL, usageCount: '0', maxUsage: '1' }],
    ['unrecognized object', { foo: 'bar' }],
  ]
  for (const [label, cb] of notExplicitlyUnsettled) {
    it(`refuses (409) when Coinbase is not explicitly unsettled: ${label}`, async () => {
      const { env } = await setup('manual_review', cb)
      const res = await handleCoinbaseExecGateClear(clearReq({ expectedHolder: 'evt-1' }), env)
      expect(res.status).toBe(409)
      expect((await readCoinbaseExecGate(env, PL))?.holder).toBe('evt-1')
    })
  }

  it('refuses (502) when Coinbase cannot be read', async () => {
    const { env } = await setup('manual_review', null)
    const res = await handleCoinbaseExecGateClear(clearReq({ expectedHolder: 'evt-1' }), env)
    expect(res.status).toBe(502)
    expect((await readCoinbaseExecGate(env, PL))?.holder).toBe('evt-1')
  })

  it('requires expectedHolder (400) and refuses a mismatched holder (409)', async () => {
    const { env } = await setup('manual_review', V3_CREATED)
    expect((await handleCoinbaseExecGateClear(clearReq({}), env)).status).toBe(400)
    expect((await handleCoinbaseExecGateClear(clearReq({ expectedHolder: 'evt-other' }), env)).status).toBe(409)
    expect((await readCoinbaseExecGate(env, PL))?.holder).toBe('evt-1')
  })

  it('rejects a wrong admin secret (401)', async () => {
    const { env } = await setup('manual_review', V3_CREATED)
    const req = new Request('https://router.test/admin/coinbase-exec-gate/clear', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-secret': 'nope' },
      body: JSON.stringify({ plId: PL, evidence: 'x'.repeat(30), clearedBy: 'a', expectedHolder: 'evt-1' }),
    })
    expect((await handleCoinbaseExecGateClear(req, env)).status).toBe(401)
  })
})

// ── M4: shared reservation counter removed ──────────────────────────────────

describe('funder-reserved-atomic is gone', () => {
  it('no source file references the old counter key or its helpers', () => {
    const root = resolve(__dirname, '..', 'src')
    const offenders: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name)
        if (statSync(p).isDirectory()) walk(p)
        else if (p.endsWith('.ts')) {
          const src = readFileSync(p, 'utf8')
          if (/funder-reserved-atomic|\bbumpReserved\b|\breservedAtomic\b/.test(src)) offenders.push(p)
        }
      }
    }
    walk(root)
    expect(offenders).toEqual([])
  })

  it('a full webhook settlement plus a sweep never touch the old counter key', async () => {
    stubFetch({ coinbase: boundCoinbaseLink(PL, '1.00', { status: 'COMPLETED', usageCount: 1 }) })
    const { env, kv } = makeEnv()
    await handleRozoWebhook(await signedWebhookRequest(payoutEvent('payment_payin_completed')), env)
    await sweepCoinbaseFulfillments(env)
    expect(kv._touched).not.toContain('funder-reserved-atomic')
  })
})

describe('sweep adoption reads the tier wallet (FUNDER_TIERS_ENABLED)', () => {
  const T2 = '0x2000000000000000000000000000000000000002'
  const TIERS = {
    FUNDER_TIERS_ENABLED: 'true',
    FUNDER_T1_ADDRESS: '0x1000000000000000000000000000000000000001',
    FUNDER_T2_ADDRESS: T2,
    FUNDER_T3A_ADDRESS: '0x3000000000000000000000000000000000000003',
    FUNDER_T3B_ADDRESS: '0x4000000000000000000000000000000000000004',
  }
  const settledLink = { id: PL, status: 'COMPLETED', usageCount: 1, maxUsage: 1, maxAmount: '1.00' }
  const payoutDone = { id: ROZO_ID, status: 'payment_payout_completed', destination: { confirmedAt: ago(15) } }
  function logFroms(): string[] {
    const f = globalThis.fetch as unknown as ReturnType<typeof vi.fn>
    return f.mock.calls
      .map((c) => (c[1] as RequestInit | undefined)?.body)
      .filter((b): b is string => typeof b === 'string' && b.includes('eth_getLogs'))
      .map((b) => '0x' + String(JSON.parse(b).params[0].topics[1]).slice(-40))
  }

  for (const [name, over, rec, want] of [
    ['flag off: legacy funder', {}, {}, '0x282be0c42e5c944b0285cec363117ab077cc084a'],
    ['flag on: the wallet stored on the record at send time', TIERS, { funderAddress: T2 }, T2.toLowerCase()],
    ['flag off: a stored tier wallet still wins', {}, { funderAddress: '0x3000000000000000000000000000000000000003' }, '0x3000000000000000000000000000000000000003'],
  ] as const) {
    it(name, async () => {
      stubFetch({ coinbase: settledLink, rozo: payoutDone, funderTransfers: [1_000_000n] })
      const { env, kv } = makeEnv(over)
      await acquireCoinbaseExecGate(env, PL, 'evt-lost-write', new Date(Date.now() - GATE_AGO_MIN * MIN), ROZO_ID)
      seedRec(kv, { status: 'payin_seen', events: [{ kind: 'payment_payin_completed', at: ago(20) }], ...rec })
      await sweepCoinbaseFulfillments(env)
      // One wallet queried (the window may span several log chunks).
      expect([...new Set(logFroms())]).toEqual([want])
      expect(readRec(kv).status).toBe('paid')
    })
  }

  it('flag on, no wallet stored on the record (unknown payer): no chain read, left alone', async () => {
    stubFetch({ coinbase: settledLink, rozo: payoutDone, funderTransfers: [1_000_000n] })
    const { env, kv } = makeEnv(TIERS)
    await acquireCoinbaseExecGate(env, PL, 'evt-lost-write', new Date(Date.now() - GATE_AGO_MIN * MIN), ROZO_ID)
    seedRec(kv, { status: 'payin_seen', events: [{ kind: 'payment_payin_completed', at: ago(20) }] })
    await sweepCoinbaseFulfillments(env)
    expect(logFroms()).toEqual([])
    expect(readRec(kv).status).toBe('payin_seen')
  })
})
