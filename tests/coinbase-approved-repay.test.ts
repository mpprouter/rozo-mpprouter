/**
 * Approved re-pay entry point (routes/coinbase-approved-repay.ts), its sweep
 * confirmation (coinbase-sweep.ts 1b) and the admin clear guard for its
 * holder. Design: ainative docs/design/20261214-stuck-invoice-auto-repay.zh.md
 * section 5 A2. All credentials here are test stubs.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import { handleApprovedRepay, runApprovedRepay, parseRequest, signerAnswerDefinitelyUnsigned, type RepayRequest, currentHolderOutcome, approvedRepayDailyKey, APPROVED_REPAY_HOLDER_RE } from '../src/routes/coinbase-approved-repay'
import {
  acquireCoinbaseExecGate,
  coinbaseExecGateKey,
  readCoinbaseExecGate,
  releaseCoinbaseExecGate,
  releaseExactCoinbaseExecGate,
  updateOwnCoinbaseExecGate,
  type ExecGateHolder,
} from '../src/routes/coinbase-exec-gate'
import { handleCoinbaseExecGateClear } from '../src/routes/coinbase-exec-gate-admin'
import { handleAdminPayInvoice } from '../src/routes/pay-invoice-admin'
import { sweepCoinbaseFulfillments, approvedRepayAlertKey, APPROVED_REPAY_ALERT_RETRY_MS, SWEEP_MAX_PARKED_GATE_READS } from '../src/routes/coinbase-sweep'
import { claimInvoiceKey } from '../src/routes/invoice-claim'
import { casRead, casUpdate } from '../src/routes/stripe-atomic'
import { CHECKOUT_CONTROL_KEY } from '../src/routes/checkout-control'
import type { FulfillmentRecord } from '../src/routes/webhook'
import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import { readDailySpentAtomic } from '../src/routes/stripe-fulfillment'
import { timingSafeEqualStr } from '../src/utils/timing-safe'

import type * as TimingSafe from '../src/utils/timing-safe'
// Wrap the shared constant-time compare so a test can pin that the founder
// admin check goes through it (behaviour unchanged).
vi.mock('../src/utils/timing-safe', async (importOriginal) => {
  const m = (await importOriginal()) as typeof TimingSafe
  return { ...m, timingSafeEqualStr: vi.fn(m.timingSafeEqualStr) }
})

const PL = 'paymentSession_testApprovedRepay1'
const ROZO_ID = '22222222-3333-4444-5555-666666666666'
const EVT = 'evt-original-payout-1'
const KEY = `invoice-fulfillment:${PL}`
const T1 = '0x1000000000000000000000000000000000000001'
const T2 = '0x2000000000000000000000000000000000000002'
const T3A = '0x3000000000000000000000000000000000000003'
const T3B = '0x4000000000000000000000000000000000000004'
// Test stubs only. Never a real credential.
const REPAY_SECRET = 'test-approved-repay-secret-0123456789abcdef'
const ADMIN_SECRET = 'test-admin-secret'
const AMOUNT = '10.5'
const AMOUNT_ATOMIC = '10500000'
const MIN = 60 * 1000
const ago = (m: number) => new Date(Date.now() - m * MIN).toISOString()

function makeKv() {
  const store = new Map<string, string>()
  const failPutFor = new Set<string>()
  return {
    _store: store,
    _failPutFor: failPutFor,
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => {
      if (failPutFor.has(k)) throw new Error('kv put failed')
      store.set(k, v)
    },
    delete: async (k: string) => void store.delete(k),
    list: async (opts: { prefix?: string }) => ({
      keys: [...store.keys()].filter((k) => !opts.prefix || k.startsWith(opts.prefix)).sort().map((name) => ({ name })),
      list_complete: true,
      cursor: undefined,
    }),
  }
}

function makeEnv(over: Record<string, unknown> = {}) {
  const kv = makeKv()
  const env = {
    MPP_STORE: kv,
    ATOMIC_STORE: makeAtomicStoreMock(),
    PAYINVOICE_ADMIN_SECRET: ADMIN_SECRET,
    BASE_RPC_URL: 'https://rpc.test/primary',
    DINGTALK_ACCESS_TOKEN: 'dt-test-token',
    ROZO_INTENTS_API_KEY: 'test-rozo-key',
    ROZO_DELIVERED_REPORT_ENABLED: 'true',
    FUNDER_TIERS_ENABLED: 'true',
    FUNDER_T1_ADDRESS: T1,
    FUNDER_T2_ADDRESS: T2,
    FUNDER_T3A_ADDRESS: T3A,
    FUNDER_T3B_ADDRESS: T3B,
    APPROVED_REPAY_ENABLED: 'true',
    APPROVED_REPAY_SECRET: REPAY_SECRET,
    ...over,
  }
  return { env: env as unknown as Env, kv }
}

function session(over: Record<string, unknown> = {}) {
  return {
    paymentSessionId: PL,
    status: 'PAYMENT_SESSION_STATUS_CREATED',
    amount: AMOUNT,
    asset: 'usdc',
    expiresAt: new Date(Date.now() + 6 * 60 * MIN).toISOString(),
    customerDisplay: { merchantName: 'OpenRouter, Inc' },
    target: { paymentTargetWallet: { address: '0x4C3f2E391498e2590bd327a7A1CAA68Dd42c4647', network: 'PAYMENT_TARGET_NETWORK_BASE' } },
    ...over,
  }
}

function order(over: Record<string, unknown> = {}) {
  return {
    id: ROZO_ID,
    appId: 'merchant_openrouter',
    orderId: PL,
    status: 'payment_payout_completed',
    source: { amount: '10.61', chainId: '8453', tokenSymbol: 'USDC' },
    destination: { amount: '10.61', chainId: '8453', receiverAddress: T2, txHash: '0xabc', confirmedAt: ago(20) },
    ...over,
  }
}

const CAPTURED = { success: true, coinbase: { captured: true, session: { id: PL, status: 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED' } } }
const PENDING = { success: false, coinbase: { captured: false, session: { id: PL, status: 'PAYMENT_SESSION_STATUS_CAPTURE_PENDING' } } }

interface Up {
  // Each Coinbase read shifts the next value; the last one repeats.
  coinbase: Array<Record<string, unknown> | null>
  order: Record<string, unknown> | null
  payStatus: number
  payBody: unknown
  payThrows?: boolean
  payGate?: Promise<void>
  alertFails?: boolean
  /** Funder Base USDC balance (atomic); null = every RPC fails. */
  balance: bigint | null
  /** Awaited on the Nth Coinbase read (1-based), to pause a call mid-flight. */
  coinbasePause?: { at: number; gate: Promise<void>; reached: () => void }
  /** Awaited once on the first intents order read for which `when()` is true. */
  orderPause?: { when: () => boolean; gate: Promise<void>; reached: () => void; fired?: boolean }
}

function stub(cfg: Partial<Up> = {}) {
  const up: Up = { coinbase: [session()], order: order(), payStatus: 200, payBody: CAPTURED, balance: 1_000_000_000n, ...cfg }
  const calls = { pay: [] as any[], coinbase: 0, alerts: [] as string[], alertsDelivered: 0, delivered: 0, orders: 0, coinbaseUrls: [] as string[] }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.includes('oapi.dingtalk.com')) {
      calls.alerts.push(JSON.parse(String(init?.body)).text.content)
      if (up.alertFails) return new Response('down', { status: 503 })
      calls.alertsDelivered++
      return Response.json({ errcode: 0 })
    }
    if (url.includes('agentapi.rozo.ai/pay-invoice')) {
      calls.pay.push({ body: JSON.parse(String(init?.body)), secret: new Headers(init?.headers).get('x-admin-secret') })
      if (up.payGate) await up.payGate
      if (up.payThrows) throw new Error('The operation was aborted due to timeout')
      return new Response(JSON.stringify(up.payBody), { status: up.payStatus })
    }
    if (url.includes('payments.coinbase.com/next-api/')) {
      calls.coinbase++
      calls.coinbaseUrls.push(url)
      if (up.coinbasePause && calls.coinbase === up.coinbasePause.at) {
        up.coinbasePause.reached()
        await up.coinbasePause.gate
      }
      const v = up.coinbase.length > 1 ? up.coinbase.shift()! : up.coinbase[0]
      if (!v) return new Response('down', { status: 500 })
      return Response.json(v)
    }
    if (url.includes('intentapiv4.rozo.ai') && url.endsWith('/delivered')) {
      calls.delivered++
      return new Response('{}', { status: 200 })
    }
    if (url.includes('intentapiv4.rozo.ai')) {
      calls.orders++
      if (up.orderPause && !up.orderPause.fired && up.orderPause.when()) {
        up.orderPause.fired = true
        up.orderPause.reached()
        await up.orderPause.gate
      }
      if (!up.order) return new Response('nf', { status: 404 })
      return Response.json(up.order)
    }
    if (init?.body && String(init.body).includes('eth_call')) {
      if (up.balance === null) return new Response('down', { status: 502 })
      return Response.json({ jsonrpc: '2.0', id: 1, result: '0x' + up.balance.toString(16) })
    }
    return Response.json({ jsonrpc: '2.0', id: 1, result: '0x0' })
  }))
  return { up, calls }
}

type Answer = { kind: string; status: number; body?: unknown; code?: string; bound?: boolean }

/** A parked record whose gate is held by EVT (taken `gateAgoMin` ago). */
async function seedStuck(
  env: Env,
  kv: ReturnType<typeof makeKv>,
  opts: { status?: FulfillmentRecord['status']; answer?: Answer | null; gateAgoMin?: number; rec?: Partial<FulfillmentRecord> } = {},
): Promise<ExecGateHolder> {
  const g = await acquireCoinbaseExecGate(env, PL, EVT, new Date(Date.now() - (opts.gateAgoMin ?? 5) * MIN), ROZO_ID)
  if (!g.ok) throw new Error('gate')
  await claimInvoiceKey(env, PL, 'crypto', PL)
  const answer = opts.answer === undefined ? { kind: 'pay_invoice_failed', status: 409, body: { signed: false, code: 'ORDER_UNDERPAID' } } : opts.answer
  const events: FulfillmentRecord['events'] = [{ kind: 'payment_payout_completed', at: ago(6), event_id: EVT }]
  if (answer) {
    const bound = answer.bound === false ? {} : { gate_holder: EVT, gate_at: g.gate.at }
    events.push({ kind: answer.kind, at: ago(4), detail: { status: answer.status, ...(answer.body !== undefined ? { body: answer.body } : {}), ...(answer.code ? { code: answer.code } : {}), ...bound } })
  }
  const rec: FulfillmentRecord = {
    status: opts.status ?? 'failed_pay_invoice',
    pl_id: PL,
    rozoPaymentId: ROZO_ID,
    settlingRozoPaymentId: ROZO_ID,
    invoiceAmountAtomic: AMOUNT_ATOMIC,
    funderBalanceAtomic: null,
    funderAddress: T2,
    paidAt: null,
    payingAt: ago(5),
    coinbaseResult: null,
    failureReason: 'x',
    webhookEventIds: [EVT],
    events,
    ...opts.rec,
  }
  kv._store.set(KEY, JSON.stringify(rec))
  return g.gate
}

function repayReq(gate: { holder: string; at: string }, over: Record<string, unknown> = {}, secret: string | null = REPAY_SECRET, admin?: string): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (secret !== null) headers['x-approved-repay-secret'] = secret
  if (admin !== undefined) headers['x-admin-secret'] = admin
  return new Request('https://router.test/admin/coinbase-approved-repay', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      plId: PL,
      rozoPaymentId: ROZO_ID,
      expectedHolder: gate.holder,
      expectedHolderAt: gate.at,
      expectedAmountAtomic: AMOUNT_ATOMIC,
      approval: { by: 'founder', ref: 'DECISIONS 2026-12-14 row test' },
      ...over,
    }),
  })
}

function acceptance(gate: { holder: string; at: string }, over: Record<string, unknown> = {}) {
  return { acceptUnknownOutcome: { by: 'founder', ref: 'accepts unknown outcome for this order', plId: PL, rozoPaymentId: ROZO_ID, holder: gate.holder, holderAt: gate.at, ...over } }
}

const readRec = (kv: ReturnType<typeof makeKv>): FulfillmentRecord => JSON.parse(kv._store.get(KEY)!)

async function setGate(env: Env, value: ExecGateHolder): Promise<void> {
  await casUpdate(env, coinbaseExecGateKey(PL), () => ({ op: 'set', value: JSON.stringify(value), result: null }))
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// ── credential and switch ───────────────────────────────────────────────────

describe('approved re-pay: credential and feature switch', () => {
  for (const [name, over] of [
    ['switch unset', { APPROVED_REPAY_ENABLED: undefined }],
    ['switch "false"', { APPROVED_REPAY_ENABLED: 'false' }],
    ['secret not configured', { APPROVED_REPAY_SECRET: undefined }],
    ['secret too short', { APPROVED_REPAY_SECRET: 'short' }],
    ['secret equal to PAYINVOICE_ADMIN_SECRET', { APPROVED_REPAY_SECRET: REPAY_SECRET, PAYINVOICE_ADMIN_SECRET: REPAY_SECRET }],
    ['secret equal to ADMIN_TOKEN', { ADMIN_TOKEN: REPAY_SECRET }],
    ['secret equal to REFUND_EXECUTOR_TOKEN', { REFUND_EXECUTOR_TOKEN: REPAY_SECRET }],
    ['secret equal to UPI_INTERNAL_KEY', { UPI_INTERNAL_KEY: REPAY_SECRET }],
    ['secret equal to CHECKOUT_CONTROL_SECRET', { CHECKOUT_CONTROL_SECRET: REPAY_SECRET }],
  ] as const) {
    it(`off (404, nothing read or paid): ${name}`, async () => {
      const { calls } = stub()
      const { env, kv } = makeEnv(over as Record<string, unknown>)
      const gate = await seedStuck(env, kv)
      const res = await handleApprovedRepay(repayReq(gate), env)
      expect(res.status).toBe(404)
      expect(calls.pay).toHaveLength(0)
      expect(calls.coinbase).toBe(0)
    })
  }

  it('wrong secret and the founder admin secret are both 401', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    expect((await handleApprovedRepay(repayReq(gate, {}, 'nope'), env)).status).toBe(401)
    expect((await handleApprovedRepay(repayReq(gate, {}, ADMIN_SECRET), env)).status).toBe(401)
    expect(calls.pay).toHaveLength(0)
  })

  it('the re-pay secret grants nothing else: gate clear and /admin/pay-invoice answer 401', async () => {
    stub()
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    const clear = await handleCoinbaseExecGateClear(new Request('https://router.test/admin/coinbase-exec-gate/clear', {
      method: 'POST',
      headers: { 'x-admin-secret': REPAY_SECRET, 'content-type': 'application/json' },
      body: JSON.stringify({ plId: PL, expectedHolder: gate.holder, evidence: 'x'.repeat(30), clearedBy: 'test' }),
    }), env)
    expect(clear.status).toBe(401)
    const pay = await handleAdminPayInvoice(new Request('https://router.test/admin/pay-invoice', {
      method: 'POST',
      headers: { 'x-admin-secret': REPAY_SECRET, 'content-type': 'application/json' },
      body: JSON.stringify({ url: `https://payments.coinbase.com/payment-sessions/${PL}` }),
    }), env)
    expect(pay.status).toBe(401)
  })
})

// ── definite answer: direct run ─────────────────────────────────────────────

describe('approved re-pay: definite recorded answer runs directly', () => {
  for (const [name, status, answer] of [
    ['failed_pay_invoice after a 4xx refusal', 'failed_pay_invoice', { kind: 'pay_invoice_failed', status: 409, body: { signed: false, code: 'ORDER_UNDERPAID' } }],
    ['failed_pay_invoice after a 4xx without a signed field', 'failed_pay_invoice', { kind: 'pay_invoice_failed', status: 422, body: { error: 'x' } }],
    ['manual_review after an allowlisted 503 ORDER_UNREADABLE signed:false', 'manual_review', { kind: 'pay_invoice_unknown', status: 503, body: { signed: false, code: 'ORDER_UNREADABLE' } }],
  ] as const) {
    it(name, async () => {
      const { calls } = stub()
      const { env, kv } = makeEnv()
      const gate = await seedStuck(env, kv, { status, answer })
      const res = await handleApprovedRepay(repayReq(gate), env)
      const body = await res.json() as any
      expect(res.status).toBe(200)
      expect(body.outcome).toBe('paid')
      // Exactly one signer call, the normal settle call: original order's funder and order id.
      expect(calls.pay).toHaveLength(1)
      expect(calls.pay[0].body).toEqual({ payment_id: PL, expected_funder: T2, rozo_payment_id: ROZO_ID })
      expect(calls.pay[0].secret).toBe(ADMIN_SECRET)
      // Gate handed over (never emptied) and records the previous holder + at.
      const g = await readCoinbaseExecGate(env, PL)
      expect(g!.holder).toMatch(APPROVED_REPAY_HOLDER_RE)
      expect(g!.repay).toMatchObject({ phase: 'answered', outcome: 'paid', previous: { holder: EVT, at: gate.at }, unknownOutcomeAccepted: false })
      const rec = readRec(kv)
      expect(rec.status).toBe('paid')
      expect(rec.events.map((e) => e.kind)).toEqual(expect.arrayContaining(['approved_repay_started', 'approved_repay_answer', 'delivered_reported']))
      expect(calls.delivered).toBe(1)
    })
  }

  it('legacy payment-link family (pl_*) is accepted with v1 usage < max', async () => {
    const PLV1 = 'pl_testApprovedRepayV1'
    const link = { id: PLV1, status: 'ACTIVE', maxAmount: AMOUNT, token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', networkId: 8453, preApprovalExpiry: String(Math.floor(Date.now() / 1000) + 6 * 3600), maxUsage: 1, usageCount: 0, fiat: { amount: AMOUNT, currency: 'USD' } }
    const { calls } = stub({ coinbase: [link], order: order({ orderId: PLV1 }) })
    const { env, kv } = makeEnv()
    const g = await acquireCoinbaseExecGate(env, PLV1, EVT, new Date(Date.now() - 5 * MIN), ROZO_ID)
    if (!g.ok) throw new Error('gate')
    await claimInvoiceKey(env, PLV1, 'crypto', PLV1)
    kv._store.set(`invoice-fulfillment:${PLV1}`, JSON.stringify({
      status: 'failed_pay_invoice', pl_id: PLV1, rozoPaymentId: ROZO_ID, invoiceAmountAtomic: AMOUNT_ATOMIC, funderBalanceAtomic: null, funderAddress: T2,
      paidAt: null, coinbaseResult: null, failureReason: 'x', webhookEventIds: [EVT],
      events: [{ kind: 'pay_invoice_failed', at: ago(4), detail: { status: 409, body: { signed: false }, gate_holder: EVT, gate_at: g.gate.at } }],
    }))
    const res = await handleApprovedRepay(repayReq(g.gate, { plId: PLV1 }), env)
    expect(res.status).toBe(200)
    expect(calls.pay).toHaveLength(1)
    expect(calls.pay[0].body.payment_id).toBe(PLV1)
  })
})

// ── dry run ─────────────────────────────────────────────────────────────────

describe('approved re-pay: dry run is read-only', () => {
  const dry = () => new Request('https://router.test/admin/coinbase-approved-repay', {
    method: 'POST',
    headers: { 'x-approved-repay-secret': REPAY_SECRET, 'content-type': 'application/json' },
    body: JSON.stringify({ plId: PL, rozoPaymentId: ROZO_ID, dryRun: true }),
  })

  it('reports holder, at and a definite outcome; writes nothing, sends nothing', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    const recBefore = kv._store.get(KEY)
    const gateBefore = (await casRead(env, coinbaseExecGateKey(PL))).value
    const res = await handleApprovedRepay(dry(), env)
    const body = await res.json() as any
    expect(res.status).toBe(200)
    expect(body).toMatchObject({ dryRun: true, sent: false, holder: EVT, holderAt: gate.at, holderOutcome: 'definite', needsUnknownOutcomeAcceptance: false, expectedAmountAtomic: AMOUNT_ATOMIC })
    expect(calls.pay).toHaveLength(0)
    expect(kv._store.get(KEY)).toBe(recBefore)
    expect((await casRead(env, coinbaseExecGateKey(PL))).value).toBe(gateBefore)
    expect((await casRead(env, approvedRepayDailyKey(new Date()))).value).toBeNull()
  })

  it('reports an unknown outcome instead of refusing', async () => {
    stub()
    const { env, kv } = makeEnv()
    await seedStuck(env, kv, { status: 'manual_review', answer: null, gateAgoMin: 30 })
    const body = await (await handleApprovedRepay(dry(), env)).json() as any
    expect(body).toMatchObject({ holderOutcome: 'unknown', needsUnknownOutcomeAcceptance: true, holderOlderThan1h: false })
  })
})

// ── unknown outcome ─────────────────────────────────────────────────────────

describe('approved re-pay: unknown outcome is refused without per-order founder acceptance', () => {
  for (const [name, status, answer] of [
    ['pay_invoice_unknown 500 with signed:false outside the allowlist (BAD_RESPONSE)', 'manual_review', { kind: 'pay_invoice_unknown', status: 500, body: { signed: false, code: 'BAD_RESPONSE' } }],
    ['pay_invoice_unknown 500 KMS_SIGN_FAILED', 'manual_review', { kind: 'pay_invoice_unknown', status: 500, body: { code: 'KMS_SIGN_FAILED' } }],
    ['pay_invoice_unknown transport error (status 0, no answer)', 'manual_review', { kind: 'pay_invoice_unknown', status: 0, body: { error: 'fetch threw' } }],
    ['503 ORDER_UNREADABLE without signed:false', 'manual_review', { kind: 'pay_invoice_unknown', status: 503, body: { code: 'ORDER_UNREADABLE' } }],
    ['no answer at all (sweep moved a stale paying record to manual_review)', 'manual_review', null],
    ['historical 4xx event without gate holder / at fields', 'failed_pay_invoice', { kind: 'pay_invoice_failed', status: 409, body: { signed: false }, bound: false }],
  ] as const) {
    it(name, async () => {
      const { calls } = stub()
      const { env, kv } = makeEnv()
      const gate = await seedStuck(env, kv, { status, answer, gateAgoMin: 120 })
      const res = await handleApprovedRepay(repayReq(gate), env)
      expect(res.status).toBe(409)
      expect(((await res.json()) as any).error).toMatch(/unknown outcome/)
      expect(calls.pay).toHaveLength(0)
      expect((await readCoinbaseExecGate(env, PL))!.holder).toBe(EVT)
    })
  }

  it('acceptance but the holder is younger than 1 hour: refused', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv, { status: 'manual_review', answer: null, gateAgoMin: 59 })
    const res = await handleApprovedRepay(repayReq(gate, acceptance(gate), REPAY_SECRET, ADMIN_SECRET), env)
    expect(res.status).toBe(409)
    expect(calls.pay).toHaveLength(0)
  })

  it('acceptance naming another holder or order: 400', async () => {
    stub()
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv, { status: 'manual_review', answer: null, gateAgoMin: 120 })
    expect((await handleApprovedRepay(repayReq(gate, acceptance(gate, { holder: 'evt-other' })), env)).status).toBe(400)
    expect((await handleApprovedRepay(repayReq(gate, acceptance(gate, { rozoPaymentId: 'other-order-id' })), env)).status).toBe(400)
  })

  it('acceptance for this order and holder older than 1 hour: pays once and records the acceptance', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv, { status: 'manual_review', answer: null, gateAgoMin: 61 })
    const res = await handleApprovedRepay(repayReq(gate, acceptance(gate), REPAY_SECRET, ADMIN_SECRET), env)
    expect(res.status).toBe(200)
    expect(calls.pay).toHaveLength(1)
    expect((await readCoinbaseExecGate(env, PL))!.repay!.unknownOutcomeAccepted).toBe(true)
    const started = readRec(kv).events.find((e) => e.kind === 'approved_repay_started')!
    expect((started.detail as any).unknown_outcome_accepted).toMatchObject({ by: 'founder' })
  })
})

// ── replayed event, same holder id ──────────────────────────────────────────

describe('approved re-pay: a replayed event re-takes the gate under the same holder id', () => {
  it('a refusal bound to an earlier acquisition does not count for the new one', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv()
    const first = await seedStuck(env, kv, { gateAgoMin: 30 })
    // Admin clear, then the same event id re-takes the gate (new `at`).
    expect(await releaseCoinbaseExecGate(env, PL, EVT)).toBe(true)
    const again = await acquireCoinbaseExecGate(env, PL, EVT, new Date(Date.now() - 2 * MIN), ROZO_ID)
    if (!again.ok) throw new Error('gate')
    expect(again.gate.at).not.toBe(first.at)
    expect(currentHolderOutcome(again.gate, readRec(kv))).toBe('unknown')
    // Caller names the new acquisition: unknown outcome, refused.
    const res = await handleApprovedRepay(repayReq(again.gate), env)
    expect(res.status).toBe(409)
    // Caller names the old acquisition: holder/at mismatch, refused.
    const res2 = await handleApprovedRepay(repayReq(first), env)
    expect(res2.status).toBe(409)
    expect(((await res2.json()) as any).error).toMatch(/acquisition time/)
    expect(calls.pay).toHaveLength(0)
    expect((await readCoinbaseExecGate(env, PL))!.at).toBe(again.gate.at)
  })

  it('the old holder releasing by id after the handover cannot free the re-pay gate', async () => {
    stub({ payStatus: 500, payBody: { error: 'boom' } })
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    await handleApprovedRepay(repayReq(gate), env)
    expect(await releaseCoinbaseExecGate(env, PL, EVT)).toBe(false)
    expect((await readCoinbaseExecGate(env, PL))!.holder).toMatch(APPROVED_REPAY_HOLDER_RE)
  })
})

// ── preconditions ───────────────────────────────────────────────────────────

describe('approved re-pay: preconditions (nothing handed over, nothing paid)', () => {
  const cases: Array<[string, Partial<Up>, Record<string, unknown>, (env: Env, kv: ReturnType<typeof makeKv>) => Promise<void> | void]> = [
    ['record is pay_invoice_unknown (not yet swept)', {}, {}, (_e, kv) => kv._store.set(KEY, JSON.stringify({ ...readRec(kv), status: 'pay_invoice_unknown' }))],
    ['record is paying', {}, {}, (_e, kv) => kv._store.set(KEY, JSON.stringify({ ...readRec(kv), status: 'paying' }))],
    ['record already paid', {}, {}, (_e, kv) => kv._store.set(KEY, JSON.stringify({ ...readRec(kv), status: 'paid' }))],
    ['Coinbase capture pending (not CREATED)', { coinbase: [session({ status: 'PAYMENT_SESSION_STATUS_CAPTURE_PENDING' })] }, {}, () => {}],
    ['Coinbase settled', { coinbase: [session({ status: 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED' })] }, {}, () => {}],
    ['Coinbase unreadable', { coinbase: [null] }, {}, () => {}],
    ['bill expires in 9 minutes', { coinbase: [session({ expiresAt: new Date(Date.now() + 9 * MIN).toISOString() })] }, {}, () => {}],
    ['Coinbase amount differs', { coinbase: [session({ amount: '10.6' })] }, {}, () => {}],
    ['caller amount differs from the record', {}, { expectedAmountAtomic: '10600000' }, () => {}],
    ['order not payment_payout_completed', { order: order({ status: 'payment_payin_completed' }) }, {}, () => {}],
    ['order paid out to another wallet than the recorded funder', { order: order({ destination: { amount: '10.61', chainId: '8453', receiverAddress: T3A } }) }, {}, () => {}],
    ['recorded funder differs from the order destination', {}, {}, (_e, kv) => kv._store.set(KEY, JSON.stringify({ ...readRec(kv), funderAddress: T3A }))],
    ['no recorded funder', {}, {}, (_e, kv) => kv._store.set(KEY, JSON.stringify({ ...readRec(kv), funderAddress: null }))],
    ['another order', {}, { rozoPaymentId: '99999999-0000-0000-0000-000000000000' }, () => {}],
    ['UPI holds the invoice claim', {}, {}, async (env) => { await casUpdate(env, `invoice-claim:v1:${PL}`, () => ({ op: 'set', value: JSON.stringify({ channel: 'upi', ref: 'upi-1', claimedAt: ago(1) }), result: null })) }],
    ['checkout delivery paused', {}, {}, async (env) => { await casUpdate(env, CHECKOUT_CONTROL_KEY, () => ({ op: 'set', value: JSON.stringify({ paused: true }), result: null })) }],
    ['coupon holder', {}, { expectedHolder: 'coupon:12345678:a1' }, async (env) => { await setGate(env, { holder: 'coupon:12345678:a1', at: ago(5), rozoPaymentId: ROZO_ID }) }],
    ['tiers off', {}, {}, () => {}],
  ]
  for (const [name, up, reqOver, mutate] of cases) {
    it(name, async () => {
      const { calls } = stub(up)
      const { env, kv } = makeEnv(name === 'tiers off' ? { FUNDER_TIERS_ENABLED: 'false' } : {})
      const gate = await seedStuck(env, kv)
      await mutate(env, kv)
      const before = await casRead(env, coinbaseExecGateKey(PL))
      const holderOverride = reqOver.expectedHolder ? { expectedHolderAt: (await readCoinbaseExecGate(env, PL))!.at } : {}
      const res = await handleApprovedRepay(repayReq(gate, { ...reqOver, ...holderOverride }), env)
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(calls.pay).toHaveLength(0)
      expect((await casRead(env, coinbaseExecGateKey(PL))).value).toBe(before.value)
    })
  }

  it('the funder the same rule picks now is not the recorded funder (T2 no longer configured): refused', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv({ FUNDER_T2_ADDRESS: '0x5000000000000000000000000000000000000005' })
    const gate = await seedStuck(env, kv)
    const res = await handleApprovedRepay(repayReq(gate), env)
    expect(res.status).toBe(409)
    expect(((await res.json()) as any).error).toMatch(/re-selection|same wallet/)
    expect(calls.pay).toHaveLength(0)
  })

  it('invoice above 210 USD is refused', async () => {
    const { calls } = stub({ coinbase: [session({ amount: '210.01' })], order: order({ destination: { amount: '211', chainId: '8453', receiverAddress: T2 } }) })
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv, { rec: { invoiceAmountAtomic: '210010000' } })
    const res = await handleApprovedRepay(repayReq(gate, { expectedAmountAtomic: '210010000' }), env)
    expect(res.status).toBe(409)
    expect(calls.pay).toHaveLength(0)
  })

  it('daily cap: a fourth re-pay on one UTC day is refused (count) and the sum cap holds', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    await casUpdate(env, approvedRepayDailyKey(new Date()), () => ({ op: 'set', value: JSON.stringify({ count: 3, atomic: '30000000' }), result: null }))
    expect((await handleApprovedRepay(repayReq(gate), env)).status).toBe(429)
    await casUpdate(env, approvedRepayDailyKey(new Date()), () => ({ op: 'set', value: JSON.stringify({ count: 1, atomic: '415000000' }), result: null }))
    expect((await handleApprovedRepay(repayReq(gate), env)).status).toBe(429)
    await casUpdate(env, approvedRepayDailyKey(new Date()), () => ({ op: 'set', value: 'garbage', result: null }))
    expect((await handleApprovedRepay(repayReq(gate), env)).status).toBe(429)
    expect(calls.pay).toHaveLength(0)
  })

  it('Coinbase turns non-payable between the first read and the pre-signer re-read: not sent, gate says not_sent, a later call may proceed', async () => {
    const { calls, up } = stub({ coinbase: [session(), session(), session({ status: 'PAYMENT_SESSION_STATUS_CAPTURE_PENDING' })] })
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    const res = await handleApprovedRepay(repayReq(gate), env)
    expect(res.status).toBe(409)
    expect(calls.pay).toHaveLength(0)
    const g = (await readCoinbaseExecGate(env, PL))!
    expect(g.repay).toMatchObject({ phase: 'answered', outcome: 'not_sent' })
    // Daily ledger given back.
    expect(JSON.parse((await casRead(env, approvedRepayDailyKey(new Date()))).value!)).toEqual({ count: 0, atomic: '0' })
    // The not_sent holder is a definite answer: the next approved call runs.
    up.coinbase = [session()]
    const res2 = await handleApprovedRepay(repayReq({ holder: g.holder, at: g.at }), env)
    expect(res2.status).toBe(200)
    expect(calls.pay).toHaveLength(1)
  })
})

describe('approved re-pay: UTC midnight between reservation and send', () => {
  it('never sends on the next UTC day against the previous day caps', async () => {
    const midnight = Date.UTC(2030, 0, 2)
    const t0 = midnight - 1000
    const { calls } = stub({ coinbase: [session({ expiresAt: new Date(t0 + 6 * 60 * MIN).toISOString() })] })
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    let n = 0
    // Calls 1-4 (first Coinbase read, ledger day, handover, re-read) are before midnight;
    // midnight passes while the `sent` CAS is in flight.
    const nowFn = () => (n++ < 4 ? t0 : midnight + 1000)
    const req = parseRequest({ plId: PL, rozoPaymentId: ROZO_ID, expectedHolder: gate.holder, expectedHolderAt: gate.at, expectedAmountAtomic: AMOUNT_ATOMIC, approval: { by: 'founder', ref: 'midnight test ref' } }) as RepayRequest
    const r = await runApprovedRepay(env, req, nowFn)
    expect(r.status).toBe(409)
    expect(String(r.body.error)).toMatch(/UTC day changed/)
    expect(calls.pay).toHaveLength(0)
    expect((await readCoinbaseExecGate(env, PL))!.repay).toMatchObject({ phase: 'answered', outcome: 'not_sent' })
    expect(JSON.parse((await casRead(env, approvedRepayDailyKey(new Date(t0)))).value!)).toEqual({ count: 0, atomic: '0' })
  })
})

// ── unknown outcome: the founder admin secret is also required ──────────────

describe('approved re-pay: unknown outcome also needs the founder admin secret (2026-12-14)', () => {
  async function snapshot(env: Env, kv: ReturnType<typeof makeKv>) {
    return {
      kv: JSON.stringify([...kv._store.entries()].sort()),
      gate: (await casRead(env, coinbaseExecGateKey(PL))).value,
      own: (await casRead(env, approvedRepayDailyKey(new Date()))).value,
      coinbase: (await readDailySpentAtomic(env, new Date(), 'coinbase')).toString(),
    }
  }

  for (const [name, admin] of [
    ['no x-admin-secret header', undefined],
    ['wrong x-admin-secret', 'test-admin-secret-wrong'],
    ['empty x-admin-secret', ''],
    ['x-admin-secret carrying the scoped re-pay secret', REPAY_SECRET],
    ['x-admin-secret differing only in case', ADMIN_SECRET.toUpperCase()],
  ] as const) {
    it(`acceptance + holder older than 1 h + ${name}: 403, nothing written, nothing sent, no cap used`, async () => {
      const { calls } = stub()
      const { env, kv } = makeEnv()
      const gate = await seedStuck(env, kv, { status: 'manual_review', answer: null, gateAgoMin: 120 })
      const before = await snapshot(env, kv)
      const res = await handleApprovedRepay(repayReq(gate, acceptance(gate), REPAY_SECRET, admin), env)
      expect(res.status).toBe(403)
      expect(((await res.json()) as any).error).toMatch(/founder admin secret/)
      expect(calls.pay).toHaveLength(0)
      expect(await snapshot(env, kv)).toEqual(before)
      expect((await readCoinbaseExecGate(env, PL))!.holder).toBe(EVT)
    })
  }

  for (const [name, over] of [
    ['PAYINVOICE_ADMIN_SECRET unset', { PAYINVOICE_ADMIN_SECRET: undefined }],
    ['PAYINVOICE_ADMIN_SECRET empty', { PAYINVOICE_ADMIN_SECRET: '' }],
  ] as const) {
    it(`fail closed: ${name} makes the unknown-outcome branch impossible (even with an empty header)`, async () => {
      const { calls } = stub()
      const { env, kv } = makeEnv(over as Record<string, unknown>)
      const gate = await seedStuck(env, kv, { status: 'manual_review', answer: null, gateAgoMin: 120 })
      const before = await snapshot(env, kv)
      for (const admin of [undefined, '', ADMIN_SECRET]) {
        expect((await handleApprovedRepay(repayReq(gate, acceptance(gate), REPAY_SECRET, admin), env)).status).toBe(403)
      }
      expect(calls.pay).toHaveLength(0)
      expect(await snapshot(env, kv)).toEqual(before)
    })
  }

  it('the admin check uses the shared constant-time compare against PAYINVOICE_ADMIN_SECRET', async () => {
    stub()
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv, { status: 'manual_review', answer: null, gateAgoMin: 120 })
    const spy = vi.mocked(timingSafeEqualStr)
    spy.mockClear()
    await handleApprovedRepay(repayReq(gate, acceptance(gate), REPAY_SECRET, 'test-admin-secret-wrong'), env)
    expect(spy).toHaveBeenCalledWith('test-admin-secret-wrong', ADMIN_SECRET)
  })

  it('the admin secret alone (no scoped secret) is 401 on the unknown branch; with the switch off it is 404', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv, { status: 'manual_review', answer: null, gateAgoMin: 120 })
    expect((await handleApprovedRepay(repayReq(gate, acceptance(gate), null, ADMIN_SECRET), env)).status).toBe(401)
    expect((await handleApprovedRepay(repayReq(gate, acceptance(gate), ADMIN_SECRET, ADMIN_SECRET), env)).status).toBe(401)
    const off = makeEnv({ APPROVED_REPAY_ENABLED: 'false' })
    const offGate = await seedStuck(off.env, off.kv, { status: 'manual_review', answer: null, gateAgoMin: 120 })
    expect((await handleApprovedRepay(repayReq(offGate, acceptance(offGate), REPAY_SECRET, ADMIN_SECRET), off.env)).status).toBe(404)
    expect(calls.pay).toHaveLength(0)
  })

  it('the body can never set the admin flag: parseRequest ignores it and runApprovedRepay refuses', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv, { status: 'manual_review', answer: null, gateAgoMin: 120 })
    const req = parseRequest({ plId: PL, rozoPaymentId: ROZO_ID, expectedHolder: gate.holder, expectedHolderAt: gate.at, expectedAmountAtomic: AMOUNT_ATOMIC, approval: { by: 'founder', ref: 'body flag test ref' }, founderAdminVerified: true, ...acceptance(gate) }) as RepayRequest
    expect(req.founderAdminVerified).toBe(false)
    expect((await runApprovedRepay(env, req)).status).toBe(403)
    // A sent header in the body is not a header either.
    const res = await handleApprovedRepay(repayReq(gate, { ...acceptance(gate), 'x-admin-secret': ADMIN_SECRET }), env)
    expect(res.status).toBe(403)
    expect(calls.pay).toHaveLength(0)
  })

  it('with both secrets, acceptance and age: pays once and records that the founder admin secret was used', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv, { status: 'manual_review', answer: null, gateAgoMin: 120 })
    const res = await handleApprovedRepay(repayReq(gate, acceptance(gate), REPAY_SECRET, ADMIN_SECRET), env)
    expect(res.status).toBe(200)
    expect(calls.pay).toHaveLength(1)
    const started = readRec(kv).events.find((e) => e.kind === 'approved_repay_started')!
    expect((started.detail as any).founder_admin_secret_used).toBe(true)
  })

  it('both secrets but no acceptance, or younger than 1 hour: still refused (admin secret adds, never replaces)', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv, { status: 'manual_review', answer: null, gateAgoMin: 120 })
    const r1 = await handleApprovedRepay(repayReq(gate, {}, REPAY_SECRET, ADMIN_SECRET), env)
    expect(r1.status).toBe(409)
    expect(((await r1.json()) as any).error).toMatch(/acceptUnknownOutcome/)
    const young = makeEnv()
    const yGate = await seedStuck(young.env, young.kv, { status: 'manual_review', answer: null, gateAgoMin: 30 })
    expect((await handleApprovedRepay(repayReq(yGate, acceptance(yGate), REPAY_SECRET, ADMIN_SECRET), young.env)).status).toBe(409)
    expect(calls.pay).toHaveLength(0)
  })

  it('definite path: no, wrong or right admin header give the same result (header ignored there)', async () => {
    for (const admin of [undefined, 'test-admin-secret-wrong', ADMIN_SECRET]) {
      const { calls } = stub()
      const { env, kv } = makeEnv()
      const gate = await seedStuck(env, kv)
      const res = await handleApprovedRepay(repayReq(gate, {}, REPAY_SECRET, admin), env)
      const body = await res.json() as any
      expect(res.status).toBe(200)
      expect(body.outcome).toBe('paid')
      expect(calls.pay).toHaveLength(1)
      const started = readRec(kv).events.find((e) => e.kind === 'approved_repay_started')!
      expect((started.detail as any).founder_admin_secret_used).toBe(false)
      vi.unstubAllGlobals()
    }
  })

  it('no oracle: on refusals before the unknown branch a wrong admin header changes neither status nor body', async () => {
    for (const setup of ['holder-mismatch', 'not-parked', 'no-acceptance'] as const) {
      const bodies: string[] = []
      for (const admin of [undefined, 'test-admin-secret-wrong', ADMIN_SECRET]) {
        stub()
        const { env, kv } = makeEnv()
        const gate = setup === 'no-acceptance'
          ? await seedStuck(env, kv, { status: 'manual_review', answer: null, gateAgoMin: 120 })
          : await seedStuck(env, kv, setup === 'not-parked' ? { rec: { status: 'paying' as FulfillmentRecord['status'] } } : {})
        const target = setup === 'holder-mismatch' ? { holder: 'evt-someone-else', at: gate.at } : gate
        const res = await handleApprovedRepay(repayReq(target, {}, REPAY_SECRET, admin), env)
        // holderAt is the per-test seed time; everything else must be identical.
        const { holderAt: _at, ...rest } = (await res.json()) as any
        bodies.push(`${res.status} ${JSON.stringify(rest)}`)
        vi.unstubAllGlobals()
      }
      expect(new Set(bodies).size).toBe(1)
    }
  })

  it('dryRun needs no admin secret and reports needsFounderAdminSecret only for an unknown outcome; header does not change the answer', async () => {
    const dry = (admin?: string) => new Request('https://router.test/admin/coinbase-approved-repay', {
      method: 'POST',
      headers: { 'x-approved-repay-secret': REPAY_SECRET, 'content-type': 'application/json', ...(admin !== undefined ? { 'x-admin-secret': admin } : {}) },
      body: JSON.stringify({ plId: PL, rozoPaymentId: ROZO_ID, dryRun: true }),
    })
    for (const [answer, expected] of [[null, true], [undefined, false]] as const) {
      const seen: string[] = []
      for (const admin of [undefined, 'test-admin-secret-wrong', ADMIN_SECRET]) {
        const { calls } = stub()
        const { env, kv } = makeEnv()
        await seedStuck(env, kv, answer === null ? { status: 'manual_review', answer: null, gateAgoMin: 120 } : {})
        const before = await snapshot(env, kv)
        const res = await handleApprovedRepay(dry(admin), env)
        const body = await res.json() as any
        expect(res.status).toBe(200)
        expect(body.needsFounderAdminSecret).toBe(expected)
        expect(body.needsUnknownOutcomeAcceptance).toBe(expected)
        expect(calls.pay).toHaveLength(0)
        expect(await snapshot(env, kv)).toEqual(before)
        const { holderAt: _at, ...rest } = body
        seen.push(JSON.stringify(rest))
        vi.unstubAllGlobals()
      }
      expect(new Set(seen).size).toBe(1)
    }
  })
})

// ── outcomes, never resent ──────────────────────────────────────────────────

describe('approved re-pay: outcomes', () => {
  for (const [name, cfg] of [
    ['signer 500', { payStatus: 500, payBody: { error: 'boom' } }],
    ['signer 500 signed:false BAD_RESPONSE (not allowlisted)', { payStatus: 500, payBody: { signed: false, code: 'BAD_RESPONSE' } }],
    ['signer timeout (fetch throws)', { payThrows: true }],
  ] as const) {
    it(`${name}: unknown, one alert, never resent, a second call is refused`, async () => {
      const { calls } = stub(cfg as Partial<Up>)
      const { env, kv } = makeEnv()
      const gate = await seedStuck(env, kv)
      const res = await handleApprovedRepay(repayReq(gate), env)
      expect(((await res.json()) as any).outcome).toBe('unknown')
      expect(calls.pay).toHaveLength(1)
      expect(calls.alerts.some((a) => a.includes('UNKNOWN'))).toBe(true)
      const g = (await readCoinbaseExecGate(env, PL))!
      expect(g.repay).toMatchObject({ phase: 'answered', outcome: 'unknown' })
      expect(readRec(kv).status).toBe('failed_pay_invoice')
      const res2 = await handleApprovedRepay(repayReq({ holder: g.holder, at: g.at }), env)
      expect(res2.status).toBe(409)
      expect(calls.pay).toHaveLength(1)
    })
  }

  it('definite refusal: outcome refused, coinbase ledger given back, a later approved call may run', async () => {
    const { calls, up } = stub({ payStatus: 409, payBody: { signed: false, code: 'ORDER_UNDERPAID' } })
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    const res = await handleApprovedRepay(repayReq(gate), env)
    expect(((await res.json()) as any).outcome).toBe('refused')
    const g = (await readCoinbaseExecGate(env, PL))!
    expect(g.repay).toMatchObject({ phase: 'answered', outcome: 'refused', httpStatus: 409, code: 'ORDER_UNDERPAID' })
    up.payStatus = 200
    up.payBody = CAPTURED
    const res2 = await handleApprovedRepay(repayReq({ holder: g.holder, at: g.at }), env)
    expect(res2.status).toBe(200)
    expect(calls.pay).toHaveLength(2)
    expect(readRec(kv).status).toBe('paid')
  })

  it('capture pending: record stays parked (no new status), gate answered capture_pending', async () => {
    stub({ payBody: PENDING })
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv, { status: 'manual_review' })
    const res = await handleApprovedRepay(repayReq(gate), env)
    expect(((await res.json()) as any).outcome).toBe('capture_pending')
    expect(readRec(kv).status).toBe('manual_review')
    expect((await readCoinbaseExecGate(env, PL))!.repay).toMatchObject({ phase: 'answered', outcome: 'capture_pending' })
  })

  it('KV writes lost after the send: the DO gate still holds the answer and the record is never payable again', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    kv._failPutFor.add(KEY)
    const res = await handleApprovedRepay(repayReq(gate), env)
    expect(res.status).toBe(200)
    expect(readRec(kv).status).toBe('failed_pay_invoice')
    const g = (await readCoinbaseExecGate(env, PL))!
    expect(g.repay).toMatchObject({ phase: 'answered', outcome: 'paid' })
    // A second call against the new holder is refused (paid is not a refusal).
    kv._failPutFor.clear()
    expect((await handleApprovedRepay(repayReq({ holder: g.holder, at: g.at }), env)).status).toBe(409)
    expect(calls.pay).toHaveLength(1)
  })
})

// ── atomic handover races ───────────────────────────────────────────────────

describe('approved re-pay: atomic handover', () => {
  it('two concurrent approved calls for one bill: exactly one signer call', async () => {
    let open!: () => void
    const { calls } = stub({ payGate: new Promise<void>((r) => (open = r)) })
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    const a = handleApprovedRepay(repayReq(gate), env)
    const b = handleApprovedRepay(repayReq(gate), env)
    await new Promise((r) => setTimeout(r, 50))
    open()
    const statuses = (await Promise.all([a, b])).map((r) => r.status).sort()
    expect(statuses).toEqual([200, 409])
    expect(calls.pay).toHaveLength(1)
  })

  it('a replaced approved re-pay holder in `preparing` can never move to `sent`', async () => {
    stub()
    const { env, kv } = makeEnv()
    await seedStuck(env, kv)
    const stale: ExecGateHolder = { holder: 'approved-repay:00000000-0000-0000-0000-000000000001', at: ago(3), rozoPaymentId: ROZO_ID, repay: { phase: 'preparing', previous: { holder: EVT, at: ago(5) }, approvalRef: 'r', unknownOutcomeAccepted: false } }
    await setGate(env, stale)
    const res = await handleApprovedRepay(repayReq(stale), env)
    expect(res.status).toBe(200)
    const moved = await updateOwnCoinbaseExecGate(env, PL, stale, (cur) => ({ ...cur, repay: { ...cur.repay!, phase: 'sent' } }))
    expect(moved).toBe(false)
  })

  it('a previous re-pay that answered paid or capture_pending is never replaced, even with acceptance', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv()
    await seedStuck(env, kv)
    for (const outcome of ['paid', 'capture_pending'] as const) {
      const g: ExecGateHolder = { holder: 'approved-repay:00000000-0000-0000-0000-000000000003', at: ago(120), rozoPaymentId: ROZO_ID, repay: { phase: 'answered', outcome, sentAt: ago(120), previous: { holder: EVT, at: ago(130) }, approvalRef: 'r', unknownOutcomeAccepted: false } }
      await setGate(env, g)
      expect((await handleApprovedRepay(repayReq(g, acceptance(g), REPAY_SECRET, ADMIN_SECRET), env)).status).toBe(409)
    }
    expect(calls.pay).toHaveLength(0)
  })

  it('an approved re-pay holder in `sent` is never replaced without acceptance, and only after 1 hour with it', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv()
    await seedStuck(env, kv)
    const sentHolder: ExecGateHolder = { holder: 'approved-repay:00000000-0000-0000-0000-000000000002', at: ago(40), rozoPaymentId: ROZO_ID, repay: { phase: 'sent', sentAt: ago(40), previous: { holder: EVT, at: ago(45) }, approvalRef: 'r', unknownOutcomeAccepted: false } }
    await setGate(env, sentHolder)
    expect((await handleApprovedRepay(repayReq(sentHolder), env)).status).toBe(409)
    expect((await handleApprovedRepay(repayReq(sentHolder, acceptance(sentHolder), REPAY_SECRET, ADMIN_SECRET), env)).status).toBe(409)
    expect(calls.pay).toHaveLength(0)
    const old: ExecGateHolder = { ...sentHolder, at: ago(70), repay: { ...sentHolder.repay!, sentAt: ago(61) } }
    await setGate(env, old)
    // Acceptance and age without the founder admin secret: still refused.
    expect((await handleApprovedRepay(repayReq(old, acceptance(old)), env)).status).toBe(403)
    expect(calls.pay).toHaveLength(0)
    expect((await handleApprovedRepay(repayReq(old, acceptance(old), REPAY_SECRET, ADMIN_SECRET), env)).status).toBe(200)
    expect(calls.pay).toHaveLength(1)
  })
})

// ── sweep confirmation ──────────────────────────────────────────────────────

describe('sweep: approved re-pay confirmation (keyed on the DO gate holder)', () => {
  function repayGate(phase: 'preparing' | 'sent' | 'answered', outcome?: any, sentAgoMin = 5): ExecGateHolder {
    return {
      holder: 'approved-repay:00000000-0000-0000-0000-00000000000a',
      at: ago(sentAgoMin + 1),
      rozoPaymentId: ROZO_ID,
      repay: { phase, ...(outcome ? { outcome } : {}), ...(phase !== 'preparing' ? { sentAt: ago(sentAgoMin) } : {}), previous: { holder: EVT, at: ago(60) }, approvalRef: 'r', unknownOutcomeAccepted: false },
    }
  }
  const settled = session({ status: 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED' })

  for (const start of ['manual_review', 'failed_pay_invoice'] as const) {
    for (const [phase, outcome] of [['sent', undefined], ['answered', 'capture_pending'], ['answered', 'unknown'], ['answered', 'paid']] as const) {
      it(`${start}, re-pay ${phase}${outcome ? `/${outcome}` : ''}, Coinbase settled → paid + delivery report (no KV re-pay event needed)`, async () => {
        const { calls } = stub({ coinbase: [settled] })
        const { env, kv } = makeEnv()
        await seedStuck(env, kv, { status: start })
        await setGate(env, repayGate(phase, outcome))
        await sweepCoinbaseFulfillments(env)
        const rec = readRec(kv)
        expect(rec.status).toBe('paid')
        expect(rec.events.some((e) => e.kind === 'approved_repay_confirmed')).toBe(true)
        expect(calls.delivered).toBe(1)
        expect(calls.pay).toHaveLength(0)
      })
    }

    it(`${start}, re-pay sent, Coinbase still CREATED after 30 min → stays parked, exactly one alert over two sweeps`, async () => {
      const { calls } = stub({ coinbase: [session()] })
      const { env, kv } = makeEnv()
      await seedStuck(env, kv, { status: start })
      await setGate(env, repayGate('sent', undefined, 31))
      await sweepCoinbaseFulfillments(env)
      await sweepCoinbaseFulfillments(env)
      expect(readRec(kv).status).toBe(start)
      expect(calls.alerts.filter((a) => a.includes('Approved re-pay'))).toHaveLength(1)
      expect((await casRead(env, approvedRepayAlertKey(PL, repayGate('sent').holder))).value).not.toBeNull()
      expect(calls.pay).toHaveLength(0)
    })
  }

  it('alert claim left pending by a crash is retried after the retry window, not before', async () => {
    const { calls } = stub({ coinbase: [session()] })
    const { env, kv } = makeEnv()
    await seedStuck(env, kv)
    const g = repayGate('sent', undefined, 31)
    await setGate(env, g)
    const key = approvedRepayAlertKey(PL, g.holder)
    await casUpdate(env, key, () => ({ op: 'set', value: JSON.stringify({ state: 'pending', at: new Date(Date.now() - APPROVED_REPAY_ALERT_RETRY_MS + MIN).toISOString() }), result: null }))
    await sweepCoinbaseFulfillments(env)
    expect(calls.alerts).toHaveLength(0)
    await casUpdate(env, key, () => ({ op: 'set', value: JSON.stringify({ state: 'pending', at: new Date(Date.now() - APPROVED_REPAY_ALERT_RETRY_MS - MIN).toISOString() }), result: null }))
    await sweepCoinbaseFulfillments(env)
    await sweepCoinbaseFulfillments(env)
    expect(calls.alerts.filter((a) => a.includes('Approved re-pay'))).toHaveLength(1)
    expect(JSON.parse((await casRead(env, key)).value!).state).toBe('sent')
  })

  it('property: any interleaving of crash, channel failure and time (past 24 h, days) ends in exactly one delivered alert after recovery, never a payment', async () => {
    let seed = 20261214
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    for (let run = 0; run < 150; run++) {
      const { up, calls } = stub({ coinbase: [session()] })
      const { env, kv } = makeEnv()
      await seedStuck(env, kv)
      const g = repayGate('sent', undefined, 31)
      await setGate(env, g)
      const gateBefore = (await casRead(env, coinbaseExecGateKey(PL))).value
      const statusBefore = readRec(kv).status
      const key = approvedRepayAlertKey(PL, g.holder)
      let now = Date.now()
      const attempts: number[] = []
      const sweep = async () => {
        const before = calls.alerts.length
        await sweepCoinbaseFulfillments(env, now)
        if (calls.alerts.length > before) attempts.push(now)
      }
      const steps = 3 + rnd(12)
      for (let i = 0; i < steps; i++) {
        switch (rnd(6)) {
          case 0: {
            // Crash after the claim, before any delivery (only possible before the marker is `sent`).
            const cur = (await casRead(env, key)).value
            if (!cur || JSON.parse(cur).state !== 'sent') {
              await casUpdate(env, key, () => ({ op: 'set', value: JSON.stringify({ state: 'pending', at: new Date(now).toISOString() }), result: null }))
            }
            break
          }
          case 1: up.alertFails = true; break
          case 2: up.alertFails = false; break
          case 3: now += (1 + rnd(20)) * MIN; break
          case 4: now += (25 + rnd(96)) * 60 * MIN; break // 25 h to ~5 days
          default: await sweep()
        }
        expect(calls.alertsDelivered).toBeLessThanOrEqual(1)
      }
      // Channel recovers; time keeps passing.
      up.alertFails = false
      for (let i = 0; i < 4; i++) {
        now += 11 * MIN
        await sweep()
      }
      expect(calls.alertsDelivered).toBe(1)
      expect(JSON.parse((await casRead(env, key)).value!).state).toBe('sent')
      // Delivered → leaves the scan set: days later no Coinbase read, no alert.
      const reads = calls.coinbase
      now += 3 * 24 * 60 * MIN
      await sweep()
      expect(calls.coinbase).toBe(reads)
      expect(calls.alertsDelivered).toBe(1)
      // Bounded cadence: attempts at least the retry window apart (one per sweep at most).
      for (let i = 1; i < attempts.length; i++) expect(attempts[i] - attempts[i - 1]).toBeGreaterThanOrEqual(APPROVED_REPAY_ALERT_RETRY_MS)
      // Alerting only: no signer call, gate untouched, record still parked.
      expect(calls.pay).toHaveLength(0)
      expect((await casRead(env, coinbaseExecGateKey(PL))).value).toBe(gateBefore)
      expect(readRec(kv).status).toBe(statusBefore)
      vi.unstubAllGlobals()
    }
  })

  it('past the 24 h window an undelivered alert keeps the record in the scan set until delivered', async () => {
    const { up, calls } = stub({ coinbase: [session()], alertFails: true })
    const { env, kv } = makeEnv()
    await seedStuck(env, kv)
    const g = repayGate('sent', undefined, 31)
    await setGate(env, g)
    let now = Date.now()
    await sweepCoinbaseFulfillments(env, now)
    now += 3 * 24 * 60 * MIN
    up.alertFails = false
    await sweepCoinbaseFulfillments(env, now)
    expect(calls.alertsDelivered).toBe(1)
    expect(calls.pay).toHaveLength(0)
  })

  it('a failed alert delivery keeps the claim pending, so a later sweep retries it', async () => {
    const { calls } = stub({ coinbase: [session()], alertFails: true })
    const { env, kv } = makeEnv()
    await seedStuck(env, kv)
    const g = repayGate('sent', undefined, 31)
    await setGate(env, g)
    await sweepCoinbaseFulfillments(env)
    expect(calls.alerts.filter((a) => a.includes('Approved re-pay')).length).toBeGreaterThan(0)
    const claim = JSON.parse((await casRead(env, approvedRepayAlertKey(PL, g.holder))).value!)
    expect(claim.state).toBe('pending')
    expect(readRec(kv).events.some((e: any) => e.kind === 'approved_repay_unresolved')).toBe(false)
  })

  it('re-pay sent < 30 min ago and Coinbase still CREATED: no change, no alert', async () => {
    const { calls } = stub({ coinbase: [session()] })
    const { env, kv } = makeEnv()
    await seedStuck(env, kv)
    await setGate(env, repayGate('sent', undefined, 5))
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).status).toBe('failed_pay_invoice')
    expect(calls.alerts).toHaveLength(0)
  })

  it('re-pay never sent (preparing) but Coinbase settled: not marked paid by us, one alert', async () => {
    const { calls } = stub({ coinbase: [settled] })
    const { env, kv } = makeEnv()
    await seedStuck(env, kv)
    await setGate(env, repayGate('preparing'))
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).status).toBe('failed_pay_invoice')
    expect(calls.alerts.filter((a) => a.includes('never sent'))).toHaveLength(1)
  })

  it('an ordinary webhook holder on a parked record is left alone', async () => {
    const { calls } = stub({ coinbase: [settled] })
    const { env, kv } = makeEnv()
    await seedStuck(env, kv)
    await sweepCoinbaseFulfillments(env)
    expect(readRec(kv).status).toBe('failed_pay_invoice')
    expect(calls.coinbase).toBe(0)
  })
})

// ── admin clear of an approved re-pay holder ────────────────────────────────

describe('admin gate clear: approved re-pay holder waits like an admin-pay holder', () => {
  const clearReq = (holder: string) => new Request('https://router.test/admin/coinbase-exec-gate/clear', {
    method: 'POST',
    headers: { 'x-admin-secret': ADMIN_SECRET, 'content-type': 'application/json' },
    body: JSON.stringify({ plId: PL, expectedHolder: holder, evidence: 'checked Coinbase CREATED and signer logs', clearedBy: 'test' }),
  })
  const mk = (phase: 'preparing' | 'sent' | 'answered', outcome: any, sentAgoMin: number): ExecGateHolder => ({
    holder: 'approved-repay:00000000-0000-0000-0000-00000000000b',
    at: ago(sentAgoMin + 1),
    rozoPaymentId: ROZO_ID,
    repay: { phase, ...(outcome ? { outcome } : {}), sentAt: ago(sentAgoMin), previous: { holder: EVT, at: ago(90) }, approvalRef: 'r', unknownOutcomeAccepted: false },
  })

  for (const [name, gate, want] of [
    ['sent 10 min ago: refused (may be in flight)', mk('sent', undefined, 10), 409],
    ['answered unknown 10 min ago: refused', mk('answered', 'unknown', 10), 409],
    ['answered capture_pending 10 min ago: refused', mk('answered', 'capture_pending', 10), 409],
    ['sent 61 min ago: cleared', mk('sent', undefined, 61), 200],
    ['answered refused: cleared at once', mk('answered', 'refused', 1), 200],
    ['answered not_sent: cleared at once', mk('answered', 'not_sent', 1), 200],
  ] as const) {
    it(name, async () => {
      stub({ coinbase: [session()] })
      const { env, kv } = makeEnv()
      await seedStuck(env, kv)
      await setGate(env, gate)
      const res = await handleCoinbaseExecGateClear(clearReq(gate.holder), env)
      expect(res.status).toBe(want)
      expect(!!(await readCoinbaseExecGate(env, PL))).toBe(want !== 200)
    })
  }

  it('exact release: a phase change under the same holder and `at` is never cleared', async () => {
    stub()
    const { env } = makeEnv()
    const read = mk('preparing', undefined, 1)
    await setGate(env, read)
    await setGate(env, { ...read, repay: { ...read.repay!, phase: 'sent' } })
    expect(await releaseExactCoinbaseExecGate(env, PL, read)).toBe(false)
    expect((await readCoinbaseExecGate(env, PL))!.repay!.phase).toBe('sent')
  })
})

// ── review follow-ups ───────────────────────────────────────────────────────

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => (resolve = r))
  return { promise, resolve }
}

describe('approved re-pay: funder balance before the handover', () => {
  it('balance below the bill: FUNDER_BALANCE_LOW, no gate change, no ledger use, no signer call', async () => {
    const { calls } = stub({ balance: 10_499_999n })
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    const before = (await casRead(env, coinbaseExecGateKey(PL))).value
    const res = await handleApprovedRepay(repayReq(gate), env)
    const body = await res.json() as any
    expect(res.status).toBe(409)
    expect(body.code).toBe('FUNDER_BALANCE_LOW')
    expect(calls.pay).toHaveLength(0)
    expect((await casRead(env, coinbaseExecGateKey(PL))).value).toBe(before)
    expect((await casRead(env, approvedRepayDailyKey(new Date()))).value).toBeNull()
  })

  it('balance unreadable on every RPC: FUNDER_BALANCE_UNREADABLE, nothing written', async () => {
    const { calls } = stub({ balance: null })
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    const before = (await casRead(env, coinbaseExecGateKey(PL))).value
    const res = await handleApprovedRepay(repayReq(gate), env)
    expect(res.status).toBe(503)
    expect((await res.json() as any).code).toBe('FUNDER_BALANCE_UNREADABLE')
    expect(calls.pay).toHaveLength(0)
    expect((await casRead(env, coinbaseExecGateKey(PL))).value).toBe(before)
  })

  it('balance exactly the bill amount pays', async () => {
    const { calls } = stub({ balance: BigInt(AMOUNT_ATOMIC) })
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    expect((await handleApprovedRepay(repayReq(gate), env)).status).toBe(200)
    expect(calls.pay).toHaveLength(1)
  })
})

describe('approved re-pay: any signature marker makes the answer unknown', () => {
  it('predicate: signed:true or signed_collector is never definite, whatever the status', () => {
    expect(signerAnswerDefinitelyUnsigned(409, { signed: false, code: 'ORDER_UNDERPAID' })).toBe(true)
    expect(signerAnswerDefinitelyUnsigned(409, { signed: true })).toBe(false)
    expect(signerAnswerDefinitelyUnsigned(409, { signed: false, signed_collector: '0x1234567890123456789012345678901234567890' })).toBe(false)
    expect(signerAnswerDefinitelyUnsigned(503, { signed: false, code: 'ORDER_UNREADABLE', signed_collector: 'x' })).toBe(false)
  })

  it('a bound 4xx answer carrying signed_collector is unknown and refused without acceptance', async () => {
    const { calls } = stub()
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv, { answer: { kind: 'pay_invoice_failed', status: 409, body: { signed: false, code: 'ORDER_UNDERPAID', signed_collector: '0xabcdef0000000000000000000000000000abcdef' } } })
    expect(currentHolderOutcome(gate, readRec(kv))).toBe('unknown')
    const res = await handleApprovedRepay(repayReq(gate), env)
    expect(res.status).toBe(409)
    expect((await res.json() as any).error).toMatch(/unknown outcome/)
    expect(calls.pay).toHaveLength(0)
  })
})

describe('approved re-pay: intents order re-read right before the send marker', () => {
  for (const [name, change] of [
    ['order status moved away from payment_payout_completed', { status: 'payment_refunded' }],
    ['payout destination changed', { destination: { receiverAddress: T3A, chainId: 8453, tokenSymbol: 'USDC', amountUnits: AMOUNT } }],
  ] as const) {
    it(`${name} after the handover: not_sent, ledgers returned, no signer call`, async () => {
      const ctl: { up?: Up } = {}
      const { up, calls } = stub({
        orderPause: {
          when: () => calls.coinbase >= 2, // the re-read after the Coinbase re-check
          gate: Promise.resolve(),
          reached: () => {
            ctl.up!.order = order(change as any)
          },
        },
      })
      ctl.up = up
      const { env, kv } = makeEnv()
      const gate = await seedStuck(env, kv)
      const res = await handleApprovedRepay(repayReq(gate), env)
      expect(res.status).toBe(409)
      expect(calls.pay).toHaveLength(0)
      expect((await readCoinbaseExecGate(env, PL))!.repay).toMatchObject({ phase: 'answered', outcome: 'not_sent' })
      expect(JSON.parse((await casRead(env, approvedRepayDailyKey(new Date()))).value!)).toEqual({ count: 0, atomic: '0' })
    })
  }
})

describe('approved re-pay: dry run shows earlier gate clears', () => {
  it('returns the clear log count and timestamps; still writes nothing', async () => {
    stub()
    const { env, kv } = makeEnv()
    await seedStuck(env, kv)
    const log = [{ at: '2026-12-13T10:00:00.000Z', clearedBy: 'founder' }, { at: '2026-12-13T12:00:00.000Z', clearedBy: 'founder' }]
    await casUpdate(env, `coinbase-pay-exec-clear-log:v1:${PL}`, () => ({ op: 'set', value: JSON.stringify(log), result: null }))
    const gateBefore = (await casRead(env, coinbaseExecGateKey(PL))).value
    const res = await handleApprovedRepay(new Request('https://router.test/admin/coinbase-approved-repay', {
      method: 'POST',
      headers: { 'x-approved-repay-secret': REPAY_SECRET, 'content-type': 'application/json' },
      body: JSON.stringify({ plId: PL, rozoPaymentId: ROZO_ID, dryRun: true }),
    }), env)
    const body = await res.json() as any
    expect(body.gateClears).toEqual({ count: 2, at: log.map((e) => e.at) })
    expect((await casRead(env, coinbaseExecGateKey(PL))).value).toBe(gateBefore)
  })
})

describe('approved re-pay: real interleavings', () => {
  it('two overlapping calls: the first paused after the Coinbase re-check is replaced and never sends; exactly one signer call', async () => {
    const pause = deferred()
    const reached = deferred()
    const { calls } = stub({ orderPause: { when: () => calls.coinbase >= 2, gate: pause.promise, reached: reached.resolve } })
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    const first = handleApprovedRepay(repayReq(gate), env)
    await reached.promise
    const a = await readCoinbaseExecGate(env, PL)
    expect(a!.repay?.phase).toBe('preparing')
    const second = await handleApprovedRepay(repayReq(a!), env)
    expect(second.status).toBe(200)
    expect(calls.pay).toHaveLength(1)
    pause.resolve()
    const r1 = await first
    expect(r1.status).toBe(503)
    expect((await r1.json() as any).sent).toBe(false)
    expect(calls.pay).toHaveLength(1)
    expect(calls.pay[0].body.rozo_payment_id).toBe(ROZO_ID)
  })

  const adminClear = (holder: string) => new Request('https://router.test/admin/coinbase-exec-gate/clear', {
    method: 'POST',
    headers: { 'x-admin-secret': ADMIN_SECRET, 'content-type': 'application/json' },
    body: JSON.stringify({ plId: PL, expectedHolder: holder, evidence: 'checked Coinbase CREATED and signer logs', clearedBy: 'test' }),
  })

  it('admin clear racing a repay paused before the send marker: the clear wins, the repay never sends', async () => {
    const pause = deferred()
    const reached = deferred()
    const { calls } = stub({ orderPause: { when: () => calls.coinbase >= 2, gate: pause.promise, reached: reached.resolve } })
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    const run = handleApprovedRepay(repayReq(gate), env)
    await reached.promise
    const a = await readCoinbaseExecGate(env, PL)
    const cleared = await handleCoinbaseExecGateClear(adminClear(a!.holder), env)
    expect(cleared.status).toBe(200)
    expect(await readCoinbaseExecGate(env, PL)).toBeNull()
    pause.resolve()
    const r = await run
    expect(r.status).toBe(503)
    expect(calls.pay).toHaveLength(0)
    expect(await readCoinbaseExecGate(env, PL)).toBeNull()
  })

  it('admin clear racing a repay in flight at the signer: refused (sent, < 1 h); the repay finishes once', async () => {
    const payGate = deferred()
    const { calls } = stub({ payGate: payGate.promise })
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    const run = handleApprovedRepay(repayReq(gate), env)
    for (let i = 0; i < 200 && calls.pay.length === 0; i++) await new Promise((r) => setTimeout(r, 1))
    expect(calls.pay).toHaveLength(1)
    const a = await readCoinbaseExecGate(env, PL)
    expect(a!.repay?.phase).toBe('sent')
    const cleared = await handleCoinbaseExecGateClear(adminClear(a!.holder), env)
    expect(cleared.status).toBe(409)
    expect((await readCoinbaseExecGate(env, PL))!.holder).toBe(a!.holder)
    payGate.resolve()
    expect((await run).status).toBe(200)
    expect(calls.pay).toHaveLength(1)
    expect(readRec(kv).status).toBe('paid')
  })
})

describe('sweep: parked gate reads are bounded and rotate', () => {
  it('reads at most SWEEP_MAX_PARKED_GATE_READS gates per tick, still sweeps normal records, reaches every parked record', async () => {
    // Coinbase settled: the normal paid record gets its delivery report, and
    // the re-pay holder (sent) is confirmed paid once its gate is read.
    const { calls } = stub({ coinbase: [session({ status: 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED' })] })
    const { env, kv } = makeEnv()
    await seedStuck(env, kv)
    const base = readRec(kv)
    kv._store.delete(KEY)
    for (let i = 0; i < 13; i++) {
      kv._store.set(`invoice-fulfillment:paymentSession_park${String(i).padStart(2, '0')}`, JSON.stringify({ ...base, status: 'manual_review' }))
    }
    // One approved re-pay holder among them, unconfirmed for 31 minutes.
    const target = 'paymentSession_park12'
    await casUpdate(env, coinbaseExecGateKey(target), () => ({ op: 'set', value: JSON.stringify({ holder: 'approved-repay:00000000-0000-0000-0000-0000000000cc', at: ago(40), rozoPaymentId: ROZO_ID, repay: { phase: 'sent', sentAt: ago(31), previous: { holder: EVT, at: ago(50) }, approvalRef: 'r', unknownOutcomeAccepted: false } }), result: null }))
    // A normal record the sweep must still handle: paid, delivery not reported.
    kv._store.set('invoice-fulfillment:paymentSession_zzNormal', JSON.stringify({ ...base, status: 'paid', paidAt: ago(5), deliveredReported: false }))
    // Count DO gate reads.
    const ns = (env as any).ATOMIC_STORE
    const realGet = ns.get.bind(ns)
    let gateReads = 0
    const readKeys = new Set<string>()
    ns.get = (id: any) => {
      const st = realGet(id)
      return {
        ...st,
        fetch: async (input: any, init?: any) => {
          const req = input instanceof Request ? input : new Request(input, init)
          const text = await req.clone().text()
          const m = text.match(/coinbase-pay-exec:v1:(paymentSession_park\d+)/)
          if (req.url.includes('/read') && m) {
            gateReads++
            readKeys.add(m[1])
          }
          return st.fetch(req)
        },
      }
    }
    let now = Date.now()
    await sweepCoinbaseFulfillments(env, now)
    expect(gateReads).toBeLessThanOrEqual(SWEEP_MAX_PARKED_GATE_READS)
    expect(JSON.parse(kv._store.get('invoice-fulfillment:paymentSession_zzNormal')!).deliveredReported).toBe(true)
    for (let t = 0; t < 2; t++) {
      gateReads = 0
      now += 2 * MIN // the production cron period
      await sweepCoinbaseFulfillments(env, now)
      expect(gateReads).toBeLessThanOrEqual(SWEEP_MAX_PARKED_GATE_READS)
    }
    // 13 parked, 5 per tick, persistent cursor: all read within 3 ticks.
    expect(readKeys.size).toBe(13)
    expect(JSON.parse(kv._store.get(`invoice-fulfillment:${target}`)!).status).toBe('paid')
    expect(calls.pay).toHaveLength(0)
  })
})

describe('sweep: parked cursor with a stable set and a 2-minute cron', () => {
  it('10 parked records, 2-minute ticks: every gate is read within 2 ticks, and again after', async () => {
    stub()
    const { env, kv } = makeEnv()
    await seedStuck(env, kv)
    const base = readRec(kv)
    kv._store.delete(KEY)
    for (let i = 0; i < 10; i++) kv._store.set(`invoice-fulfillment:paymentSession_park${String(i).padStart(2, '0')}`, JSON.stringify({ ...base, status: 'manual_review' }))
    const ns = (env as any).ATOMIC_STORE
    const realGet = ns.get.bind(ns)
    let tick = new Set<string>()
    ns.get = (id: any) => {
      const st = realGet(id)
      return {
        ...st,
        fetch: async (input: any, init?: any) => {
          const req = input instanceof Request ? input : new Request(input, init)
          const m = (await req.clone().text()).match(/coinbase-pay-exec:v1:(paymentSession_park\d+)/)
          if (req.url.includes('/read') && m) tick.add(m[1])
          return st.fetch(req)
        },
      }
    }
    let now = Date.UTC(2030, 0, 1)
    const seen: string[][] = []
    for (let t = 0; t < 4; t++) {
      tick = new Set()
      await sweepCoinbaseFulfillments(env, now)
      seen.push([...tick].sort())
      now += 2 * MIN
    }
    for (const s of seen) expect(s.length).toBe(SWEEP_MAX_PARKED_GATE_READS)
    expect(new Set([...seen[0], ...seen[1]]).size).toBe(10)
    expect(new Set([...seen[2], ...seen[3]]).size).toBe(10)
  })
})

describe('approved re-pay: the last Coinbase read before the send marker is the strict one', () => {
  it('Coinbase settles between the binding re-read and the final read: not_sent, no signer call', async () => {
    const created = session()
    const settled = session({ status: 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED' })
    const { calls } = stub({ coinbase: [created, created, created, settled] })
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    const res = await handleApprovedRepay(repayReq(gate), env)
    expect(res.status).toBe(409)
    expect(calls.coinbase).toBe(4)
    expect(calls.pay).toHaveLength(0)
    expect((await readCoinbaseExecGate(env, PL))!.repay).toMatchObject({ phase: 'answered', outcome: 'not_sent' })
  })
})

describe('sweep: reserved slots for approved re-pay confirmations', () => {
  async function seedOrdinary(env: Env, kv: ReturnType<typeof makeKv>, n: number) {
    await seedStuck(env, kv)
    const base = readRec(kv)
    kv._store.delete(KEY)
    const ids: string[] = []
    for (let i = 0; i < n; i++) {
      const id = `paymentSession_ord${String(i).padStart(2, '0')}`
      ids.push(id)
      kv._store.set(`invoice-fulfillment:${id}`, JSON.stringify({ ...base, status: 'capture_pending' }))
    }
    return { base, ids }
  }
  // Ordinary candidates acted on this tick, in order (first Coinbase read per id).
  const actedOrdinary = (urls: string[]) => {
    const out: string[] = []
    for (const u of urls) {
      const m = u.match(/paymentSession_ord\d+/)
      if (m && !out.includes(m[0])) out.push(m[0])
    }
    return out
  }

  it('no re-pay records: 25 ordinary confirm candidates, exactly the first 20 in the previous order', async () => {
    // Coinbase unreadable: ordinary confirms stay pending (the starvation case).
    const { calls } = stub({ coinbase: [null as any] })
    const { env, kv } = makeEnv()
    const { ids } = await seedOrdinary(env, kv, 25)
    const r = await sweepCoinbaseFulfillments(env)
    expect(r.acted).toBe(20)
    expect(actedOrdinary(calls.coinbaseUrls)).toEqual(ids.slice(0, 20))
  })

  it('25 ordinary confirm candidates plus 2 re-pay holders: both re-pays run every tick, ordinary keep their order', async () => {
    const { calls } = stub({ coinbase: [null as any] })
    const { env, kv } = makeEnv()
    const { base, ids } = await seedOrdinary(env, kv, 25)
    const repays = ['paymentSession_rp1', 'paymentSession_rp2']
    for (const [i, id] of repays.entries()) {
      kv._store.set(`invoice-fulfillment:${id}`, JSON.stringify({ ...base, status: 'manual_review' }))
      await casUpdate(env, coinbaseExecGateKey(id), () => ({ op: 'set', value: JSON.stringify({ holder: `approved-repay:00000000-0000-0000-0000-0000000000d${i}`, at: ago(40), rozoPaymentId: ROZO_ID, repay: { phase: 'sent', sentAt: ago(31), previous: { holder: EVT, at: ago(50) }, approvalRef: 'r', unknownOutcomeAccepted: false } }), result: null }))
    }
    const r = await sweepCoinbaseFulfillments(env)
    expect(r.acted).toBe(20)
    expect(actedOrdinary(calls.coinbaseUrls)).toEqual(ids.slice(0, 18))
    for (const id of repays) expect(calls.coinbaseUrls.some((u) => u.includes(id))).toBe(true)
    // Unconfirmed after 30 min with Coinbase unreadable: one alert each.
    expect(calls.alerts.filter((a) => a.includes('Approved re-pay'))).toHaveLength(2)
    expect(calls.pay).toHaveLength(0)
  })
})

describe('approved re-pay: expiry re-checked at send time', () => {
  it('just over 10 minutes left at the last read, under 10 at send: not_sent, ledgers returned, no signer call', async () => {
    const t0 = Date.UTC(2030, 0, 1, 12)
    const { calls } = stub({ coinbase: [session({ expiresAt: new Date(t0 + 10 * MIN + 30_000).toISOString() })] })
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    let n = 0
    // Calls 1-4 (first read, ledger day, handover, last strict read) at t0; the send-time check 60 s later.
    const nowFn = () => (n++ < 4 ? t0 : t0 + 60_000)
    const req = parseRequest({ plId: PL, rozoPaymentId: ROZO_ID, expectedHolder: gate.holder, expectedHolderAt: gate.at, expectedAmountAtomic: AMOUNT_ATOMIC, approval: { by: 'founder', ref: 'expiry boundary ref' } }) as RepayRequest
    const r = await runApprovedRepay(env, req, nowFn)
    expect(r.status).toBe(409)
    expect(String(r.body.error)).toMatch(/less than 10 minutes left at send time/)
    expect(calls.pay).toHaveLength(0)
    expect((await readCoinbaseExecGate(env, PL))!.repay).toMatchObject({ phase: 'answered', outcome: 'not_sent' })
    expect(JSON.parse((await casRead(env, approvedRepayDailyKey(new Date(t0)))).value!)).toEqual({ count: 0, atomic: '0' })
  })

  it('still over 10 minutes at send: pays', async () => {
    const t0 = Date.UTC(2030, 0, 1, 12)
    const { calls } = stub({ coinbase: [session({ expiresAt: new Date(t0 + 10 * MIN + 90_000).toISOString() })] })
    const { env, kv } = makeEnv()
    const gate = await seedStuck(env, kv)
    let n = 0
    const nowFn = () => (n++ < 4 ? t0 : t0 + 60_000)
    const req = parseRequest({ plId: PL, rozoPaymentId: ROZO_ID, expectedHolder: gate.holder, expectedHolderAt: gate.at, expectedAmountAtomic: AMOUNT_ATOMIC, approval: { by: 'founder', ref: 'expiry boundary ref' } }) as RepayRequest
    expect((await runApprovedRepay(env, req, nowFn)).status).toBe(200)
    expect(calls.pay).toHaveLength(1)
  })
})
