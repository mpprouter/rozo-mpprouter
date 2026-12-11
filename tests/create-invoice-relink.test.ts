/**
 * Coinbase create-invoice after the link's earlier Rozo order expired.
 *
 * Upstream keeps an orderId taken forever, so an unpaid order that expired
 * used to dead-end its Coinbase link: every later create answered 409
 * LINK_USED_OR_EXPIRED while the Coinbase link itself was still payable
 * (production, 2026-10-06). Now a fresh order is created under the next
 * deterministic `__retryN` slot, but only when every earlier order is
 * provably unfunded (relink-guard.ts): closed as payment_expired, no funding
 * evidence on the row, and tx-match's on-chain scan of every deposit address
 * (rotated-away legs included) answers nothing_found.
 *
 * The fetch mock models upstream uniqueness: a create with a taken orderId
 * answers 409 orderIdConflict, and creates are stored so concurrent callers
 * observe each other.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleCreateInvoice } from '../src/routes/create-invoice'
import { baseLinkIdOf, retryOrderIds } from '../src/mpp/contract-variant'
import { rowFundingEvidence } from '../src/routes/relink-guard'
import { SOLANA_PUBLIC_RPC } from '../src/routes/relink-solana'
import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import { cleanChain, OWNER, solanaRpcAnswer, solTransferTx, usdcTransferTx, USDC_ATA, type ChainState } from './helpers/solana-rpc-mock'

const LINK = 'paymentSession_11111111-2222-3333-4444-555555555555'
const PAST = '2020-01-01T00:00:00.000Z'
const FUTURE = '2999-01-01T00:00:00.000Z'

function makeEnv(): Env {
  const store = new Map<string, string>()
  return {
    PAYINVOICE_ADMIN_SECRET: 'test-admin-secret',
    ROZO_INTENTS_API_KEY: 'test-key',
    ATOMIC_STORE: makeAtomicStoreMock(),
    MPP_STORE: {
      get: async (k: string) => store.get(k) ?? null,
      put: async (k: string, v: string) => void store.set(k, v),
    },
  } as unknown as Env
}

/** Upstream orders keyed by orderId (models the unique (app_id, order_id) index). */
let orders: Map<string, any>
let createCalls: string[]
let scanCalls: string[]
/** tx-match answer per Rozo order id; default nothing_found for that order. */
let scanAnswer: (id: string) => Response
/** POST /payments/:id/checkout calls (Rozo ids) and the answer for them. */
let checkoutCalls: string[]
let checkoutAnswer: (id: string, body: any) => Response
/** Quote upstream answer. */
let quoteAnswer: () => Response
/** Status GET /payments/:id returns, by Rozo id (post-create re-check). */
let statusOverride: Map<string, string>
let nextId = 1
/** Delay (ms) inserted before each create so concurrent callers interleave. */
let createDelay = 0

function scanBody(id: string, verdict: string, status = 'payment_expired') {
  return Response.json({
    query_kind: 'order_id',
    tx_transfers: null,
    orders: [{ order_id: id, status, verdict, findings: [] }],
  })
}

/** Solana chain state the public RPC fake answers from (relink-solana.ts). */
let solana: ChainState
let solanaCalls: string[]

function installFetchMock() {
  solana = cleanChain()
  solanaCalls = []
  orders = new Map()
  createCalls = []
  scanCalls = []
  statusOverride = new Map()
  nextId = 1
  createDelay = 0
  scanAnswer = (id) => scanBody(id, 'nothing_found')
  checkoutCalls = []
  // Default /checkout: upstream re-prices the row in place and restarts its deadline.
  checkoutAnswer = (id, body) => {
    const row = [...orders.values()].find((r) => r.id === id)
    if (!row) return new Response('{"error":{"code":"paymentNotFound"}}', { status: 404 })
    row.expiresAt = FUTURE
    row.source = { ...row.source, chainId: body.source.chainId, tokenSymbol: body.source.tokenSymbol, receiverAddress: '0xNEWADDR' }
    return Response.json(row)
  }
  quoteAnswer = () =>
    Response.json({ invoice: { amount: '10.5' }, merchant: 'OpenRouter, Inc', linkId: LINK })
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (u === SOLANA_PUBLIC_RPC) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      solanaCalls.push(body.method)
      return solanaRpcAnswer(solana, body)
    }
    if (u.includes('/quote-invoice')) return quoteAnswer()
    if (u.includes('/tx-match')) {
      const q = new URL(u).searchParams.get('q') ?? ''
      scanCalls.push(q)
      return scanAnswer(q)
    }
    if (u.includes('/payments/order/')) {
      const oid = decodeURIComponent(u.split('/').pop() ?? '')
      const row = orders.get(oid)
      return row ? Response.json(row) : new Response('{"error":{"code":"paymentNotFound","message":"Payment not found"}}', { status: 404 })
    }
    if (u.includes('/checkout') && init?.method === 'POST') {
      const id = decodeURIComponent(u.split('/payments/')[1]?.split('/')[0] ?? '')
      checkoutCalls.push(id)
      return checkoutAnswer(id, JSON.parse(String(init?.body ?? '{}')))
    }
    if (u.includes('/payment-api') && init?.method === 'POST' && !u.includes('/checkout')) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      if (createDelay) await new Promise((r) => setTimeout(r, createDelay))
      createCalls.push(body.orderId)
      if (orders.has(body.orderId)) {
        return new Response(JSON.stringify({ error: 'orderIdConflict' }), { status: 409 })
      }
      const row = {
        id: `rozo-new-${nextId++}`,
        orderId: body.orderId,
        status: 'payment_unpaid',
        paymentLink: 'https://pay.rozo.ai/new',
        expiresAt: FUTURE,
        source: { chainId: body.source.chainId, tokenSymbol: body.source.tokenSymbol, amount: body.source.amount },
        metadata: body.metadata,
      }
      orders.set(body.orderId, row)
      return Response.json(row)
    }
    if (/\/payments\/[^/]+$/.test(u)) {
      const id = decodeURIComponent(u.split('/').pop() ?? '')
      const row = [...orders.values()].find((r) => r.id === id)
      if (!row) return new Response('{"error":{"code":"paymentNotFound","message":"Payment not found"}}', { status: 404 })
      return Response.json({ ...row, status: statusOverride.get(id) ?? row.status })
    }
    return new Response('{}', { status: 200 })
  }) as typeof fetch)
}

// The default earlier order is an EVM (Base) order: tx-match reads its
// forwarder, so `nothing_found` is a complete answer for it. Solana orders
// (which tx-match cannot read) are seeded explicitly with seedSolanaOrder.
function seedOrder(orderId: string, overrides: Record<string, unknown> = {}) {
  const row = {
    id: `old-${orderId.slice(-8)}`,
    orderId,
    status: 'payment_expired',
    expiresAt: PAST,
    refundStatus: 'none',
    paymentLink: 'https://pay.rozo.ai/old',
    source: {
      chainId: '8453',
      tokenSymbol: 'USDC',
      amount: '10.5',
      txHash: null,
      amountReceived: null,
      senderAddress: null,
      confirmedAt: null,
    },
    destination: { txHash: null, confirmedAt: null },
    ...overrides,
  }
  orders.set(orderId, row)
  return row
}

async function create(env: Env = makeEnv(), body: Record<string, unknown> = {}) {
  const res = await handleCreateInvoice(
    new Request('https://mpp.test/create-invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payment_id: LINK, source: { chainId: '8453', tokenSymbol: 'USDC' }, ...body }),
    }),
    env,
  )
  return { status: res.status, json: (await res.json()) as any }
}

beforeEach(() => installFetchMock())
afterEach(() => vi.restoreAllMocks())

describe('re-order slots', () => {
  it('every retry slot normalizes back to the link id', () => {
    for (const id of retryOrderIds(LINK)) expect(baseLinkIdOf(id)).toBe(LINK)
    expect(retryOrderIds('pl_x')).toEqual([
      'pl_x__retry2', 'pl_x__retry3', 'pl_x__retry4', 'pl_x__retry5', 'pl_x__retry6',
    ])
    expect(baseLinkIdOf('pl_x__retry7')).toBe('pl_x__retry7')
    expect(baseLinkIdOf('pl_x__retry2_more')).toBe('pl_x__retry2_more')
  })
})

describe('Coinbase link whose earlier order expired', () => {
  it('expired + provably unfunded -> a fresh order under __retry2', async () => {
    seedOrder(LINK)
    const { status, json } = await create()
    expect(status).toBe(200)
    expect(json.ok).toBe(true)
    expect(json.reused).toBe(false)
    expect(createCalls).toEqual([`${LINK}__retry2`])
    expect(json.replacesExpiredPaymentIds).toEqual([orders.get(LINK).id])
    // The guard scanned the old order on chain, by its Rozo id.
    expect(scanCalls).toEqual([orders.get(LINK).id])
    // The new order still names the real Coinbase link for settlement.
    expect(orders.get(`${LINK}__retry2`).metadata.coinbasePaymentLinkId).toBe(LINK)
  })

  it('the next create reuses the live re-order instead of minting another', async () => {
    seedOrder(LINK)
    const env = makeEnv()
    const first = await create(env)
    expect(first.status).toBe(200)
    const second = await create(env)
    expect(second.status).toBe(200)
    expect(second.json.reused).toBe(true)
    expect(second.json.rozoPaymentId).toBe(first.json.rozoPaymentId)
    expect(createCalls).toEqual([`${LINK}__retry2`])
  })

  it('base and __retry2 both expired unfunded -> __retry3, both guarded', async () => {
    const a = seedOrder(LINK)
    const b = seedOrder(`${LINK}__retry2`)
    const { status } = await create()
    expect(status).toBe(200)
    expect(createCalls).toEqual([`${LINK}__retry3`])
    expect(scanCalls.sort()).toEqual([a.id, b.id].sort())
  })

  it.each([
    ['source.txHash', { source: { chainId: '8453', tokenSymbol: 'USDC', amount: '10.5', txHash: '0xabc' } }],
    ['source.amountReceived', { source: { chainId: '8453', tokenSymbol: 'USDC', amount: '10.5', amountReceived: '3' } }],
    ['source.senderAddress', { source: { chainId: '900', tokenSymbol: 'USDC', amount: '10.5', senderAddress: 'Sender111' } }],
    ['refundStatus', { refundStatus: 'pending' }],
    ['bounceCode', { bounceCode: 'underpaid' }],
    ['merchantDeliveredAt', { merchantDeliveredAt: PAST }],
  ])('expired but the row records funds (%s) -> 409 ORDER_ALREADY_ACTIVE, no order', async (_k, o) => {
    seedOrder(LINK, o)
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.error.code).toBe('ORDER_ALREADY_ACTIVE')
    expect(json.reason).toBe('previous_order_funded')
    expect(json.rozoPaymentId).toBe(orders.get(LINK).id)
    expect(createCalls).toEqual([])
    expect(scanCalls).toEqual([])
  })

  it.each(['funds_on_other_chain', 'funds_on_expected_chain', 'swept_unattributed', 'funds_in_other_token', 'funds_in_substitute_token'])(
    'expired, row clean, but the on-chain scan (rotated legs) finds %s -> 409 ORDER_ALREADY_ACTIVE',
    async (verdict) => {
      seedOrder(LINK)
      scanAnswer = (id) => scanBody(id, verdict)
      const { status, json } = await create()
      expect(status).toBe(409)
      expect(json.error.code).toBe('ORDER_ALREADY_ACTIVE')
      expect(json.reason).toBe('previous_order_funds_found')
      expect(createCalls).toEqual([])
    },
  )

  it('one of two expired orders is funded -> blocked, even if the other is clean', async () => {
    seedOrder(LINK)
    const funded = seedOrder(`${LINK}__retry2`)
    scanAnswer = (id) => scanBody(id, id === funded.id ? 'funds_on_other_chain' : 'nothing_found')
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.error.code).toBe('ORDER_ALREADY_ACTIVE')
    expect(json.rozoPaymentId).toBe(funded.id)
    expect(createCalls).toEqual([])
  })

  it.each([
    ['rate limited', () => new Response(JSON.stringify({ error: 'RATE_LIMITED' }), { status: 429 })],
    ['scan outage', () => new Response('boom', { status: 500 })],
    ['network error', () => { throw new Error('down') }],
    ['no order in the answer', () => Response.json({ orders: [] })],
    ['answer for another order', () => scanBody('someone-else', 'nothing_found')],
  ])('scan unverifiable (%s) -> 409 PAYMENT_EXPIRED unconfirmed, no order', async (_k, answer) => {
    seedOrder(LINK)
    scanAnswer = answer as any
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.code).toBe('PAYMENT_EXPIRED')
    expect(json.error.code).toBe('PAYMENT_EXPIRED')
    expect(json.confirmed).toBe(false)
    expect(json.reason).toBe('previous_order_unverifiable')
    expect(json.message).toMatch(/do not pay again/)
    expect(createCalls).toEqual([])
  })

  it('scan sees a status change (late payment) -> blocked', async () => {
    seedOrder(LINK)
    scanAnswer = (id) => scanBody(id, 'already_paid', 'payment_payin_completed')
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(createCalls).toEqual([])
    expect(json.confirmed).toBe(false)
  })

  it('past expiresAt, not closed yet, on a network no scan can prove (Stellar) -> PAYMENT_EXPIRED unconfirmed, no scan, no order', async () => {
    seedOrder(LINK, { status: 'payment_unpaid', source: { chainId: '1500', tokenSymbol: 'USDC', amount: '10.5' } })
    const { status, json } = await create(makeEnv(), { source: { chainId: '1500', tokenSymbol: 'USDC' } })
    expect(status).toBe(409)
    expect(json.code).toBe('PAYMENT_EXPIRED')
    expect(json.confirmed).toBe(false)
    expect(json.reason).toBe('previous_order_not_closed')
    expect(scanCalls).toEqual([])
    expect(createCalls).toEqual([])
    expect(checkoutCalls).toEqual([])
  })

  it('stale stablecoin order whose scan is unverifiable -> the old PAYMENT_EXPIRED answer, never /checkout', async () => {
    seedOrder(LINK, { status: 'payment_unpaid' })
    scanAnswer = () => new Response('boom', { status: 500 })
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.code).toBe('PAYMENT_EXPIRED')
    expect(json.confirmed).toBe(false)
    expect(json.reason).toBe('previous_order_not_closed')
    expect(json.continuation).toEqual({ state: 'checking_previous_payment', retryAfterSeconds: 30, sourcePaymentId: orders.get(LINK).id, source: { chainId: '8453', tokenSymbol: 'USDC' } })
    expect(json.message).not.toMatch(/few minutes|link has expired/)
    expect(scanCalls).toEqual([orders.get(LINK).id])
    expect(createCalls).toEqual([])
    expect(checkoutCalls).toEqual([])
  })

  it('continuation source identifies the latest preference separately from the blocking older order', async () => {
    // Stellar: no scan can prove it unfunded, so it is not re-quoted and keeps blocking.
    const first = seedOrder(LINK, { status: 'payment_unpaid', source: { chainId: '1500', tokenSymbol: 'USDC', amount: '10.5' } })
    const latest = seedOrder(`${LINK}__retry2`, { source: { chainId: '56', tokenSymbol: 'USDT' } })
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.rozoPaymentId).toBe(first.id)
    expect(json.continuation.sourcePaymentId).toBe(latest.id)
    expect(json.continuation.source).toEqual({ chainId: '56', tokenSymbol: 'USDT' })
    expect(createCalls).toEqual([])
  })

  it('late funds on an unclosed expired order block continuation, not just ask to retry', async () => {
    const old = seedOrder(LINK, { status: 'payment_unpaid' })
    old.source.amountReceived = '1'
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.code).toBe('ORDER_ALREADY_ACTIVE')
    expect(json.reason).toBe('previous_order_funded')
    expect(json.continuation).toBeUndefined()
    expect(createCalls).toEqual([])
  })

  it.each(['payment_payin_completed', 'payment_payout_completed', 'payment_refunded', 'payment_bounced'])(
    'an earlier order at %s (any slot) -> ORDER_ALREADY_ACTIVE, no order',
    async (st) => {
      seedOrder(LINK)
      seedOrder(`${LINK}__retry2`, { status: st, id: 'paid-r2' })
      const { status, json } = await create()
      expect(status).toBe(409)
      expect(json.error.code).toBe('ORDER_ALREADY_ACTIVE')
      expect(json.rozoPaymentId).toBe('paid-r2')
      expect(createCalls).toEqual([])
    },
  )

  it('a live base order is reused (unchanged) and no retry slot is read', async () => {
    seedOrder(LINK, { status: 'payment_unpaid', expiresAt: FUTURE, id: 'live-base' })
    const lookups: string[] = []
    const inner = (globalThis.fetch as any).getMockImplementation()
    ;(globalThis.fetch as any).mockImplementation(async (input: any, init?: any) => {
      const u = typeof input === 'string' ? input : input.url
      if (u.includes('/payments/order/')) lookups.push(decodeURIComponent(u.split('/').pop()))
      return inner(input, init)
    })
    const { status, json } = await create()
    expect(status).toBe(200)
    expect(json.reused).toBe(true)
    expect(json.rozoPaymentId).toBe('live-base')
    expect(createCalls).toEqual([])
    expect(lookups.some((id) => id.includes('__retry'))).toBe(false)
  })

  it('a live re-order (__retry3) is reused over the expired ones', async () => {
    seedOrder(LINK)
    seedOrder(`${LINK}__retry2`)
    seedOrder(`${LINK}__retry3`, { status: 'payment_unpaid', expiresAt: FUTURE, id: 'live-r3' })
    const { status, json } = await create()
    expect(status).toBe(200)
    expect(json.reused).toBe(true)
    expect(json.rozoPaymentId).toBe('live-r3')
    expect(createCalls).toEqual([])
    expect(scanCalls).toEqual([])
  })

  it('a live contract-mode sibling blocks a second order for a no-intent caller (reused instead)', async () => {
    seedOrder(LINK)
    seedOrder(`${LINK}__contract`, {
      status: 'payment_unpaid',
      expiresAt: FUTURE,
      id: 'live-contract',
      source: { chainId: '1500', tokenSymbol: 'USDC', amount: '10.5', receiverAddressContract: 'CCONTRACT' },
    })
    const { status, json } = await create(makeEnv(), { source: { chainId: '1500', tokenSymbol: 'USDC' } })
    expect(status).toBe(200)
    expect(json.reused).toBe(true)
    expect(json.rozoPaymentId).toBe('live-contract')
    expect(json.intentMismatch).toBe(true)
    expect(createCalls).toEqual([])
  })

  it('upstream link already paid -> PAYMENT_ALREADY_PAID, no scan, no order', async () => {
    seedOrder(LINK)
    quoteAnswer = () =>
      new Response(
        JSON.stringify({ code: 'LINK_USED_OR_EXPIRED', detail: 'payment session is not payable: PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED' }),
        { status: 409 },
      )
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.code).toBe('PAYMENT_ALREADY_PAID')
    expect(createCalls).toEqual([])
    expect(scanCalls).toEqual([])
  })

  it('upstream link expired -> LINK_USED_OR_EXPIRED, no order', async () => {
    seedOrder(LINK)
    quoteAnswer = () => new Response(JSON.stringify({ error: 'expired' }), { status: 410 })
    const { status, json } = await create()
    expect(status).toBe(410)
    expect(json.code).toBe('LINK_USED_OR_EXPIRED')
    expect(createCalls).toEqual([])
  })

  it('every re-order slot used -> PAYMENT_EXPIRED confirmed (new merchant link needed)', async () => {
    seedOrder(LINK)
    for (const id of retryOrderIds(LINK)) seedOrder(id)
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.code).toBe('PAYMENT_EXPIRED')
    expect(json.confirmed).toBe(true)
    expect(createCalls).toEqual([])
  })

  it('late payment revives the old order between guard and create -> new order withheld', async () => {
    const old = seedOrder(LINK)
    statusOverride.set(old.id, 'payment_payin_completed')
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.error.code).toBe('ORDER_ALREADY_ACTIVE')
    expect(json.rozoPaymentId).toBe(old.id)
    expect(json.paymentLink).toBeUndefined()
    // The abandoned order exists upstream but was never handed out.
    expect(createCalls).toEqual([`${LINK}__retry2`])
  })

  it('post-create re-check unreadable -> fail closed (502), new order not handed out', async () => {
    const old = seedOrder(LINK)
    statusOverride.set(old.id, 'UNREADABLE')
    const inner = (globalThis.fetch as any).getMockImplementation()
    ;(globalThis.fetch as any).mockImplementation(async (input: any, init?: any) => {
      const u = typeof input === 'string' ? input : input.url
      if (/\/payments\/old-/.test(u)) return new Response('boom', { status: 503 })
      return inner(input, init)
    })
    const { status, json } = await create()
    expect(status).toBe(502)
    expect(json.code).toBe('INTENTS_API_FAILED')
    expect(json.paymentLink).toBeUndefined()
  })

  it('slot race loser re-checks the replaced orders before reusing the winner', async () => {
    const old = seedOrder(LINK)
    // A concurrent caller already created __retry2 after our scan; meanwhile a
    // late payment revived the old order.
    const inner = (globalThis.fetch as any).getMockImplementation()
    let scannedOnce = false
    ;(globalThis.fetch as any).mockImplementation(async (input: any, init?: any) => {
      const u = typeof input === 'string' ? input : input.url
      if (u.includes('/tx-match') && !scannedOnce) {
        scannedOnce = true
        orders.set(`${LINK}__retry2`, {
          id: 'winner', orderId: `${LINK}__retry2`, status: 'payment_unpaid', expiresAt: FUTURE,
          paymentLink: 'https://pay.rozo.ai/w', source: { chainId: '8453', tokenSymbol: 'USDC', amount: '10.5' },
        })
        statusOverride.set(old.id, 'payment_payin_completed')
      }
      return inner(input, init)
    })
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.error.code).toBe('ORDER_ALREADY_ACTIVE')
    expect(json.rozoPaymentId).toBe(old.id)
  })

  it('two creates at once -> exactly one order, both callers get it', async () => {
    seedOrder(LINK)
    createDelay = 5
    const env = makeEnv()
    const [a, b] = await Promise.all([create(env), create(env)])
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    expect(a.json.rozoPaymentId).toBe(b.json.rozoPaymentId)
    const made = [...orders.keys()].filter((k) => k !== LINK)
    expect(made).toEqual([`${LINK}__retry2`])
    expect([a.json.reused, b.json.reused].sort()).toEqual([false, true])
    expect(a.json.replacesExpiredPaymentIds).toEqual([orders.get(LINK).id])
    expect(b.json.replacesExpiredPaymentIds).toEqual([orders.get(LINK).id])
  })

  it('a contract-intent and a classic create at once -> still one fresh order', async () => {
    seedOrder(LINK)
    createDelay = 5
    const env = makeEnv()
    const stellar = { source: { chainId: '1500', tokenSymbol: 'USDC' } }
    const [a, b] = await Promise.all([
      create(env, { ...stellar, intent: 'stellar_payin_contracts' }),
      create(env, stellar),
    ])
    const made = [...orders.keys()].filter((k) => k !== LINK)
    expect(made).toHaveLength(1)
    expect(made[0]).toBe(`${LINK}__retry2`)
    // Whoever lost either reuses the winner or is told to retry; never a 2nd order.
    for (const r of [a, b]) expect([200, 409]).toContain(r.status)
  })

  it('two first-ever creates at once -> one order under the base id, both callers get it', async () => {
    createDelay = 5
    const env = makeEnv()
    const [a, b] = await Promise.all([create(env), create(env)])
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    expect(a.json.rozoPaymentId).toBe(b.json.rozoPaymentId)
    expect([...orders.keys()]).toEqual([LINK])
  })

  it('two first-ever creates with different sources and keepExistingSource: the loser gets the winner, nothing rotates', async () => {
    createDelay = 5
    const env = makeEnv()
    const [a, b] = await Promise.all([
      create(env, { source: { chainId: '8453', tokenSymbol: 'USDC' }, keepExistingSource: true }),
      create(env, { source: { chainId: '42161', tokenSymbol: 'USDC' }, keepExistingSource: true }),
    ])
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    expect(a.json.rozoPaymentId).toBe(b.json.rozoPaymentId)
    expect([...orders.keys()]).toEqual([LINK])
    const winnerSource = { chainId: orders.get(LINK).source.chainId, tokenSymbol: orders.get(LINK).source.tokenSymbol }
    expect(a.json.source).toMatchObject(winnerSource)
    expect(b.json.source).toMatchObject(winnerSource)
    expect(a.json.sourceRotated).toBeUndefined()
    expect(b.json.sourceRotated).toBeUndefined()
    const fetchMock = globalThis.fetch as unknown as { mock: { calls: any[][] } }
    const checkoutCalls = fetchMock.mock.calls.filter(([input]) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      return u.includes('/checkout')
    })
    expect(checkoutCalls).toHaveLength(0)
  })

  it('first-ever create is unchanged: base orderId, no scan', async () => {
    const { status, json } = await create()
    expect(status).toBe(200)
    expect(createCalls).toEqual([LINK])
    expect(scanCalls).toEqual([])
    expect(json.replacesExpiredPaymentIds).toBeUndefined()
  })
})

/** An expired Solana order on its own pool deposit address (cd59bbf7 shape). */
function seedSolanaOrder(orderId: string, source: Record<string, unknown> = {}) {
  return seedOrder(orderId, {
    source: {
      chainId: '900',
      tokenSymbol: 'USDC',
      amount: '10.61',
      receiverAddress: OWNER,
      receiverMemo: null,
      txHash: null,
      amountReceived: null,
      senderAddress: null,
      confirmedAt: null,
      ...source,
    },
  })
}

describe('earlier order whose pay-in leg tx-match cannot read', () => {
  it('Solana order, scan unsupported_chain, address untouched -> a fresh order on any chain', async () => {
    const old = seedSolanaOrder(LINK)
    scanAnswer = (id) => scanBody(id, 'unsupported_chain')
    const { status, json } = await create()
    expect(status).toBe(200)
    expect(createCalls).toEqual([`${LINK}__retry2`])
    expect(json.replacesExpiredPaymentIds).toEqual([old.id])
    expect(solanaCalls).toContain('getTransaction')
  })

  it('Solana order, scan nothing_found (only rotated-away EVM legs read) -> the Solana leg is checked too', async () => {
    seedSolanaOrder(LINK)
    const ok = await create()
    expect(ok.status).toBe(200)
    expect(solanaCalls.length).toBeGreaterThan(0)
  })

  it.each([
    ['a USDC credit into its ATA (swept since)', (s: ChainState) => {
      s.sigs[USDC_ATA] = ['pay', ...s.sigs[USDC_ATA]]
      s.txs.pay = usdcTransferTx('10610000')
    }],
    ['native SOL sent to it', (s: ChainState) => {
      s.sigs[OWNER] = ['sol', ...s.sigs[OWNER]]
      s.txs.sol = solTransferTx(1_000_000)
    }],
    ['a non-zero token balance', (s: ChainState) => { s.tokenAccounts[0].amount = '1' }],
  ])('Solana order, %s -> 409 ORDER_ALREADY_ACTIVE funds_found', async (_k, mutate) => {
    for (const verdict of ['unsupported_chain', 'nothing_found']) {
      installFetchMock()
      seedSolanaOrder(LINK)
      mutate(solana)
      scanAnswer = (id) => scanBody(id, verdict)
      const { status, json } = await create()
      expect(status).toBe(409)
      expect(json.code).toBe('ORDER_ALREADY_ACTIVE')
      expect(json.reason).toBe('previous_order_funds_found')
      expect(json.rozoPaymentId).toBe(orders.get(LINK).id)
      expect(createCalls).toEqual([])
    }
  })

  it.each([
    ['RPC rate limit', () => new Response('Too many requests', { status: 429 })],
    ['RPC network error', () => 'throw' as const],
    ['RPC bad shape', () => Response.json({ jsonrpc: '2.0', id: 1, result: { nope: true } })],
  ])('Solana order, %s -> 409 PAYMENT_EXPIRED unverifiable, never funds_found', async (_k, answer) => {
    const old = seedSolanaOrder(LINK)
    scanAnswer = (id) => scanBody(id, 'unsupported_chain')
    solana.fail = () => answer()
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.code).toBe('PAYMENT_EXPIRED')
    expect(json.confirmed).toBe(false)
    expect(json.reason).toBe('previous_order_unverifiable')
    expect(json.rozoPaymentId).toBe(old.id)
    expect(json.status).toBe('payment_expired')
    expect(json.expiresAt).toBe(PAST)
    expect(createCalls).toEqual([])
  })

  it('Solana order, owner lamports with no crediting tx read -> unverifiable, not "received a payment"', async () => {
    seedSolanaOrder(LINK)
    solana.lamports = 5000
    scanAnswer = (id) => scanBody(id, 'unsupported_chain')
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.code).toBe('PAYMENT_EXPIRED')
    expect(json.reason).toBe('previous_order_unverifiable')
    expect(createCalls).toEqual([])
  })

  it('Solana hub + memo order (shared address) -> unverifiable, no Solana read', async () => {
    seedSolanaOrder(LINK, { receiverMemo: '8812345' })
    scanAnswer = (id) => scanBody(id, 'unsupported_chain')
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.reason).toBe('previous_order_unverifiable')
    expect(solanaCalls).toEqual([])
    expect(createCalls).toEqual([])
  })

  it('Solana order without a readable address -> unverifiable', async () => {
    seedSolanaOrder(LINK, { receiverAddress: '' })
    scanAnswer = (id) => scanBody(id, 'unsupported_chain')
    const { json } = await create()
    expect(json.reason).toBe('previous_order_unverifiable')
    expect(solanaCalls).toEqual([])
  })

  it.each([
    ['Stellar', { chainId: '1500', tokenSymbol: 'USDC', receiverAddress: 'GB4CLV', receiverMemo: '123' }],
    ['EVM shared-hub stub', { chainId: '8453', tokenSymbol: 'USDC' }],
    ['Lightning', { chainId: 'lightning', tokenSymbol: 'BTC' }],
  ])('%s order, scan unsupported_chain -> unverifiable (not funds_found)', async (_k, source) => {
    seedOrder(LINK, { source })
    scanAnswer = (id) => scanBody(id, 'unsupported_chain')
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.code).toBe('PAYMENT_EXPIRED')
    expect(json.reason).toBe('previous_order_unverifiable')
    expect(json.message).not.toMatch(/received a payment/)
    expect(solanaCalls).toEqual([])
    expect(createCalls).toEqual([])
  })

  it.each(['lookup_failed', 'some_future_verdict', ''])('scan verdict %j -> unverifiable (not funds_found)', async (verdict) => {
    seedOrder(LINK)
    scanAnswer = (id) => scanBody(id, verdict)
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.code).toBe('PAYMENT_EXPIRED')
    expect(json.reason).toBe('previous_order_unverifiable')
    expect(createCalls).toEqual([])
  })

  it('previous_order_unverifiable response contract (additive fields for the checkout)', async () => {
    const old = seedOrder(LINK, { source: { chainId: '1500', tokenSymbol: 'USDC' } })
    scanAnswer = (id) => scanBody(id, 'unsupported_chain')
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json).toEqual({
      ok: false,
      code: 'PAYMENT_EXPIRED',
      message: expect.stringMatching(/checking the previous payment/),
      error: { code: 'PAYMENT_EXPIRED', message: json.message },
      confirmed: false,
      reason: 'previous_order_unverifiable',
      retryable: true,
      continuation: {
        state: 'checking_previous_payment',
        retryAfterSeconds: 30,
        sourcePaymentId: old.id,
        source: { chainId: '1500', tokenSymbol: 'USDC' },
      },
      linkId: LINK,
      rozoPaymentId: old.id,
      status: 'payment_expired',
      expiresAt: PAST,
    })
  })
})

describe('rowFundingEvidence', () => {
  it('a clean expired row has none', () => {
    expect(rowFundingEvidence({ status: 'payment_expired', refundStatus: 'none', source: { amountReceived: '0' }, destination: {} })).toBeNull()
  })
  it('flags snake_case raw fields too', () => {
    expect(rowFundingEvidence({ source_tx_hash: '0x1' })).toBe('source.txHash')
  })
})

describe('stablecoin order past its deadline that upstream has not closed yet (re-quote in place)', () => {
  // Founder 2026-12-11 「ok. agree」: proven unfunded -> a fresh quote at once,
  // on the SAME order (no second order), instead of waiting up to ~65 minutes
  // for expire_stale_unpaid_orders_v3.
  // tx-match reports the order's live status: still payment_unpaid here.
  beforeEach(() => { scanAnswer = (id) => scanBody(id, 'nothing_found', 'payment_unpaid') })

  it('same coin, proven unfunded -> /checkout on the same order, quoteRefreshed, no new order', async () => {
    const old = seedOrder(LINK, { status: 'payment_unpaid' })
    const { status, json } = await create(makeEnv(), { keepExistingSource: true })
    expect(status).toBe(200)
    expect(json.ok).toBe(true)
    expect(json.rozoPaymentId).toBe(old.id)
    expect(json.quoteRefreshed).toBe(true)
    expect(json.expiresAt).toBe(FUTURE)
    expect(scanCalls).toEqual([old.id])
    expect(checkoutCalls).toEqual([old.id])
    expect(createCalls).toEqual([])
    expect(json.warnings.join(' ')).toMatch(/passed its payment deadline/)
  })

  it('another stablecoin, proven unfunded -> the same order is rotated to it', async () => {
    const old = seedOrder(LINK, { status: 'payment_unpaid' })
    const { status, json } = await create(makeEnv(), { source: { chainId: '42161', tokenSymbol: 'USDT' }, keepExistingSource: true })
    expect(status).toBe(200)
    expect(json.rozoPaymentId).toBe(old.id)
    expect(json.sourceRotated).toBe(true)
    expect(checkoutCalls).toEqual([old.id])
    expect(createCalls).toEqual([])
  })

  it('the scan must still read payment_unpaid; a status change -> no /checkout', async () => {
    seedOrder(LINK, { status: 'payment_unpaid' })
    scanAnswer = (id) => scanBody(id, 'already_paid', 'payment_payin_completed')
    const { status } = await create()
    expect(status).toBe(409)
    expect(checkoutCalls).toEqual([])
    expect(createCalls).toEqual([])
  })

  it.each(['funds_on_expected_chain', 'funds_on_other_chain', 'swept_unattributed', 'funds_in_other_token', 'funds_in_substitute_token'])(
    'scan finds %s on the stale order -> no /checkout, no order',
    async (verdict) => {
      seedOrder(LINK, { status: 'payment_unpaid' })
      scanAnswer = (id) => scanBody(id, verdict, 'payment_unpaid')
      const { status, json } = await create()
      expect(status).toBe(409)
      expect(json.code).toBe('PAYMENT_EXPIRED')
      expect(checkoutCalls).toEqual([])
      expect(createCalls).toEqual([])
    },
  )

  it('row funding evidence -> ORDER_ALREADY_ACTIVE, no scan, no /checkout', async () => {
    seedOrder(LINK, { status: 'payment_unpaid', source: { chainId: '8453', tokenSymbol: 'USDC', amount: '10.5', txHash: '0xabc' } })
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.reason).toBe('previous_order_funded')
    expect(scanCalls).toEqual([])
    expect(checkoutCalls).toEqual([])
  })

  it('an earlier expired sibling that the scan finds funded blocks the re-quote', async () => {
    const funded = seedOrder(LINK, { id: 'old-base' })
    seedOrder(`${LINK}__retry2`, { status: 'payment_unpaid', id: 'stale-r2' })
    scanAnswer = (id) => scanBody(id, id === funded.id ? 'funds_on_other_chain' : 'nothing_found', id === funded.id ? 'payment_expired' : 'payment_unpaid')
    const { status } = await create()
    expect(status).toBe(409)
    expect(checkoutCalls).toEqual([])
    expect(createCalls).toEqual([])
  })

  it('an earlier expired sibling revived by a late payment during the re-quote -> ORDER_ALREADY_ACTIVE, no instructions', async () => {
    const sibling = seedOrder(LINK, { id: 'old-base' })
    seedOrder(`${LINK}__retry2`, { status: 'payment_unpaid', id: 'stale-r2' })
    scanAnswer = (id) => scanBody(id, 'nothing_found', id === sibling.id ? 'payment_expired' : 'payment_unpaid')
    const base = checkoutAnswer
    checkoutAnswer = (id, body) => {
      statusOverride.set(sibling.id, 'payment_payin_completed')
      return base(id, body)
    }
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.error.code).toBe('ORDER_ALREADY_ACTIVE')
    expect(json.paymentLink).toBeUndefined()
  })

  it('an earlier expired sibling still expired at the re-read -> the re-quote is handed out', async () => {
    const sibling = seedOrder(LINK, { id: 'old-base' })
    const stale = seedOrder(`${LINK}__retry2`, { status: 'payment_unpaid', id: 'stale-r2' })
    scanAnswer = (id) => scanBody(id, 'nothing_found', id === sibling.id ? 'payment_expired' : 'payment_unpaid')
    const { status, json } = await create()
    expect(status).toBe(200)
    expect(json.rozoPaymentId).toBe(stale.id)
    expect(json.quoteRefreshed).toBe(true)
    expect(createCalls).toEqual([])
  })

  it.each([
    ['refused (statusChanged), re-read still expired', () => new Response('{"error":{"code":"statusChanged","message":"x"}}', { status: 409 })],
    ['5xx, nothing written', () => new Response('boom', { status: 502 })],
    ['network error', () => { throw new Error('down') }],
  ])('/checkout %s -> the old PAYMENT_EXPIRED answer, never the stale order as payable', async (_k, answer) => {
    const old = seedOrder(LINK, { status: 'payment_unpaid' })
    checkoutAnswer = answer as any
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.code).toBe('PAYMENT_EXPIRED')
    expect(json.confirmed).toBe(false)
    expect(json.rozoPaymentId).toBe(old.id)
    expect(json.paymentLink).toBeUndefined()
    expect(createCalls).toEqual([])
  })

  it('lost /checkout response but the re-read shows a live deadline -> counted as re-quoted', async () => {
    const old = seedOrder(LINK, { status: 'payment_unpaid' })
    checkoutAnswer = (id) => {
      const row = [...orders.values()].find((r) => r.id === id)
      row.expiresAt = FUTURE
      return new Response('upstream timeout', { status: 504 })
    }
    const { status, json } = await create()
    expect(status).toBe(200)
    expect(json.rozoPaymentId).toBe(old.id)
    expect(json.quoteRefreshed).toBe(true)
  })

  it('/checkout lands but a payin appeared meanwhile -> PAYMENT_DETECTED, no instructions', async () => {
    seedOrder(LINK, { status: 'payment_unpaid' })
    checkoutAnswer = (id) => {
      const row = [...orders.values()].find((r) => r.id === id)
      row.expiresAt = FUTURE
      row.source = { ...row.source, txHash: '0xlate' }
      return Response.json(row)
    }
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(JSON.stringify(json)).toMatch(/PAYMENT_DETECTED|paymentDetected/i)
  })

  it('/checkout answers paid status -> ORDER_ALREADY_ACTIVE', async () => {
    seedOrder(LINK, { status: 'payment_unpaid' })
    checkoutAnswer = (id) => {
      const row = [...orders.values()].find((r) => r.id === id)
      return Response.json({ ...row, expiresAt: FUTURE, status: 'payment_payin_completed' })
    }
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.error.code).toBe('ORDER_ALREADY_ACTIVE')
  })

  it('Solana stablecoin order, address untouched -> re-quoted in place', async () => {
    const old = seedSolanaOrder(LINK, { amount: '10.5' })
    old.status = 'payment_unpaid'
    scanAnswer = (id) => scanBody(id, 'unsupported_chain', 'payment_unpaid')
    const { status, json } = await create(makeEnv(), { source: { chainId: '900', tokenSymbol: 'USDC' } })
    expect(status).toBe(200)
    expect(json.quoteRefreshed).toBe(true)
    expect(checkoutCalls).toEqual([old.id])
  })

  it('stale order under different pricing -> the old PAYMENT_EXPIRED answer, never /checkout', async () => {
    seedOrder(LINK, { status: 'payment_unpaid', source: { chainId: '8453', tokenSymbol: 'USDC', amount: '10.61' } })
    const { status, json } = await create()
    expect(status).toBe(409)
    expect(json.code).toBe('PAYMENT_EXPIRED')
    expect(json.confirmed).toBe(false)
    expect(checkoutCalls).toEqual([])
    expect(createCalls).toEqual([])
  })

  it('Solana stablecoin order with a credit on its address -> no /checkout', async () => {
    const old = seedSolanaOrder(LINK)
    old.status = 'payment_unpaid'
    solana.tokenAccounts[0].amount = '1'
    scanAnswer = (id) => scanBody(id, 'unsupported_chain', 'payment_unpaid')
    const { status } = await create(makeEnv(), { source: { chainId: '900', tokenSymbol: 'USDC' } })
    expect(status).toBe(409)
    expect(checkoutCalls).toEqual([])
  })

  it('a native order is not taken by this path', async () => {
    seedOrder(LINK, { status: 'payment_unpaid', source: { chainId: '8453', tokenSymbol: 'ETH', amount: '0.003' } })
    await create()
    expect(checkoutCalls).toEqual([])
  })
})
