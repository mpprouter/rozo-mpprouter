/**
 * XMR Beta routes (src/routes/xmr-beta.ts) end to end against an in-memory
 * world: OpenRouter link quote, Coinbase link expiry, Kraken, both swap
 * providers (MOCKS: no real provider order is ever created), Rozo intents
 * (create-invoice runs for real against the fake) and the per-link Durable
 * Object.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import { boundCoinbaseLink } from './helpers/coinbase-binding'
import { makeMoneroAddress } from './helpers/monero'
import {
  handleXmrBetaOrder,
  handleXmrBetaQuote,
  handleXmrBetaStatus,
  resetXmrStatusCache,
  resetXmrCorruptAlertThrottle,
  xmrMerchantOf,
} from '../src/routes/xmr-beta'
import { isOpenRouterQuote } from '../src/routes/openclaw-attribution'
import { createSwap, resetXmrProviderCaches } from '../src/routes/xmr-beta-providers'
import { handleCreateInvoice } from '../src/routes/create-invoice'
import { handleTronTonAlphaOption } from '../src/routes/tron-ton-alpha'
import {
  acquireCheckoutLease,
  fenceBeforeWrite,
  readLinkRecord,
  releaseCheckoutLease,
  takeBudgets,
  parseBudgetState,
  BudgetStateCorruptError,
  updateLinkRecord,
  xmrOriginOf,
} from '../src/routes/xmr-beta-store'
import { handleRozoWebhook, xmrReceiptGuard } from '../src/routes/webhook'
import { sweepXmrOpenOrders } from '../src/routes/xmr-beta-watch'
import { casRead, casUpdate } from '../src/routes/stripe-atomic'
import { createQuoteReceipt } from '../src/routes/quote-receipt'
import { formatUsdcAtomic, parseUsdcAtomic, resolveCheckoutPricing } from '../src/routes/checkout-web-pricing'

const PL = 'pl_xmrBetaTest01'
const LINK = `https://payments.coinbase.com/payment-links/${PL}`
const REFUND = '4AdUndXHHZ6cfufTMvppY6JwXNouMBzSkbLYfpAV5Usx3skxNgYeYTRj5UzqtReoS44qo9mtmXCqY45DJ852K5Jv2684Rge'
const DEPOSIT = makeMoneroAddress(42, 7)
const RECEIVE_BASE = '0x1111111111111111111111111111111111111111'
const RECEIVE_ARB = '0x2222222222222222222222222222222222222222'
const ATTACKER = '0x9999999999999999999999999999999999999999'

interface World {
  linkAmount: string
  price: string | null
  wagyuValuationPrice: number | null
  wagyuLossBps: Record<number, number>
  changenowLossBps: Record<number, number>
  wagyuDown: boolean
  changenowDown: boolean
  wagyuCreate: 'ok' | 'timeout' | 'http500' | 'http400' | 'wrong_dest' | 'wrong_amount'
  wagyuStatus: Record<string, unknown>
  wagyuCreates: any[]
  changenowCreates: any[]
  intentsCreates: any[]
  rows: Map<string, any>
  byOrderId: Map<string, any>
  linkLifeMs: number
  rotateOnCreate: boolean
  wagyuReadDown: boolean
  providerCalls: number
  holdLookup: Gate | null
  holdWagyuCreate: Gate | null
  createSignals: unknown[]
  rotations: any[]
  createThrows: boolean
  createBodyBreaks: boolean
  alphaAllocations: any[]
  alphaBodyBreaks: boolean
  forceLookupMiss: boolean
  linkLookups: number
  linkState: 'ok' | 'paid' | 'expired' | 'missing'
  /** Merchant name the link lookup (quote-invoice) returns. */
  merchant: string
}

interface Gate { p: Promise<void>; open: () => void; reached: Promise<void>; hit: () => void }
function makeGate(): Gate {
  let open!: () => void
  let hit!: () => void
  const p = new Promise<void>((r) => { open = r })
  const reached = new Promise<void>((r) => { hit = r })
  return { p, open, reached, hit }
}

let w: World
let now = Date.now()

function resetWorld(): void {
  w = {
    linkAmount: '50.00',
    price: '340.00',
    wagyuValuationPrice: null,
    wagyuLossBps: { 8453: 100, 42161: 120 },
    changenowLossBps: { 8453: 300, 42161: 300 },
    wagyuDown: false,
    changenowDown: false,
    wagyuCreate: 'ok',
    wagyuStatus: { status: 'awaiting_deposit', customerState: { kind: 'awaiting_deposit' }, depositObserved: false },
    wagyuCreates: [],
    changenowCreates: [],
    intentsCreates: [],
    rows: new Map(),
    byOrderId: new Map(),
    linkLifeMs: 24 * 3600_000,
    rotateOnCreate: false,
    wagyuReadDown: false,
    providerCalls: 0,
    holdLookup: null,
    holdWagyuCreate: null,
    createSignals: [],
    rotations: [],
    createThrows: false,
    createBodyBreaks: false,
    alphaAllocations: [],
    alphaBodyBreaks: false,
    forceLookupMiss: false,
    linkLookups: 0,
    linkState: 'ok',
    merchant: 'OpenRouter, Inc',
  }
  kvHold = null
}

function usdOf(xmrAtomic: bigint, price: number): number {
  return (Number(xmrAtomic) / 1e12) * price
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function installFetch(): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = String(init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const body = init?.body ? JSON.parse(String(init.body)) : null
    const price = w.price === null ? null : Number(w.price)

    w.providerCalls += /wagyu|changenow|kraken/.test(url) ? 1 : 0
    if (url.includes('agentapi.rozo.ai/quote-invoice')) {
      w.linkLookups += 1
      if (w.linkState === 'paid') return new Response('payment session is not payable: PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED', { status: 409 })
      if (w.linkState === 'expired') return new Response('payment link expired', { status: 410 })
      if (w.linkState === 'missing') return new Response('not found', { status: 404 })
      const id = /pl_[A-Za-z0-9]+|paymentSession_[0-9a-f-]{36}/.exec(String(body?.url ?? body?.payment_id ?? ''))?.[0] ?? PL
      return jsonRes({ invoice: { amount: w.linkAmount }, merchant: w.merchant, linkId: id })
    }
    if (url.includes('payments.coinbase.com/next-api/payment-sessions/')) {
      // v3 payment session (the shape Venice links have, read live 2026-12-10).
      const id = /paymentSession_[0-9a-f-]{36}/.exec(url)?.[0] ?? ''
      return jsonRes({
        paymentSessionId: id,
        status: 'PAYMENT_SESSION_STATUS_CREATED',
        amount: w.linkAmount,
        asset: 'usdc',
        createdAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + w.linkLifeMs).toISOString(),
        customerDisplay: { merchantName: w.merchant },
      })
    }
    if (url.includes('payments.coinbase.com/next-api/')) {
      const id = /pl_[A-Za-z0-9]+/.exec(url)?.[0] ?? PL
      return jsonRes(boundCoinbaseLink(id, w.linkAmount, {
        preApprovalExpiry: String(Math.floor((Date.now() + w.linkLifeMs) / 1000)),
      }))
    }
    if (url.includes('api.kraken.com')) {
      if (w.price === null) return new Response('down', { status: 502 })
      return jsonRes({ error: [], result: { XXMRZUSD: { b: [w.price, '1', '1.000'] } } })
    }
    if (url === 'https://api.wagyu.xyz/v2/swaps/quote') {
      if (w.wagyuDown || price === null) return new Response('{"code":"unavailable"}', { status: 503 })
      const xmr = BigInt(body.fromAmount)
      const usd = usdOf(xmr, price)
      const valuation = usdOf(xmr, w.wagyuValuationPrice ?? price)
      const out = Math.floor(usd * (1 - w.wagyuLossBps[body.toChainId] / 10_000) * 1e6)
      return jsonRes({
        toAmount: String(out), fromAmount: body.fromAmount, fromAmountUsd: valuation.toFixed(2), fromSymbol: 'XMR',
        toAmountUsd: (out / 1e6).toFixed(2), toSymbol: 'USDC', feeFraction: 0, integratorFee: null, minDepositUsd: 25,
        isXmrInput: true, isXmrOutput: false,
      })
    }
    if (url === 'https://api.wagyu.xyz/v2/swaps' && method === 'POST') {
      w.wagyuCreates.push(body)
      if (w.holdWagyuCreate) {
        w.holdWagyuCreate.hit()
        await w.holdWagyuCreate.p
      }
      if (w.rotateOnCreate) {
        // Another checkout tab rotated the order to ETH meanwhile.
        for (const row of w.rows.values()) row.source = { ...row.source, chainId: '1', tokenSymbol: 'ETH' }
      }
      if (w.wagyuCreate === 'timeout') throw new DOMException('The operation timed out.', 'TimeoutError')
      if (w.wagyuCreate === 'http500') return new Response('boom', { status: 500 })
      if (w.wagyuCreate === 'http400') return jsonRes({ code: 'invalid_request' }, 400)
      return jsonRes({
        orderId: `wg_${w.wagyuCreates.length}`,
        product: 'swap',
        sessionId: '0123456789abcdef0123',
        status: 'awaiting_deposit',
        customerState: { kind: 'awaiting_deposit' },
        depositAddress: DEPOSIT,
        depositChainId: 0,
        depositToken: 'XMR',
        depositTokenSymbol: 'XMR',
        depositTokenDecimals: 12,
        depositAmount: w.wagyuCreate === 'wrong_amount' ? String(BigInt(body.fromAmount) + 1n) : body.fromAmount,
        toChainId: body.toChainId,
        toToken: body.toToken,
        toTokenSymbol: 'USDC',
        toTokenDecimals: 6,
        toAddress: w.wagyuCreate === 'wrong_dest' ? ATTACKER : body.toAddress,
        expectedOutput: '51000000',
        amountUsd: 51.5,
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      })
    }
    if (url.startsWith('https://api.wagyu.xyz/v2/swaps/') && method === 'GET') {
      const headers = new Headers(init?.headers)
      if (headers.get('X-Session-ID') !== '0123456789abcdef0123') return new Response('{}', { status: 404 })
      if (w.wagyuReadDown) return new Response('down', { status: 503 })
      return jsonRes({ orderId: url.split('/').pop(), ...w.wagyuStatus })
    }
    if (url.startsWith('https://api.changenow.io/v2/exchange/estimated-amount')) {
      if (w.changenowDown || price === null) return new Response('{"error":"pair_is_inactive"}', { status: 400 })
      const u = new URL(url)
      const net = u.searchParams.get('toNetwork')!
      const chain = net === 'base' ? 8453 : 42161
      const xmr = Number(u.searchParams.get('fromAmount'))
      const usd = xmr * price
      return jsonRes({
        fromCurrency: 'xmr', fromNetwork: 'xmr', toCurrency: 'usdc', toNetwork: net, flow: 'standard', type: 'direct',
        rateId: null, validUntil: null, depositFee: 0.006, withdrawalFee: 0.1,
        fromAmount: xmr, toAmount: Math.floor(usd * (1 - w.changenowLossBps[chain] / 10_000) * 1e6) / 1e6,
      })
    }
    if (url.startsWith('https://api.changenow.io/v2/exchange/min-amount')) {
      return jsonRes({ minAmount: 0.0121691 })
    }
    if (url === 'https://api.changenow.io/v2/exchange' && method === 'POST') {
      w.changenowCreates.push(body)
      return jsonRes({
        id: `cn${w.changenowCreates.length}abcdef`, fromAmount: Number(body.fromAmount), toAmount: 51, flow: 'standard', type: 'direct',
        payinAddress: DEPOSIT, payoutAddress: body.address, fromCurrency: 'xmr', fromNetwork: 'xmr',
        toCurrency: 'usdc', toNetwork: body.toNetwork, refundAddress: body.refundAddress,
      })
    }
    // Rozo intents (payment-api)
    if (url.includes('intentapiv4.rozo.ai')) {
      if (url.includes('/functions/v1/tron-ton-alpha') && method === 'POST') {
        // TRON / TON alpha allocation (one TRON USDT option).
        w.alphaAllocations.push(body)
        if (w.alphaBodyBreaks) {
          return new Response(new ReadableStream({ start(c) { c.error(new Error('connection reset')) } }), { status: 200 })
        }
        return jsonRes({
          orderId: body.merchantOrderId, alpha: true, reused: false, orderState: 'open', expired: false,
          chainId: '728126428', network: 'tron', tokenSymbol: 'USDT', tokenIdentity: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
          receivingAddress: 'TQ6sZ1jJcjC4Axq3dQ2h6YxSW5Znh5QGuf', expectedAmount: '50.51', expectedAmountAtomic: '50510000',
          paymentReference: null, expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(), grossUsd: '50.51',
        })
      }
      if (url.includes('/payments/order/')) {
        if (w.holdLookup) {
          w.holdLookup.hit()
          await w.holdLookup.p
        }
        const orderId = decodeURIComponent(url.split('/').pop() ?? '')
        if (w.forceLookupMiss) return jsonRes({ error: { code: 'paymentNotFound' } }, 404)
        const row = w.byOrderId.get(orderId)
        return row ? jsonRes(row) : jsonRes({ error: { code: 'paymentNotFound' } }, 404)
      }
      if (method === 'POST' && /payment-api\/?$/.test(url)) {
        w.createSignals.push(init?.signal)
        if (w.createThrows) {
          w.createThrows = false
          throw new DOMException('The operation timed out.', 'TimeoutError')
        }
        if (w.createBodyBreaks) {
          w.createBodyBreaks = false
          w.intentsCreates.push(body)
          return new Response(new ReadableStream({ start(c) { c.error(new Error('connection reset')) } }), { status: 200 })
        }
        w.intentsCreates.push(body)
        const id = `rozo-${w.intentsCreates.length}`
        const row = {
          id,
          appId: body.appId,
          orderId: body.orderId,
          status: 'payment_unpaid',
          expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
          paymentLink: `https://pay.rozo.ai/${id}`,
          source: {
            chainId: body.source.chainId,
            tokenSymbol: body.source.tokenSymbol,
            amount: body.source.amount,
            receiverAddress: body.source.chainId === '8453' ? RECEIVE_BASE : RECEIVE_ARB,
          },
          destination: body.destination,
          metadata: body.metadata,
        }
        w.rows.set(id, row)
        w.byOrderId.set(body.orderId, row)
        return jsonRes(row)
      }
      const rot = /\/payments\/([^/?]+)\/checkout$/.exec(url)
      if (rot && method === 'POST') {
        // Upstream rotation of an unpaid order onto another source.
        w.rotations.push({ id: rot[1], source: body.source })
        const row = w.rows.get(decodeURIComponent(rot[1]))
        if (!row) return new Response('{}', { status: 404 })
        row.source = {
          ...row.source,
          chainId: body.source.chainId,
          tokenSymbol: body.source.tokenSymbol,
          receiverAddress: body.source.chainId === '8453' ? RECEIVE_BASE : RECEIVE_ARB,
        }
        return jsonRes(row)
      }
      const m = /\/payments\/([^/?]+)$/.exec(url)
      if (m && method === 'GET') {
        const row = w.rows.get(decodeURIComponent(m[1]))
        return row ? jsonRes(row) : new Response('{}', { status: 404 })
      }
    }
    return new Response('{}', { status: 404 })
  }) as typeof fetch)
}

/** KV reads for keys starting with this prefix stall on the gate (one-shot). */
let kvHold: { prefix: string; gate: Gate } | null = null

function kv() {
  const m = new Map<string, string>()
  return {
    map: m,
    get: async (k: string) => {
      if (kvHold && k.startsWith(kvHold.prefix)) {
        const h = kvHold
        kvHold = null
        h.gate.hit()
        await h.gate.p
      }
      return m.get(k) ?? null
    },
    put: async (k: string, v: string) => { m.set(k, v) },
    delete: async (k: string) => { m.delete(k) },
    list: async () => ({ keys: [], list_complete: true }),
  }
}

let env: Env
function makeEnv(extra: Record<string, unknown> = {}): Env {
  return {
    PAYINVOICE_ADMIN_SECRET: 'test-admin-secret',
    ROZO_INTENTS_API_KEY: 'test-intents-key',
    CHECKOUT_WEB_FEE_BPS: '100',
    CHANGENOWAPI_KEY: 'test-changenow-key',
    XMR_BETA_MODE: 'on',
    ATOMIC_STORE: makeAtomicStoreMock(),
    MPP_STORE: kv(),
    ...extra,
  } as unknown as Env
}

function post(path: string, body: unknown): Request {
  return new Request(`https://apiserver.mpprouter.dev${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '203.0.113.7' },
    body: JSON.stringify(body),
  })
}

async function quote(body: unknown, e: Env = env) {
  const r = await handleXmrBetaQuote(post('/v1/services/rozo-agent-api/xmr-beta/quote', body), e)
  return { status: r.status, body: (await r.json()) as any }
}

async function order(body: unknown, e: Env = env) {
  const r = await handleXmrBetaOrder(post('/v1/services/rozo-agent-api/xmr-beta/order', body), e)
  return { status: r.status, body: (await r.json()) as any }
}

async function status(orderId: string, e: Env = env) {
  const r = await handleXmrBetaStatus(
    new Request(`https://apiserver.mpprouter.dev/v1/services/rozo-agent-api/xmr-beta/status?orderId=${orderId}`),
    e,
  )
  return { status: r.status, body: (await r.json()) as any }
}

/** The v3 receipt the browser checkout gets from invoice-details. */
async function signedReceipt(amount: string): Promise<string> {
  const p = resolveCheckoutPricing(parseUsdcAtomic(amount), 'OpenRouter, Inc', '100')
  return createQuoteReceipt(PL, amount, 'OpenRouter, Inc', 'test-admin-secret', undefined, {
    original: formatUsdcAtomic(p.originalAtomic),
    serviceFee: formatUsdcAtomic(p.serviceFeeAtomic),
    callerPays: formatUsdcAtomic(p.callerPaysAtomic),
    feeBps: p.feeBps,
    pricingVersion: p.pricingVersion,
    client: null,
    channel: null,
  })
}

async function quotedOrder(extra: Record<string, unknown> = {}, e: Env = env) {
  const qq = await quote({ url: LINK }, e)
  // A link quote now reports XMR_SWAP_ACTIVE / ORDER_IN_PROGRESS itself.
  if (qq.status !== 200) return qq
  return order({
    url: LINK,
    refundAddress: REFUND,
    quoteId: qq.body.quoteId,
    acceptedXmrAmount: qq.body.xmrAmount,
    acceptedProvider: qq.body.provider,
    ...extra,
  }, e)
}

beforeEach(() => {
  resetWorld()
  resetXmrProviderCaches()
  resetXmrStatusCache()
  installFetch()
  env = makeEnv()
  now = Date.now()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

/** Wraps a store and records every Durable Object instance a request touches. */
function countingStore(inner = makeAtomicStoreMock()) {
  const calls: string[] = []
  const ns = {
    idFromName: (name: string) => ({ name }),
    get: (id: { name: string }) => {
      const stub = inner.get(inner.idFromName(id.name))
      return { fetch: (req: Request) => { calls.push(id.name); return stub.fetch(req) } }
    },
  }
  return { ns, calls, xmrCalls: () => calls.filter((n) => n.startsWith('xmr-beta:')).length }
}

describe('mode switch (XMR_BETA_MODE)', () => {
  it('quote and order only in "on"; off, draining, missing and unknown answer 503 and call nothing', async () => {
    for (const v of [undefined, 'off', 'draining', 'true', 'bogus', ' ON ']) {
      const e = makeEnv({ XMR_BETA_MODE: v })
      const fetchSpy = globalThis.fetch as unknown as ReturnType<typeof vi.fn>
      fetchSpy.mockClear()
      const qq = await quote({ amountUsd: '50.00' }, e)
      const oo = await order({ url: LINK, refundAddress: REFUND }, e)
      if (v === ' ON ') {
        // trimmed and case-insensitive "on" is on
        expect(qq.status).toBe(200)
        continue
      }
      expect(qq.status, String(v)).toBe(503)
      expect(qq.body.code).toBe('XMR_BETA_DISABLED')
      expect(oo.status).toBe(503)
      expect(oo.body.code).toBe('XMR_BETA_DISABLED')
      expect(fetchSpy).not.toHaveBeenCalled()
    }
  })

  it('status still answers in "draining" (rollback) for an order created while "on"', async () => {
    const o = await quotedOrder()
    expect(o.status).toBe(200)
    resetXmrStatusCache()
    const s = await status(o.body.orderId, { ...env, XMR_BETA_MODE: 'draining' } as Env)
    expect(s.status).toBe(200)
    expect(s.body.state).toBe('awaiting_deposit')
  })

  it('"off": status answers 503 at once with zero store, provider or intents access', async () => {
    const store = countingStore()
    const on = makeEnv({ ATOMIC_STORE: store.ns })
    const o = await quotedOrder({}, on)
    expect(o.status).toBe(200)
    resetXmrStatusCache()
    for (const v of ['off', undefined, 'bogus']) {
      const before = store.calls.length
      const fetchSpy = globalThis.fetch as unknown as ReturnType<typeof vi.fn>
      fetchSpy.mockClear()
      const s = await status(o.body.orderId, { ...on, XMR_BETA_MODE: v } as Env)
      expect(s.status).toBe(503)
      expect(s.body.code).toBe('XMR_BETA_DISABLED')
      expect(store.calls.length).toBe(before) // no gate, no XMR record read
      expect(fetchSpy).not.toHaveBeenCalled() // no provider or intents read
    }
  })

  it('"off": create-invoice, TRON / TON and the receipt guard make ZERO XMR store calls', async () => {
    const store = countingStore()
    const off = makeEnv({ XMR_BETA_MODE: 'off', ATOMIC_STORE: store.ns })
    const ci = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: await signedReceipt('50.00') }), off)
    expect(ci.status).toBe(200)
    await handleTronTonAlphaOption(post('/v1/services/rozo-agent-api/tron-ton-alpha/option', { url: LINK, network: 'tron', token: 'USDT' }), off)
    const row = w.rows.get('rozo-1')
    expect(await xmrReceiptGuard(off, PL, { ...row, source: { ...row.source, amountReceived: '49.50' } }, 50_000_000n)).toBeNull()
    expect(store.xmrCalls()).toBe(0)
    // Every store call that did happen is a pre-existing one (abuse gate, checkout switches).
    expect(store.calls.every((n) => !n.startsWith('xmr-beta:'))).toBe(true)
  })

  it('round trips per create-invoice: "off" 0; "on" 2 + 1 per order write (fence re-check)', async () => {
    const store = countingStore()
    const on = makeEnv({ ATOMIC_STORE: store.ns })
    const receipt = await signedReceipt('50.00')
    await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: receipt }), on)
    // New link, fresh create: acquire (guessed empty, 1) + fence before the create (1) + release (delete, 1)
    expect(store.xmrCalls()).toBe(3)
    const before = store.xmrCalls()
    await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: receipt }), on)
    // Link with history, plain reuse (no write): acquire (conflict, retry: 2) + release (1)
    expect(store.xmrCalls() - before).toBe(3)
    const draining = makeEnv({ ATOMIC_STORE: store.ns, XMR_BETA_MODE: 'draining' })
    const b2 = store.xmrCalls()
    await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: receipt }), draining)
    expect(store.xmrCalls() - b2).toBe(3)
  })

  it('"off": create-invoice for a link with no XMR swap behaves exactly as before', async () => {
    const off = makeEnv({ XMR_BETA_MODE: undefined })
    const on = makeEnv()
    const run = async (e: Env, withReceipt: boolean) => {
      resetWorld()
      const r = await handleCreateInvoice(
        post('/v1/services/rozo-agent-api/create-invoice', {
          url: LINK,
          source: { chainId: '8453', tokenSymbol: 'USDC' },
          ...(withReceipt ? { quoteReceipt: await signedReceipt('50.00') } : {}),
        }),
        e,
      )
      const b = (await r.json()) as any
      delete b.linkExpiresAt
      return { status: r.status, body: b, intents: w.intentsCreates }
    }
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
    for (const withReceipt of [true, false]) {
      const a = await run(off, withReceipt)
      const b = await run(on, withReceipt)
      expect(a).toEqual(b)
      if (withReceipt) {
        expect(a.status).toBe(200)
        expect(a.intents).toHaveLength(1)
        expect(a.intents[0].metadata.client).toBeUndefined()
      }
    }
  })
})

describe('quote', () => {
  it('$29.99 is too small (minimum shown), $30.00 quotes', async () => {
    const small = await quote({ amountUsd: '29.99' })
    expect(small.status).toBe(422)
    expect(small.body).toMatchObject({ ok: false, code: 'AMOUNT_TOO_SMALL', minUsd: '30.00' })
    const ok = await quote({ amountUsd: '30.00' })
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ ok: true, credits: '30.00', grossUsd: '31.20', providerFeeBps: 400, requiredUsdc: '30.30' })
  })

  it('gross $1,200.00 quotes; $1,200.01 is too large and the cap is never shown', async () => {
    const at = await quote({ amountUsd: '1153.84' })
    expect(at.status).toBe(200)
    expect(at.body.grossUsd).toBe('1200.00')
    const over = await quote({ amountUsd: '1153.85' })
    expect(over.status).toBe(422)
    expect(over.body.code).toBe('AMOUNT_TOO_LARGE')
    expect(JSON.stringify(over.body)).not.toMatch(/1,?200/)
  })

  it('4% counted once and cent-ceil rounding; xmrAmount = gross / reference', async () => {
    const r = await quote({ amountUsd: '33.33' })
    expect(r.status).toBe(200)
    expect(r.body.grossUsd).toBe('34.67')
    expect(r.body.requiredUsdc).toBe('33.67')
    // 34.67 / 340 = 0.101970588... -> rounded UP to 8 decimals
    expect(r.body.xmrAmount).toBe('0.10197059')
    expect(r.body.referencePrice).toBe('340.00')
    expect(r.body.feeLabel).toBe('estimated_provider_fee')
    expect(r.body.providersSupported).toEqual(['wagyu', 'changenow'])
    expect(Date.parse(r.body.validUntil) - Date.parse(r.body.quotedAt)).toBe(180_000)
  })

  it('auto-routes to the highest eligible estimate (Wagyu Base here)', async () => {
    const r = await quote({ amountUsd: '50.00' })
    expect(r.body).toMatchObject({ provider: 'wagyu', chainId: 8453, tokenSymbol: 'USDC', credits: '50.00', grossUsd: '52.00' })
  })

  it('one provider down: the other is used', async () => {
    w.wagyuDown = true
    w.changenowLossBps = { 8453: 150, 42161: 100 }
    const r = await quote({ amountUsd: '50.00' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ provider: 'changenow', chainId: 42161 })
  })

  it('both down, or nothing above required + margin: NO_ROUTE', async () => {
    w.wagyuDown = true
    w.changenowDown = true
    expect((await quote({ amountUsd: '50.00' })).body.code).toBe('NO_ROUTE')
    resetWorld()
    w.wagyuLossBps = { 8453: 400, 42161: 400 }
    w.changenowLossBps = { 8453: 500, 42161: 500 }
    const r = await quote({ amountUsd: '50.00' })
    expect(r.status).toBe(503)
    expect(r.body).toMatchObject({ code: 'NO_ROUTE', message: 'XMR Beta is temporarily unavailable for this amount.' })
  })

  it('founder 2026-12-13: $30.00 with Wagyu netting $30.29 quotes (credits floor $30.10, not callerPays $30.30 + margin)', async () => {
    // gross $31.20; 292 bps loss -> about $30.29 delivered.
    w.wagyuLossBps = { 8453: 292, 42161: 292 }
    w.changenowLossBps = { 8453: 400, 42161: 400 }
    const r = await quote({ amountUsd: '30.00' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ provider: 'wagyu', chainId: 8453, credits: '30.00', grossUsd: '31.20', requiredUsdc: '30.30' })
    // Below credits + $0.10 still refuses.
    w.wagyuLossBps = { 8453: 356, 42161: 356 } // about $30.089
    expect((await quote({ amountUsd: '30.00' })).body.code).toBe('NO_ROUTE')
  })

  it('reference price unavailable or more than 5% off the provider valuation: fail closed', async () => {
    w.price = null
    expect((await quote({ amountUsd: '50.00' })).body.code).toBe('NO_ROUTE')
    resetWorld()
    w.wagyuValuationPrice = 300 // reference 340 is 13% above Wagyu's own valuation
    expect((await quote({ amountUsd: '50.00' })).body.code).toBe('NO_ROUTE')
  })

  it('every round is logged with both providers on both chains', async () => {
    const r = await quote({ amountUsd: '50.00' })
    const log = JSON.parse((env.MPP_STORE as any).map.get(`xmrb:quote:${r.body.quoteId}`))
    expect(log.providers).toHaveLength(4)
    expect(log.providers.map((p: any) => `${p.provider}:${p.chainId}`).sort()).toEqual(['changenow:42161', 'changenow:8453', 'wagyu:42161', 'wagyu:8453'])
    expect(log.referencePrice).toBe('340.00000000')
    expect(log.outcome).toBe('ok')
    expect(log.providers.find((p: any) => p.provider === 'changenow').fee.allIn).toBe(true)
  })

  it('by link: the link amount is authoritative; Stripe and short-lived links refused', async () => {
    w.linkAmount = '75.00'
    const r = await quote({ url: LINK })
    expect(r.body.credits).toBe('75.00')
    const stripe = await quote({ url: 'https://crypto.stripe.com/pay/abc123' })
    expect(stripe.body.code).toBe('LINK_NOT_SUPPORTED')
    w.linkLifeMs = 99 * 60_000
    const short = await quote({ url: LINK })
    expect(short.status).toBe(422)
    expect(short.body.code).toBe('LINK_EXPIRING')
  })
})

describe('order', () => {
  it('creates ONE provider order to the Rozo receive address and returns pay instructions', async () => {
    const o = await quotedOrder()
    expect(o.status).toBe(200)
    expect(o.body).toMatchObject({
      ok: true, reused: false, provider: 'wagyu', chainId: 8453, tokenSymbol: 'USDC', depositAddress: DEPOSIT,
      extraId: null, credits: '50.00', grossUsd: '52.00', providerFeeBps: 400, rozoPaymentId: 'rozo-1',
    })
    expect(o.body.orderId).toMatch(/^xmr_[0-9a-f]{24}$/)
    expect(JSON.stringify(o.body)).not.toContain('0123456789abcdef0123') // provider session never leaves
    expect(w.wagyuCreates).toHaveLength(1)
    expect(w.wagyuCreates[0]).toMatchObject({ toAddress: RECEIVE_BASE, refundAddress: REFUND, toChainId: 8453 })
    // The Rozo order is the ordinary create-invoice order, USDC on the chosen chain, tagged.
    expect(w.intentsCreates).toHaveLength(1)
    expect(w.intentsCreates[0]).toMatchObject({ orderId: PL, source: { chainId: '8453', tokenSymbol: 'USDC', amount: '50.5' } })
    expect(w.intentsCreates[0].metadata.client).toBe('xmr-beta')
    // XMR origin is bound to this Rozo order in the strongly consistent record.
    expect(await xmrOriginOf(env, PL, w.rows.get('rozo-1'))).toBe('xmr')
    // Expiry: min(provider 60 min, Rozo expiry - 5 min)
    expect(Date.parse(o.body.expiresAt)).toBeLessThanOrEqual(Date.now() + 55 * 60_000 + 1_000)
  })

  it('double click / replay returns the same order; the provider is called once', async () => {
    const a = await quotedOrder()
    const b = await order({ url: LINK, refundAddress: REFUND })
    expect(b.status).toBe(200)
    expect(b.body).toMatchObject({ reused: true, orderId: a.body.orderId, depositAddress: DEPOSIT })
    // Even if the price moved meanwhile, a replay is not re-quoted.
    w.price = '200.00'
    const c = await order({ url: LINK, refundAddress: REFUND })
    expect(c.body.orderId).toBe(a.body.orderId)
    expect(w.wagyuCreates).toHaveLength(1)
  })

  it('an order priced before the surcharge changed (3%) keeps its own amount and rate', async () => {
    const a = await quotedOrder()
    await updateLinkRecord(env, PL, (rec) => {
      const { providerFeeBps: _new, ...old } = rec.attempts[0]
      return { next: { ...rec, attempts: [{ ...old, grossCents: '5150' }] }, result: null }
    })
    const b = await order({ url: LINK, refundAddress: REFUND })
    expect(b.status).toBe(200)
    expect(b.body).toMatchObject({ reused: true, orderId: a.body.orderId, depositAddress: DEPOSIT, xmrAmount: a.body.xmrAmount, grossUsd: '51.50', providerFeeBps: 300 })
    expect(w.wagyuCreates).toHaveLength(1)
  })

  it('a quote given before the surcharge changed (3%) is shown again with the new amount, and nothing is created', async () => {
    const q = await quote({ amountUsd: '50.00' })
    const o = await order({ url: LINK, refundAddress: REFUND, quoteId: q.body.quoteId, acceptedXmrAmount: '0.15147059', acceptedProvider: 'wagyu' }) // 51.50 / 340
    expect(o.status).toBe(409)
    expect(o.body).toMatchObject({ code: 'QUOTE_CHANGED', quote: { grossUsd: '52.00', providerFeeBps: 400 } })
    expect(w.wagyuCreates).toHaveLength(0)
  })

  it('concurrent clicks: exactly one provider create', async () => {
    const qq = await quote({ url: LINK })
    const body = { url: LINK, refundAddress: REFUND, quoteId: qq.body.quoteId, acceptedXmrAmount: qq.body.xmrAmount, acceptedProvider: qq.body.provider }
    const rs = await Promise.all([order(body), order(body), order(body)])
    expect(w.wagyuCreates).toHaveLength(1)
    const okIds = new Set(rs.filter((r) => r.status === 200).map((r) => r.body.orderId))
    expect(okIds.size).toBeLessThanOrEqual(1)
    for (const r of rs) if (r.status !== 200) expect(r.body.code).toBe('ORDER_IN_PROGRESS')
  })

  it('create timeout: never retried, no address shown, a later click may try again (max 2 per 30 min)', async () => {
    w.wagyuCreate = 'timeout'
    const a = await quotedOrder()
    expect(a.status).toBe(502)
    expect(a.body.code).toBe('PROVIDER_CREATE_UNKNOWN')
    expect(a.body.depositAddress).toBeUndefined()
    expect(w.wagyuCreates).toHaveLength(1)
    const rec = await readLinkRecord(env, PL)
    expect(rec.attempts[0].state).toBe('create_unknown')
    // Recovery: the next explicit click creates a new attempt.
    w.wagyuCreate = 'ok'
    const b = await quotedOrder()
    expect(b.status).toBe(200)
    expect(w.wagyuCreates).toHaveLength(2)
  })

  it('5xx is unknown, 4xx is a refusal; a third provider attempt within 30 min is refused', async () => {
    w.wagyuCreate = 'http500'
    expect((await quotedOrder()).body.code).toBe('PROVIDER_CREATE_UNKNOWN')
    w.wagyuCreate = 'http400'
    expect((await quotedOrder()).body.code).toBe('PROVIDER_CREATE_FAILED')
    w.wagyuCreate = 'ok'
    const third = await quotedOrder()
    expect(third.status).toBe(429)
    expect(third.body.code).toBe('TOO_MANY_ATTEMPTS')
    expect(w.wagyuCreates).toHaveLength(2)
  })

  it('destination or amount mismatch: address never shown, attempt marked, nothing reusable', async () => {
    for (const mode of ['wrong_dest', 'wrong_amount'] as const) {
      resetWorld()
      env = makeEnv()
      w.wagyuCreate = mode
      const o = await quotedOrder()
      expect(o.status).toBe(502)
      expect(o.body.code).toBe('PROVIDER_RESPONSE_MISMATCH')
      expect(JSON.stringify(o.body)).not.toContain(DEPOSIT)
      const rec = await readLinkRecord(env, PL)
      expect(rec.attempts[0].state).toBe('mismatch')
      // No address shown: the order is not treated as XMR by the receipt guard.
      expect(await xmrOriginOf(env, PL, w.rows.get('rozo-1'))).toBe('not_xmr')
    }
  })

  it('Rozo order rotated by another tab while the swap was created: address never shown', async () => {
    w.rotateOnCreate = true
    const o = await quotedOrder()
    expect(o.status).toBe(502)
    expect(o.body.code).toBe('PROVIDER_RESPONSE_MISMATCH')
    expect(JSON.stringify(o.body)).not.toContain(DEPOSIT)
    expect((await readLinkRecord(env, PL)).attempts[0].state).toBe('mismatch')
  })

  it('order-time re-quote accepts a quote that passed only under the credits floor (no QUOTE_CHANGED)', async () => {
    w.linkAmount = '30.00'
    w.wagyuLossBps = { 8453: 292, 42161: 292 }
    w.changenowLossBps = { 8453: 400, 42161: 400 }
    const o = await quotedOrder()
    expect(o.status).toBe(200)
    expect(o.body).toMatchObject({ ok: true, provider: 'wagyu', chainId: 8453, credits: '30.00', grossUsd: '31.20' })
    expect(w.wagyuCreates).toHaveLength(1)
  })

  it('QUOTE_CHANGED: price moved > 0.5%, provider changed, or link amount differs from the typed amount', async () => {
    const qq = await quote({ url: LINK })
    // 1. XMR price fell 2%: more XMR is needed than the user accepted.
    w.price = '333.00'
    const moved = await order({ url: LINK, refundAddress: REFUND, quoteId: qq.body.quoteId, acceptedXmrAmount: qq.body.xmrAmount, acceptedProvider: 'wagyu' })
    expect(moved.status).toBe(409)
    expect(moved.body.code).toBe('QUOTE_CHANGED')
    expect(moved.body.quote.xmrAmount).not.toBe(qq.body.xmrAmount)
    // 2. Provider changed.
    w.price = '340.00'
    const prov = await order({ url: LINK, refundAddress: REFUND, quoteId: qq.body.quoteId, acceptedXmrAmount: qq.body.xmrAmount, acceptedProvider: 'changenow' })
    expect(prov.body.code).toBe('QUOTE_CHANGED')
    // 3. Typed $40, the link says $50.
    const typed = await quote({ amountUsd: '40.00' })
    const diff = await order({ url: LINK, refundAddress: REFUND, quoteId: typed.body.quoteId, acceptedXmrAmount: '9', acceptedProvider: 'wagyu' })
    expect(diff.body.code).toBe('QUOTE_CHANGED')
    expect(diff.body.quote.credits).toBe('50.00')
    expect(w.wagyuCreates).toHaveLength(0)
    expect(w.intentsCreates).toHaveLength(0)
  })

  it('refund address must be a valid Monero mainnet address', async () => {
    const r = await order({ url: LINK, refundAddress: REFUND.slice(0, -1) + 'f' })
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('INVALID_REFUND_ADDRESS')
  })

  it('ChangeNOW route: payout address checked, extra id passed through', async () => {
    w.wagyuDown = true
    w.changenowLossBps = { 8453: 100, 42161: 150 }
    const o = await quotedOrder()
    expect(o.status).toBe(200)
    expect(o.body).toMatchObject({ provider: 'changenow', chainId: 8453, depositAddress: DEPOSIT, extraId: null })
    expect(w.changenowCreates[0]).toMatchObject({ address: RECEIVE_BASE, refundAddress: REFUND, toNetwork: 'base', flow: 'standard', fromCurrency: 'xmr' })
  })
})

describe('XMR lock', () => {
  it('blocks create-invoice from reusing or rotating the order while the swap is active', async () => {
    const o = await quotedOrder()
    expect(o.status).toBe(200)
    for (const source of [{ chainId: '8453', tokenSymbol: 'USDC' }, { chainId: '42161', tokenSymbol: 'USDC' }, undefined]) {
      const r = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, source }), env)
      const b = (await r.json()) as any
      expect(r.status, JSON.stringify(b)).toBe(409)
      expect(b.code, JSON.stringify(b)).toBe('XMR_SWAP_ACTIVE')
      expect(b.rozoPaymentId).toBe('rozo-1')
      expect(JSON.stringify(b)).not.toContain(RECEIVE_BASE)
    }
    expect(w.intentsCreates).toHaveLength(1)
  })

  it('blocks a TRON / TON alpha option for the link', async () => {
    await quotedOrder()
    const r = await handleTronTonAlphaOption(post('/v1/services/rozo-agent-api/tron-ton-alpha/option', { url: LINK, network: 'tron', token: 'USDT' }), env)
    expect(r.status).toBe(409)
    expect(((await r.json()) as any).code).toBe('XMR_SWAP_ACTIVE')
  })

  it('"draining" keeps the lock (rollback state while swaps are in flight); "off" skips it, which is why on -> off is forbidden', async () => {
    await quotedOrder()
    const draining = { ...env, XMR_BETA_MODE: 'draining' } as Env
    const r = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK }), draining)
    expect(r.status).toBe(409)
    expect(((await r.json()) as any).code).toBe('XMR_SWAP_ACTIVE')
    const alpha = await handleTronTonAlphaOption(post('/v1/services/rozo-agent-api/tron-ton-alpha/option', { url: LINK, network: 'tron', token: 'USDT' }), draining)
    expect(alpha.status).toBe(409)
    // Documented hazard: in "off" nothing XMR is checked, so the lock is not enforced.
    const off = { ...env, XMR_BETA_MODE: 'off' } as Env
    const r2 = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: await signedReceipt('50.00') }), off)
    expect(((await r2.json()) as any).code).not.toBe('XMR_SWAP_ACTIVE')
  })

  it('releases once the provider refunds; a failed attempt never locks', async () => {
    const o = await quotedOrder()
    w.wagyuStatus = { status: 'refunded', customerState: { kind: 'refunded' }, refund: { txHash: 'abc', chainId: 0, toAddress: REFUND } }
    const s = await status(o.body.orderId)
    expect(s.body.state).toBe('refunded')
    expect(s.body.refund).toEqual({ state: 'refunded', txHash: 'abc' })
    const rec = await readLinkRecord(env, PL)
    expect(rec.attempts[0].state).toBe('released')
    const r = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: await signedReceipt('50.00') }), env)
    const b = (await r.json()) as any
    expect(r.status, JSON.stringify(b)).toBe(200)
    expect(b).toMatchObject({ reused: true, rozoPaymentId: 'rozo-1' })
  })

  it('unreadable lock: fail closed in "on" and "draining"; "off" never reads it', async () => {
    // Only the XMR instances fail; the gate and checkout-control keep working.
    const real = makeAtomicStoreMock()
    const broken = {
      idFromName: (name: string) => ({ name }),
      get: (id: { name: string }) => id.name.startsWith('xmr-beta:')
        ? { fetch: async () => new Response('down', { status: 500 }) }
        : real.get(real.idFromName(id.name)),
    }
    const on = makeEnv({ ATOMIC_STORE: broken })
    const r1 = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK }), on)
    expect(r1.status).toBe(503)
    expect(((await r1.json()) as any).code).toBe('XMR_LOCK_UNVERIFIED')
    const draining = makeEnv({ ATOMIC_STORE: broken, XMR_BETA_MODE: 'draining' })
    const r2 = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: await signedReceipt('50.00') }), draining)
    expect(r2.status).toBe(503)
    expect(((await r2.json()) as any).code).toBe('XMR_LOCK_UNVERIFIED')
    const alpha = await handleTronTonAlphaOption(post('/v1/services/rozo-agent-api/tron-ton-alpha/option', { url: LINK, network: 'tron', token: 'USDT' }), draining)
    expect(alpha.status).toBe(503)
    expect(w.intentsCreates).toHaveLength(0)
    const off = makeEnv({ ATOMIC_STORE: broken, XMR_BETA_MODE: 'off' })
    const r3 = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: await signedReceipt('50.00') }), off)
    expect(r3.status).toBe(200)
  })

  it('a normal checkout leaves no per-link record behind (lease released and record dropped)', async () => {
    const r = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: await signedReceipt('50.00') }), env)
    expect(r.status).toBe(200)
    const rec = await readLinkRecord(env, PL)
    expect(rec.attempts).toHaveLength(0)
    expect(rec.leases).toBeUndefined()
  })

  it('interleave A: checkout mid-flight first, then XMR order -> XMR waits; afterwards XMR proceeds', async () => {
    w.holdLookup = makeGate()
    const normal = handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: await signedReceipt('50.00') }), env)
    await w.holdLookup.reached // the checkout holds its lease and is reading the order
    const gate = w.holdLookup
    w.holdLookup = null
    const xmr = await quotedOrder()
    expect(xmr.status).toBe(409)
    expect(xmr.body.code).toBe('ORDER_IN_PROGRESS')
    expect(w.wagyuCreates).toHaveLength(0)
    gate.open()
    const n = await normal
    expect(n.status).toBe(200)
    // Lease released: the XMR order now goes through and reuses the same Rozo order.
    const again = await quotedOrder()
    expect(again.status).toBe(200)
    expect(again.body.rozoPaymentId).toBe('rozo-1')
    expect(w.wagyuCreates).toHaveLength(1)
  })

  it('interleave B: XMR swap mid-creation first, then checkout -> checkout refused before touching the order', async () => {
    w.holdWagyuCreate = makeGate()
    const xmr = quotedOrder()
    await w.holdWagyuCreate.reached // XMR attempt claimed, Rozo order pinned, provider call in flight
    const creates = w.intentsCreates.length
    for (const source of [{ chainId: '42161', tokenSymbol: 'USDC' }, { chainId: '137', tokenSymbol: 'USDT' }, { chainId: '8453', tokenSymbol: 'USDC' }]) {
      const r = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, source, quoteReceipt: await signedReceipt('50.00') }), env)
      expect(r.status).toBe(409)
      expect(((await r.json()) as any).code).toBe('XMR_SWAP_ACTIVE')
    }
    const alpha = await handleTronTonAlphaOption(post('/v1/services/rozo-agent-api/tron-ton-alpha/option', { url: LINK, network: 'tron', token: 'USDT' }), env)
    expect(alpha.status).toBe(409)
    expect(w.intentsCreates.length).toBe(creates)
    w.holdWagyuCreate.open()
    const done = await xmr
    expect(done.status).toBe(200)
    expect(w.rows.get('rozo-1').source.chainId).toBe('8453')
  })
})

describe('status', () => {
  it('maps provider progress and never reports credits from provider status alone', async () => {
    const o = await quotedOrder()
    w.wagyuStatus = { status: 'awaiting_deposit', depositObserved: true, observedDepositAmount: '151470590000', confirmations: 3, requiredConfirmations: 10, customerState: { kind: 'processing' } }
    let s = await status(o.body.orderId)
    expect(s.body).toMatchObject({ state: 'deposit_detected', confirmations: 3, requiredConfirmations: 10 })
    expect(s.body.message).toMatch(/Do not pay again/)
    resetXmrStatusCache()
    w.wagyuStatus = { status: 'completed', customerState: { kind: 'completed' }, actualOutput: '51020000', receivingTxHash: '0xabc' }
    s = await status(o.body.orderId)
    expect(s.body).toMatchObject({ state: 'usdc_sent', usdcSent: '51.020000', payoutTxHash: '0xabc' })
    // Rozo pays out and the router paid the invoice: only now credits_delivered.
    resetXmrStatusCache()
    const row = w.rows.get('rozo-1')
    row.status = 'payment_payout_completed'
    row.source.amountReceived = '51.02'
    s = await status(o.body.orderId)
    expect(s.body.state).toBe('usdc_sent')
    resetXmrStatusCache()
    await (env.MPP_STORE as any).put(`invoice-fulfillment:${PL}`, JSON.stringify({ status: 'paid' }))
    s = await status(o.body.orderId)
    expect(s.body.state).toBe('credits_delivered')
    expect(s.body.rozo).toMatchObject({ status: 'payment_payout_completed', amountReceived: '51.02' })
  })

  it('expired without deposit shows expired; unknown order 404; credential never exposed', async () => {
    const o = await quotedOrder()
    const rec = await readLinkRecord(env, PL)
    expect(rec.attempts[0].credential).toBe('0123456789abcdef0123')
    vi.useFakeTimers({ now: Date.now() + 70 * 60_000, toFake: ['Date'] })
    w.wagyuStatus = { status: 'expired', customerState: { kind: 'expired' } }
    const s = await status(o.body.orderId)
    expect(s.body.state).toBe('expired')
    expect(JSON.stringify(s.body)).not.toContain('0123456789abcdef0123')
    const missing = await status('xmr_000000000000000000000000')
    expect(missing.status).toBe(404)
  })
})

describe('lock release only on a trusted final state', () => {
  async function createInvoiceCode(): Promise<string | undefined> {
    const r = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: await signedReceipt('50.00') }), env)
    return ((await r.json()) as any).code
  }

  it('provider unreadable after the displayed deadline: shown expired, lock KEPT', async () => {
    const o = await quotedOrder()
    w.wagyuReadDown = true
    vi.useFakeTimers({ now: Date.now() + 70 * 60_000, toFake: ['Date'] })
    const s = await status(o.body.orderId)
    expect(s.body.state).toBe('expired')
    expect((await readLinkRecord(env, PL)).attempts[0].state).toBe('active')
    expect(await createInvoiceCode()).toBe('XMR_SWAP_ACTIVE')
    // A retry of /order cannot open a second deposit address either.
    const again = await order({ url: LINK, refundAddress: REFUND })
    expect(again.body.code).toBe('XMR_SWAP_ACTIVE')
    expect(w.wagyuCreates).toHaveLength(1)
  })

  it('provider expired / failed (not final at Wagyu): lock KEPT until Rozo expiry + 65 min, then it lapses', async () => {
    const o = await quotedOrder()
    for (const st of ['expired', 'failed']) {
      resetXmrStatusCache()
      w.wagyuStatus = { status: st, customerState: { kind: st } }
      vi.useFakeTimers({ now: Date.now() + 70 * 60_000, toFake: ['Date'] })
      await status(o.body.orderId)
      expect((await readLinkRecord(env, PL)).attempts[0].state).toBe('active')
      expect(await createInvoiceCode()).toBe('XMR_SWAP_ACTIVE')
      vi.useRealTimers()
    }
    // Rozo order expiry (+60 min) + 65 min grace has passed: the lock lapses on its own.
    vi.useFakeTimers({ now: Date.now() + 126 * 60_000, toFake: ['Date'] })
    expect(await createInvoiceCode()).not.toBe('XMR_SWAP_ACTIVE')
  })

  it('provider refunded (read now) releases', async () => {
    const o = await quotedOrder()
    w.wagyuStatus = { status: 'refunded', customerState: { kind: 'refunded' } }
    await status(o.body.orderId)
    expect((await readLinkRecord(env, PL)).attempts[0].state).toBe('released')
  })
})

describe('shared-egress provider budgets', () => {
  it('quote rounds: the 21st within a minute is RATE_LIMITED with no provider or price call', async () => {
    for (let i = 0; i < 20; i++) expect((await quote({ amountUsd: '50.00' })).status).toBe(200)
    const before = w.providerCalls
    const r = await quote({ amountUsd: '50.00' })
    expect(r.status).toBe(429)
    expect(r.body.code).toBe('RATE_LIMITED')
    expect(w.providerCalls).toBe(before)
  })

  it('Wagyu creates: at most 3 per 30 minutes across links; the 4th never reaches the provider or the Rozo order', async () => {
    const ok: number[] = []
    for (let i = 1; i <= 4; i++) {
      const link = `https://payments.coinbase.com/payment-links/pl_xmrBudget0${i}`
      const qq = await quote({ url: link })
      const o = await order({ url: link, refundAddress: REFUND, quoteId: qq.body.quoteId, acceptedXmrAmount: qq.body.xmrAmount, acceptedProvider: qq.body.provider })
      ok.push(o.status)
      if (i === 4) expect(o.body.code).toBe('RATE_LIMITED')
    }
    expect(ok).toEqual([200, 200, 200, 429])
    expect(w.wagyuCreates).toHaveLength(3)
    expect(w.intentsCreates).toHaveLength(3)
  })
})

describe('holder fencing (round-2 review)', () => {
  const S = 1_000
  let t0 = 0
  function at(ms: number): void {
    vi.setSystemTime(t0 + ms)
  }
  beforeEach(() => {
    t0 = Date.now()
    vi.useFakeTimers({ now: t0, toFake: ['Date'] })
  })

  it('slow create-invoice past its lease budget cannot rotate after an XMR swap became active', async () => {
    // An existing checkout order on Base.
    const first = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: await signedReceipt('50.00') }), env)
    expect(first.status).toBe(200)
    // A second checkout tab asks for Arbitrum, takes its lease, then stalls.
    w.holdLookup = makeGate()
    const slow = handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, source: { chainId: '42161', tokenSymbol: 'USDC' }, quoteReceipt: await signedReceipt('50.00') }), env)
    await w.holdLookup.reached
    const gate = w.holdLookup
    w.holdLookup = null
    // Lease (120 s) lapsed and its quarantine (30 s) passed: XMR may start.
    at(151 * S)
    const xmr = await quotedOrder()
    expect(xmr.status, JSON.stringify(xmr.body)).toBe(200)
    expect(w.rows.get('rozo-1').source.chainId).toBe('8453')
    // The stalled request resumes: its fence finds no lease and it writes nothing.
    gate.open()
    const r = await slow
    expect(r.status).toBe(409)
    expect(((await r.json()) as any).code).toBe('ORDER_IN_PROGRESS')
    expect(w.rotations).toHaveLength(0)
    expect(w.rows.get('rozo-1').source.chainId).toBe('8453')
  })

  it('slow XMR ensureRozoOrder past its claim budget cannot mutate after being superseded', async () => {
    // Attempt A routes to Arbitrum; attempt B (later) to Base, so A would need a write (rotation).
    w.wagyuLossBps = { 8453: 150, 42161: 100 }
    w.holdLookup = makeGate()
    const slowXmr = quotedOrder()
    await w.holdLookup.reached // claim taken, internal create-invoice stalled before its write
    const gate = w.holdLookup
    w.holdLookup = null
    // Claim (180 s) lapsed and its quarantine (30 s) passed: a new attempt may claim.
    at(211 * S)
    w.wagyuLossBps = { 8453: 100, 42161: 150 }
    const fresh = await quotedOrder()
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(200)
    expect(fresh.body.chainId).toBe(8453)
    expect(w.intentsCreates).toHaveLength(1)
    gate.open()
    const old = await slowXmr
    expect(old.status).toBe(409)
    expect(old.body.code).toBe('ORDER_IN_PROGRESS')
    // The superseded attempt neither created nor rotated anything.
    expect(w.intentsCreates).toHaveLength(1)
    expect(w.rotations).toHaveLength(0)
    expect(w.rows.get('rozo-1').source.chainId).toBe('8453')
    expect(w.wagyuCreates).toHaveLength(1)
    const rec = await readLinkRecord(env, PL)
    expect(rec.attempts[rec.attempts.length - 1].orderId).toBe(fresh.body.orderId)
    expect(rec.attempts[rec.attempts.length - 1].state).toBe('active')
  })

  it('an XMR claim that lapsed during a slow provider create never shows its address', async () => {
    w.holdWagyuCreate = makeGate()
    const slow = quotedOrder()
    await w.holdWagyuCreate.reached
    at(211 * S) // claim (180 s) lapsed, quarantine (30 s) over
    // Checkout gets in and rotates the order to Arbitrum.
    const r = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, source: { chainId: '42161', tokenSymbol: 'USDC' }, quoteReceipt: await signedReceipt('50.00') }), env)
    expect(r.status).toBe(200)
    expect(w.rows.get('rozo-1').source.chainId).toBe('42161')
    w.holdWagyuCreate.open()
    const o = await slow
    expect(o.status).toBe(502)
    expect(JSON.stringify(o.body)).not.toContain(DEPOSIT)
  })

  it('a lapsed claim with no rotation in between still does not activate', async () => {
    w.holdWagyuCreate = makeGate()
    const slow = quotedOrder()
    await w.holdWagyuCreate.reached
    at(181 * S)
    w.holdWagyuCreate.open()
    const o = await slow
    expect(o.status).toBe(502)
    expect(o.body.code).toBe('PROVIDER_CREATE_UNKNOWN')
    expect(JSON.stringify(o.body)).not.toContain(DEPOSIT)
  })

  it('a lapsed checkout lease quarantines the XMR claim for 30 s; a tainted release too; a clean release does not', async () => {
    const lapsed = await acquireCheckoutLease(env, PL)
    expect(lapsed.ok).toBe(true)
    at(125 * S) // lapsed, inside quarantine
    expect((await quotedOrder()).body.code).toBe('ORDER_IN_PROGRESS')
    at(151 * S)
    expect((await quotedOrder()).status).toBe(200)
  })

  it('a tainted (aborted write) lease release quarantines; a clean release does not', async () => {
    const PL2 = 'https://payments.coinbase.com/payment-links/pl_xmrFence02'
    const quoteOrder = async (url: string) => {
      const qq = await quote({ url })
      if (qq.status !== 200) return qq // quote-time link state (ORDER_IN_PROGRESS)
      return order({ url, refundAddress: REFUND, quoteId: qq.body.quoteId, acceptedXmrAmount: qq.body.xmrAmount, acceptedProvider: qq.body.provider })
    }
    const tainted = await acquireCheckoutLease(env, PL)
    if (!tainted.ok) throw new Error('lease')
    await releaseCheckoutLease(env, { linkId: PL, holder: tainted.holder, tainted: true })
    expect((await quoteOrder(LINK)).body.code).toBe('ORDER_IN_PROGRESS')
    at(31 * S)
    expect((await quoteOrder(LINK)).status).toBe(200)
    const clean = await acquireCheckoutLease(env, 'pl_xmrFence02')
    if (!clean.ok) throw new Error('lease')
    await releaseCheckoutLease(env, { linkId: 'pl_xmrFence02', holder: clean.holder, version: clean.version, value: clean.value })
    expect((await quoteOrder(PL2)).status).toBe(200)
  })

  it('a lapsed XMR creating claim (and a failed attempt with an unknown write) quarantines checkout', async () => {
    const receipt = await signedReceipt('50.00')
    const ci = async () => {
      const r = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: receipt }), env)
      return { status: r.status, code: ((await r.json()) as any).code }
    }
    const base = { claimedAt: t0, providerCalled: false, provider: 'wagyu', chainId: 8453, xmrAtomic: '1', requiredAtomic: '1', estimatedAtomic: '1', creditsCents: '5000', grossCents: '5150', feeLabel: 'estimated_provider_fee', quoteId: null, merchant: 'OpenRouter, Inc' }
    await updateLinkRecord(env, PL, (rec) => ({ next: { ...rec, attempts: [{ ...base, orderId: 'xmr_000000000000000000000001', state: 'creating' } as any] }, result: null }))
    at(181 * S) // claim lapsed, inside quarantine
    expect((await ci()).code).toBe('XMR_SWAP_ACTIVE')
    at(211 * S)
    expect((await ci()).status).toBe(200)
    // A failed attempt whose Rozo write may still land blocks for its quarantine.
    await updateLinkRecord(env, PL, (rec) => ({ next: { v: 1, linkId: PL, attempts: [{ ...base, orderId: 'xmr_000000000000000000000002', state: 'failed', quarantineUntil: Date.now() + 30 * S } as any] }, result: null }))
    expect((await ci()).code).toBe('XMR_SWAP_ACTIVE')
    at(242 * S)
    expect((await ci()).status).toBe(200)
  })

  it('fence: a write may start only with >= 30 s of the lock left; superseded or missing holders never write', async () => {
    const lease = await acquireCheckoutLease(env, PL)
    if (!lease.ok || !lease.holder) throw new Error('lease')
    const f = { kind: 'lease' as const, linkId: PL, holder: lease.holder }
    expect(await fenceBeforeWrite(env, f)).toBeInstanceOf(AbortSignal)
    at(89 * S)
    expect(await fenceBeforeWrite(env, f)).toBeInstanceOf(AbortSignal)
    at(91 * S) // 29 s left: too close to the lapse
    expect(await fenceBeforeWrite(env, f)).toBeNull()
    expect(await fenceBeforeWrite(env, { kind: 'lease', linkId: PL, holder: 'nobody' })).toBeNull()
    expect(await fenceBeforeWrite(env, { kind: 'claim', linkId: PL, orderId: 'xmr_000000000000000000000009' })).toBeNull()
  })

  it('a fenced write that times out: error answer, no further write, and the lease is released into quarantine', async () => {
    w.createThrows = true
    const r = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: await signedReceipt('50.00') }), env)
    expect(r.status).toBe(503)
    expect(((await r.json()) as any).code).toBe('ORDER_UPDATE_TIMEOUT')
    expect(w.intentsCreates).toHaveLength(0)
    // The upstream may still apply it: XMR waits out the quarantine.
    expect((await quotedOrder()).body.code).toBe('ORDER_IN_PROGRESS')
    at(31 * S)
    expect((await quotedOrder()).status).toBe(200)
  })

  /** A store whose next `/read` on an xmr-beta link instance stalls on a gate (one-shot). */
  function stallingStore() {
    const inner = makeAtomicStoreMock()
    let armed: Gate | null = null
    const ns = {
      idFromName: (name: string) => ({ name }),
      get: (id: { name: string }) => {
        const stub = inner.get(inner.idFromName(id.name))
        return {
          fetch: async (req: Request) => {
            if (armed && id.name.startsWith('xmr-beta:link:') && new URL(req.url).pathname === '/read') {
              const g = armed
              armed = null
              g.hit()
              await g.p
            }
            return stub.fetch(req)
          },
        }
      },
    }
    return { ns, arm: () => { armed = makeGate(); return armed } }
  }

  it('stalled fence read: the clock is read AFTER it, so a lease that lapsed meanwhile never writes', async () => {
    const store = stallingStore()
    const e = makeEnv({ ATOMIC_STORE: store.ns })
    const g = store.arm()
    const slow = handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: await signedReceipt('50.00') }), e)
    await g.reached // lease taken at t0, fence read before the create is stalled
    at(160 * S) // lease (120 s) lapsed and its quarantine passed while the read hung
    const xmr = await quotedOrder({}, e)
    expect(xmr.status, JSON.stringify(xmr.body)).toBe(200)
    g.open()
    const r = await slow
    expect(r.status).toBe(409)
    expect(((await r.json()) as any).code).toBe('ORDER_IN_PROGRESS')
    expect(w.intentsCreates).toHaveLength(1) // only the XMR route's order
  })

  it('a fence read that never answers fails closed after its own deadline (no write)', async () => {
    vi.useRealTimers()
    const store = stallingStore()
    const e = makeEnv({ ATOMIC_STORE: store.ns })
    const lease = await acquireCheckoutLease(e, PL)
    if (!lease.ok || !lease.holder) throw new Error('lease')
    store.arm() // never opened
    const started = Date.now()
    expect(await fenceBeforeWrite(e, { kind: 'lease', linkId: PL, holder: lease.holder })).toBeNull()
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900)
  }, 10_000)

  it('stalled KV marker read in the TRON / TON path, then an XMR claim: the business-order create is fenced out', async () => {
    const alphaReq = () => handleTronTonAlphaOption(post('/v1/services/rozo-agent-api/tron-ton-alpha/option', { url: LINK, network: 'tron', token: 'USDT' }), env)
    const g = makeGate()
    kvHold = { prefix: 'tta:order:', gate: g }
    const alpha = alphaReq()
    await g.reached // lease taken, allocation done, marker read hanging
    expect(w.alphaAllocations).toHaveLength(1)
    at(160 * S)
    const xmr = await quotedOrder()
    expect(xmr.status, JSON.stringify(xmr.body)).toBe(200)
    const creates = w.intentsCreates.length
    w.forceLookupMiss = true // make the alpha path want to create its business order
    g.open()
    const r = await alpha
    expect(r.status).toBe(409)
    expect(((await r.json()) as any).code).toBe('ORDER_IN_PROGRESS')
    expect(w.intentsCreates.length).toBe(creates) // no business order created
  })

  it('TRON / TON allocation body unreadable after headers: unknown outcome, lease quarantined', async () => {
    w.alphaBodyBreaks = true
    const r = await handleTronTonAlphaOption(post('/v1/services/rozo-agent-api/tron-ton-alpha/option', { url: LINK, network: 'tron', token: 'USDT' }), env)
    expect(r.status).toBe(502)
    expect((await quotedOrder()).body.code).toBe('ORDER_IN_PROGRESS')
    at(31 * S)
    expect((await quotedOrder()).status).toBe(200)
  })

  it('create-invoice: intents create body unreadable after headers: unknown outcome, lease quarantined', async () => {
    w.createBodyBreaks = true
    const r = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: await signedReceipt('50.00') }), env)
    expect(r.status).toBe(503)
    expect(((await r.json()) as any).code).toBe('ORDER_UPDATE_TIMEOUT')
    expect((await quotedOrder()).body.code).toBe('ORDER_IN_PROGRESS')
    at(31 * S)
    expect((await quotedOrder()).status).toBe(200)
  })

  it('mode "off": TRON / TON with an unreadable allocation body answers exactly as before and touches no XMR state', async () => {
    const store = countingStore()
    const off = makeEnv({ XMR_BETA_MODE: 'off', ATOMIC_STORE: store.ns })
    w.alphaBodyBreaks = true
    const r = await handleTronTonAlphaOption(post('/v1/services/rozo-agent-api/tron-ton-alpha/option', { url: LINK, network: 'tron', token: 'USDT' }), off)
    expect(r.status).toBe(502)
    expect(store.xmrCalls()).toBe(0)
    w.alphaBodyBreaks = false
    const ok = await handleTronTonAlphaOption(post('/v1/services/rozo-agent-api/tron-ton-alpha/option', { url: LINK, network: 'tron', token: 'USDT' }), off)
    expect(ok.status).toBe(200)
    expect(store.xmrCalls()).toBe(0)
  })

  it('mode "off": no deadline is attached to the order write (byte-identical hot path)', async () => {
    const off = makeEnv({ XMR_BETA_MODE: 'off' })
    await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: await signedReceipt('50.00') }), off)
    expect(w.createSignals).toEqual([undefined])
    resetWorld()
    await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { url: LINK, quoteReceipt: await signedReceipt('50.00') }), makeEnv())
    expect(w.createSignals[0]).toBeInstanceOf(AbortSignal)
  })
})

describe('daily XMR cap (founder 2026-12-09: 3,000 USD per UTC day during the Beta)', () => {
  const linkN = (n: number) => `https://payments.coinbase.com/payment-links/pl_xmrDaily0${n}`
  const quoteOrderAt = async (url: string) => {
    const qq = await quote({ url })
    if (qq.status !== 200) return qq
    return order({ url, refundAddress: REFUND, quoteId: qq.body.quoteId, acceptedXmrAmount: qq.body.xmrAmount, acceptedProvider: qq.body.provider })
  }
  /** Reserve `usd` of today's room directly (as earlier orders would have). */
  const preReserve = async (usd: string, id = 'xmr_pre') => {
    const cents = BigInt(Math.round(Number(usd) * 100))
    return takeBudgets(env, [], { id, cents, capCents: 300_000n })
  }
  const NO_FIGURES = /3,?000|1,?200|remaining|room/i

  it('boundary: exactly 3,000.00 of the day fits, one more cent does not (exact cents)', async () => {
    expect((await preReserve('1200.00', 'a')).ok).toBe(true)
    expect((await preReserve('1200.00', 'b')).ok).toBe(true)
    expect((await preReserve('600.00', 'c')).ok).toBe(true) // 3,000.00 exactly
    const over = await preReserve('0.01', 'd')
    expect(over).toMatchObject({ ok: false, reason: 'daily' })
    resetWorld()
    env = makeEnv()
    expect((await preReserve('1200.00', 'a')).ok).toBe(true)
    expect((await preReserve('1200.00', 'b')).ok).toBe(true)
    expect(await preReserve('600.01', 'c')).toMatchObject({ ok: false, reason: 'daily' }) // 3,000.01
  })

  it('/quote: no room for this gross = 503 DAILY_LIMIT_REACHED, no provider or price call, no figures', async () => {
    await preReserve('2950.00')
    const before = w.providerCalls
    const r = await quote({ amountUsd: '50.00' }) // gross 52.00
    expect(r.status).toBe(503)
    expect(r.body.code).toBe('DAILY_LIMIT_REACHED')
    expect(r.body.message).toBe("XMR Beta has reached today's limit, please try again tomorrow (UTC)")
    expect(JSON.stringify(r.body)).not.toMatch(NO_FIGURES)
    expect(w.providerCalls).toBe(before)
    // A smaller order that still fits is quoted.
    expect((await quote({ amountUsd: '30.00' })).status).toBe(200) // gross 31.20 <= 50.00
  })

  it('/order: the authoritative reservation refuses when the room went meanwhile; nothing is created', async () => {
    const qq = await quote({ url: LINK })
    expect(qq.status).toBe(200)
    await preReserve('2950.00') // taken by other orders after this quote
    const o = await order({ url: LINK, refundAddress: REFUND, quoteId: qq.body.quoteId, acceptedXmrAmount: qq.body.xmrAmount, acceptedProvider: qq.body.provider })
    expect(o.status).toBe(503)
    expect(o.body.code).toBe('DAILY_LIMIT_REACHED')
    expect(JSON.stringify(o.body)).not.toMatch(NO_FIGURES)
    expect(w.intentsCreates).toHaveLength(0)
    expect(w.wagyuCreates).toHaveLength(0)
  })

  it('two concurrent orders racing for the last room: exactly one wins', async () => {
    await preReserve('2940.00') // room 60.00, each order needs 52.00
    const q1 = await quote({ url: linkN(1) })
    const q2 = await quote({ url: linkN(2) })
    const body = (url: string, qq: any) => ({ url, refundAddress: REFUND, quoteId: qq.body.quoteId, acceptedXmrAmount: qq.body.xmrAmount, acceptedProvider: qq.body.provider })
    const [a, b] = await Promise.all([order(body(linkN(1), q1)), order(body(linkN(2), q2))])
    const statuses = [a.status, b.status].sort()
    expect(statuses).toEqual([200, 503])
    expect([a.body.code, b.body.code]).toContain('DAILY_LIMIT_REACHED')
    expect(w.wagyuCreates).toHaveLength(1)
  })

  it('a failed attempt (provider refusal, no address shown) releases its reservation', async () => {
    await preReserve('2940.00')
    w.wagyuCreate = 'http400'
    expect((await quoteOrderAt(linkN(1))).body.code).toBe('PROVIDER_CREATE_FAILED')
    w.wagyuCreate = 'ok'
    const second = await quoteOrderAt(linkN(2))
    expect(second.status, JSON.stringify(second.body)).toBe(200)
  })

  it('create_unknown keeps its reservation (the provider may hold a live order)', async () => {
    await preReserve('2940.00')
    w.wagyuCreate = 'timeout'
    expect((await quoteOrderAt(linkN(1))).body.code).toBe('PROVIDER_CREATE_UNKNOWN')
    w.wagyuCreate = 'ok'
    const second = await quoteOrderAt(linkN(2))
    expect(second.status).toBe(503)
    expect(second.body.code).toBe('DAILY_LIMIT_REACHED')
  })

  it('an order that showed an address keeps its reservation after a refund', async () => {
    await preReserve('2940.00')
    const o = await quoteOrderAt(linkN(1))
    expect(o.status).toBe(200)
    w.wagyuStatus = { status: 'refunded', customerState: { kind: 'refunded' } }
    await status(o.body.orderId)
    expect((await quoteOrderAt(linkN(2))).body.code).toBe('DAILY_LIMIT_REACHED')
  })

  it('UTC day rollover starts a fresh day', async () => {
    const lateUtc = Date.UTC(2026, 11, 9, 23, 59, 0)
    vi.useFakeTimers({ now: lateUtc, toFake: ['Date'] })
    await preReserve('3000.00')
    expect((await quote({ amountUsd: '30.00' })).body.code).toBe('DAILY_LIMIT_REACHED')
    vi.setSystemTime(Date.UTC(2026, 11, 10, 0, 0, 1))
    expect((await quote({ amountUsd: '30.00' })).status).toBe(200)
    expect((await preReserve('3000.00', 'next-day')).ok).toBe(true)
  })

  it('config can lower the cap (XMR_BETA_DAILY_CAP_USD) but never raise it', async () => {
    env = makeEnv({ XMR_BETA_DAILY_CAP_USD: '100' })
    expect((await quoteOrderAt(linkN(1))).status).toBe(200) // 52.00
    expect((await quoteOrderAt(linkN(2))).body.code).toBe('DAILY_LIMIT_REACHED') // 103.00 > 100
    resetWorld()
    env = makeEnv({ XMR_BETA_DAILY_CAP_USD: '5000' })
    await takeBudgets(env, [], { id: 'big', cents: 295_000n, capCents: 300_000n })
    expect((await quote({ amountUsd: '50.00' })).body.code).toBe('DAILY_LIMIT_REACHED') // still capped at 3,000
  })

  it('alerts once per day: crossing 80% and the first refusal', async () => {
    const warn = vi.spyOn(console, 'warn')
    await preReserve('2350.00')
    expect((await quoteOrderAt(linkN(1))).status).toBe(200) // 2,401.50: crosses 80% (2,400)
    expect((await quoteOrderAt(linkN(2))).status).toBe(200) // 2,453.00: no second alert
    await preReserve('540.00', 'filler') // 2,993.00
    expect((await quoteOrderAt(linkN(3))).body.code).toBe('DAILY_LIMIT_REACHED') // quote-time refusal, no alert
    // Order-time refusals: let the quote pass, then fill the room.
    resetXmrStatusCache()
    const msgs = () => warn.mock.calls.map((c) => String(c[0]))
    expect(msgs().filter((m) => m.includes('passed 80%')).length).toBe(1)
    const take = async (id: string) => takeBudgets(env, [], { id, cents: 10_000n, capCents: 300_000n })
    expect(await take('x1')).toMatchObject({ ok: false, reason: 'daily', firstRefusalToday: true })
    for (const id of ['x2', 'x3']) expect(await take(id)).toMatchObject({ ok: false, reason: 'daily', firstRefusalToday: false })
  })

  it('order-level refusal alerts once per day', async () => {
    const warn = vi.spyOn(console, 'warn')
    const q1 = await quote({ url: linkN(1) })
    const q2 = await quote({ url: linkN(2) })
    await preReserve('2990.00') // the room goes after both quotes
    const body = (url: string, qq: any) => ({ url, refundAddress: REFUND, quoteId: qq.body.quoteId, acceptedXmrAmount: qq.body.xmrAmount, acceptedProvider: qq.body.provider })
    expect((await order(body(linkN(1), q1))).body.code).toBe('DAILY_LIMIT_REACHED')
    expect((await order(body(linkN(2), q2))).body.code).toBe('DAILY_LIMIT_REACHED')
    expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("today's daily cap")).length).toBe(1)
  })

  /** Write a raw `budgets` record as an earlier build (or corruption) would have. */
  const writeRawBudgets = (raw: string) =>
    casUpdate(env, 'budgets', () => ({ op: 'set', value: raw, result: null }), 'xmr-beta:budget')
  const readRawBudgets = async () => (await casRead(env, 'budgets', 'xmr-beta:budget')).value

  it('legacy top-level window map is migrated into `w`, keeping unexpired windows', async () => {
    const now = Date.now()
    await writeRawBudgets(JSON.stringify({
      'creates-1m': [now - 10_000],
      'wagyu-creates-30m': [now - 60_000, now - 120_000, now - 180_000], // 3 unexpired: Wagyu budget full
      'quote-rounds-1m': [now - 120_000], // expired
    }))
    expect((await quote({ amountUsd: '50.00' })).status).toBe(200)
    const refused = await quoteOrderAt(linkN(1))
    expect(refused.status).toBe(429)
    expect(refused.body.code).toBe('RATE_LIMITED') // the migrated windows still count
    vi.useFakeTimers({ now: now + 31 * 60_000, toFake: ['Date'] })
    const ok = await quoteOrderAt(linkN(2))
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    const migrated = JSON.parse((await readRawBudgets()) as string)
    expect(Object.keys(migrated).sort()).toEqual(['d', 'w'])
    expect(migrated.d.res[ok.body.orderId]).toBe('5200')
  })

  it('a structurally invalid record is a hard failure: 503, ops alert, never silently reset', async () => {
    resetXmrCorruptAlertThrottle()
    const warn = vi.spyOn(console, 'warn')
    for (const raw of ['{"w":5}', '{"w":{},"d":{"day":"2026-12-09","res":{"a":"12x"}}}', '[1,2]', '{"foo":"bar"}', 'not json']) {
      expect(() => parseBudgetState(raw), raw).toThrow(BudgetStateCorruptError)
    }
    const bad = '{"w":{},"d":{"day":"2026-12-09","res":{"xmr_a":"oops"}}}'
    await writeRawBudgets(bad)
    const q = await quote({ amountUsd: '50.00' })
    expect(q.status).toBe(503)
    expect(q.body.code).toBe('SERVICE_UNAVAILABLE')
    const o = await quoteOrderAt(linkN(1))
    expect(o.status).toBe(503)
    expect(w.wagyuCreates).toHaveLength(0)
    expect(await readRawBudgets()).toBe(bad) // untouched, not reset
    expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('budget / daily-cap record is unreadable')).length).toBe(1)
    expect(parseBudgetState('{}')).toEqual({ w: {} }) // empty legacy map is fine
  })

  it('mode "off": quote and order make zero store calls', async () => {
    const store = countingStore()
    const off = makeEnv({ XMR_BETA_MODE: 'off', ATOMIC_STORE: store.ns })
    expect((await quote({ amountUsd: '50.00' }, off)).status).toBe(503)
    expect((await order({ url: LINK, refundAddress: REFUND }, off)).status).toBe(503)
    expect(store.calls).toHaveLength(0)
  })
})

describe('link-first quote (founder change request 2026-12-09)', () => {
  it('{ paymentLink } derives the credits from the link (authoritative) and adds creditsUsd', async () => {
    w.linkAmount = '75.00'
    const r = await quote({ paymentLink: LINK, amountUsd: '10.00' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ ok: true, creditsUsd: '75.00', credits: '75.00', grossUsd: '78.00', requiredUsdc: '75.75', provider: 'wagyu', tokenSymbol: 'USDC' })
    expect(r.body.estimatedUsdc).toMatch(/^\d+\.\d{2}$/) // still in the API
    expect(r.body.xmrAmount).toMatch(/^\d+\.\d{8}$/)
    // amountUsd alone still works for the deployed page; no creditsUsd there.
    const legacy = await quote({ amountUsd: '50.00' })
    expect(legacy.status).toBe(200)
    expect(legacy.body.creditsUsd).toBeUndefined()
    expect(legacy.body.merchantName).toBeUndefined()
  })

  it('link errors reuse the existing codes; limits unchanged', async () => {
    const cases: Array<[World['linkState'], number, string]> = [['paid', 409, 'PAYMENT_ALREADY_PAID'], ['expired', 410, 'INVALID_LINK'], ['missing', 400, 'INVALID_LINK']]
    for (const [state, statusCode, code] of cases) {
      w.linkState = state
      const r = await quote({ paymentLink: LINK })
      expect([r.status, r.body.code], state).toEqual([statusCode, code])
    }
    w.linkState = 'ok'
    w.linkLifeMs = 60 * 60_000
    expect((await quote({ paymentLink: LINK })).body.code).toBe('LINK_EXPIRING')
    w.linkLifeMs = 24 * 3600_000
    w.linkAmount = '50.005' // not whole cents
    expect((await quote({ paymentLink: LINK })).body.code).toBe('LINK_NOT_SUPPORTED')
    w.linkAmount = '29.99'
    expect((await quote({ paymentLink: LINK })).body).toMatchObject({ code: 'AMOUNT_TOO_SMALL', minUsd: '30.00' })
    w.linkAmount = '1153.85'
    expect((await quote({ paymentLink: LINK })).body.code).toBe('AMOUNT_TOO_LARGE')
    expect((await quote({ paymentLink: 'https://crypto.stripe.com/pay/abc' })).body.code).toBe('LINK_NOT_SUPPORTED')
  })

  it('link quote, order and status carry the merchant name and the invoice amount (founder 2026-12-09)', async () => {
    w.linkAmount = '36.75'
    const q = await quote({ paymentLink: LINK })
    expect(q.status).toBe(200)
    expect(q.body).toMatchObject({ merchantName: 'OpenRouter, Inc', invoiceAmountUsd: '36.75', creditsUsd: '36.75' })
    const o = await order({ paymentLink: LINK, refundAddress: REFUND, quoteId: q.body.quoteId, acceptedXmrAmount: q.body.xmrAmount, acceptedProvider: q.body.provider })
    expect(o.status).toBe(200)
    expect(o.body).toMatchObject({ merchantName: 'OpenRouter, Inc', invoiceAmountUsd: '36.75' })
    const s = await status(o.body.orderId as string)
    expect(s.body).toMatchObject({ merchantName: 'OpenRouter, Inc', invoiceAmountUsd: '36.75' })
  })

  it('reports an active swap (XMR_SWAP_ACTIVE with its orderId) and a swap being created (ORDER_IN_PROGRESS), read-only', async () => {
    w.holdWagyuCreate = makeGate()
    const slow = quotedOrder()
    await w.holdWagyuCreate.reached
    const recBefore = JSON.stringify(await readLinkRecord(env, PL))
    const creating = await quote({ paymentLink: LINK })
    expect([creating.status, creating.body.code]).toEqual([409, 'ORDER_IN_PROGRESS'])
    expect(JSON.stringify(await readLinkRecord(env, PL))).toBe(recBefore) // no lease, no claim written
    w.holdWagyuCreate.open()
    const o = await slow
    expect(o.status).toBe(200)
    const intents = w.intentsCreates.length
    const active = await quote({ paymentLink: LINK })
    expect([active.status, active.body.code]).toEqual([409, 'XMR_SWAP_ACTIVE'])
    // No order detail leaks through the quote.
    expect(Object.keys(active.body).sort()).toEqual(['code', 'message', 'ok'])
    expect(JSON.stringify(active.body)).not.toContain(o.body.orderId)
    expect(JSON.stringify(active.body)).not.toContain(DEPOSIT)
    // Resuming stays on /order: the same order comes back as reused.
    const resumed = await order({ paymentLink: LINK, refundAddress: REFUND })
    expect([resumed.status, resumed.body.reused, resumed.body.orderId]).toEqual([200, true, o.body.orderId])
    expect(w.intentsCreates.length).toBe(intents)
    expect(w.wagyuCreates).toHaveLength(1)
  })

  it('a link lookup is counted in the quote budget: the 21st link quote in a minute never reaches the link lookup', async () => {
    for (let i = 0; i < 20; i++) expect((await quote({ paymentLink: LINK })).status).toBe(200)
    const lookups = w.linkLookups
    const r = await quote({ paymentLink: LINK })
    expect([r.status, r.body.code]).toEqual([429, 'RATE_LIMITED'])
    expect(w.linkLookups).toBe(lookups)
  })

  it('/order accepts paymentLink too (same semantics)', async () => {
    const qq = await quote({ paymentLink: LINK })
    const o = await order({ paymentLink: LINK, refundAddress: REFUND, quoteId: qq.body.quoteId, acceptedXmrAmount: qq.body.xmrAmount, acceptedProvider: qq.body.provider })
    expect(o.status).toBe(200)
    expect(o.body.estimatedUsdc).toMatch(/^\d+\.\d{2}$/)
  })
})

describe('merchant allowlist: OpenRouter and Venice.ai (founder 2026-12-10)', () => {
  const SESSION = 'paymentSession_0f6e4c1a-2b3d-4e5f-8a9b-0c1d2e3f4a5b'
  const V3_LINK = `https://payments.coinbase.com/payment-sessions/${SESSION}`

  it('xmrMerchantOf: OpenRouter keeps its matcher, Venice is one exact string, everything else is refused', () => {
    for (const name of ['OpenRouter, Inc', 'OpenRouter Inc', 'OpenRouter, Inc.', 'openrouter', ' OpenRouter, Inc ']) {
      expect(xmrMerchantOf(name), name).toBe('openrouter')
    }
    // Same verdict as the matcher OpenRouter was admitted with before Venice.
    for (const name of ['OpenRouter, Inc', 'OpenRouter', 'Venice.ai', 'Porkbun,LLC', 'OpenRouter Labs']) {
      expect(xmrMerchantOf(name) === 'openrouter', name).toBe(isOpenRouterQuote(name))
    }
    expect(xmrMerchantOf('Venice.ai')).toBe('venice')
    for (const name of [
      'venice.ai', 'VENICE.AI', 'Venice.ai ', ' Venice.ai', 'Venice.ai Inc', 'Venice AI', 'Venice', 'Venice.ai​',
      'Vеnice.ai', // Cyrillic e
      'Venice.ai, OpenRouter', 'Porkbun,LLC', 'Interserver Inc.', 'Unknown merchant', '', 'OpenRouter Labs',
    ]) {
      expect(xmrMerchantOf(name), JSON.stringify(name)).toBeNull()
    }
    expect(xmrMerchantOf(null)).toBeNull()
    expect(xmrMerchantOf(undefined)).toBeNull()
    expect(xmrMerchantOf(42)).toBeNull()
  })

  it('a Venice v3 link: quote, order and status work end to end, same pricing and app id as OpenRouter', async () => {
    w.merchant = 'Venice.ai'
    w.linkAmount = '50.00'
    const q = await quote({ paymentLink: V3_LINK })
    expect(q.status).toBe(200)
    expect(q.body).toMatchObject({ ok: true, merchantName: 'Venice.ai', invoiceAmountUsd: '50.00', grossUsd: '52.00', requiredUsdc: '50.50', providerFeeBps: 400 })
    const o = await order({ paymentLink: V3_LINK, refundAddress: REFUND, quoteId: q.body.quoteId, acceptedXmrAmount: q.body.xmrAmount, acceptedProvider: q.body.provider })
    expect(o.status).toBe(200)
    expect(o.body).toMatchObject({ merchantName: 'Venice.ai', invoiceAmountUsd: '50.00', depositAddress: DEPOSIT })
    // The ordinary Rozo order: Coinbase line app id, bound to the session id,
    // titled for Venice, USDC on the chosen chain.
    expect(w.intentsCreates).toHaveLength(1)
    const created = w.intentsCreates[0]
    expect(created.appId).toBe('merchant_openrouter')
    expect(created.orderId).toBe(SESSION)
    expect(created.display.merchantName).toBe('Venice.ai')
    expect(created.source.tokenSymbol).toBe('USDC')
    expect(w.wagyuCreates).toHaveLength(1)
    expect(w.wagyuCreates[0].toAddress).toBe(created.source.chainId === '8453' ? RECEIVE_BASE : RECEIVE_ARB)
    const s = await status(o.body.orderId as string)
    expect(s.body).toMatchObject({ ok: true, merchantName: 'Venice.ai', invoiceAmountUsd: '50.00', state: 'awaiting_deposit' })
  })

  it('Venice uses the same pricing as OpenRouter for the same invoice amount', async () => {
    w.linkAmount = '120.00'
    const or = await quote({ paymentLink: LINK })
    w.merchant = 'Venice.ai'
    const ve = await quote({ paymentLink: V3_LINK })
    expect([or.status, ve.status]).toEqual([200, 200])
    for (const k of ['credits', 'grossUsd', 'requiredUsdc', 'providerFeeBps', 'feeLabel', 'invoiceAmountUsd', 'creditsUsd']) {
      expect(ve.body[k], k).toEqual(or.body[k])
    }
  })

  it('any other Coinbase merchant, and lookalike names, are refused before any provider or order work', async () => {
    for (const name of ['Porkbun,LLC', 'venice.ai', 'Venice.ai Inc', 'Venice AI', 'Vеnice.ai', 'Unknown merchant']) {
      w.merchant = name
      const calls = w.providerCalls
      const q = await quote({ paymentLink: V3_LINK })
      expect([q.status, q.body.code], name).toEqual([400, 'LINK_NOT_SUPPORTED'])
      expect(q.body.message).toBe('XMR Beta supports OpenRouter and Venice payment links only.')
      const o = await order({ paymentLink: V3_LINK, refundAddress: REFUND, quoteId: 'xq_000000000000000000000000', acceptedXmrAmount: '0.1', acceptedProvider: 'wagyu' })
      expect([o.status, o.body.code], name).toEqual([400, 'LINK_NOT_SUPPORTED'])
      expect(w.providerCalls, name).toBe(calls)
    }
    expect(w.intentsCreates).toHaveLength(0)
    expect(w.wagyuCreates).toHaveLength(0)
    expect(w.changenowCreates).toHaveLength(0)
  })

  it('a Venice link with too little life is refused with a Venice-specific message; the rule is the same 100 minutes', async () => {
    w.merchant = 'Venice.ai'
    w.linkLifeMs = 99 * 60_000
    const short = await quote({ paymentLink: V3_LINK })
    expect([short.status, short.body.code]).toEqual([422, 'LINK_EXPIRING'])
    expect(short.body.message).toBe('This payment link expires too soon for an XMR payment. Create a new payment link on Venice and try again.')
    w.linkLifeMs = 101 * 60_000
    expect((await quote({ paymentLink: V3_LINK })).status).toBe(200)
    // OpenRouter wording unchanged.
    w.merchant = 'OpenRouter, Inc'
    w.linkLifeMs = 99 * 60_000
    expect((await quote({ paymentLink: LINK })).body.message).toBe('This payment link expires too soon for an XMR payment. Create a new payment link on OpenRouter and try again.')
  })

  it('Venice amounts: the same minimum and maximum apply; only the wording differs', async () => {
    w.merchant = 'Venice.ai'
    w.linkAmount = '29.99'
    const small = await quote({ paymentLink: V3_LINK })
    expect(small.body).toMatchObject({ code: 'AMOUNT_TOO_SMALL', minUsd: '30.00', message: 'The minimum XMR Beta payment is $30.00.' })
    w.linkAmount = '30.00'
    expect((await quote({ paymentLink: V3_LINK })).status).toBe(200)
    w.linkAmount = '1153.85'
    expect((await quote({ paymentLink: V3_LINK })).body.code).toBe('AMOUNT_TOO_LARGE')
    w.merchant = 'OpenRouter, Inc'
    w.linkAmount = '29.99'
    expect((await quote({ paymentLink: LINK })).body.message).toBe('The minimum XMR Beta purchase is $30.00 of credits.')
  })

  it('a Rozo order re-read under another app id is still refused (app id check unchanged)', async () => {
    w.merchant = 'Venice.ai'
    const q = await quote({ paymentLink: V3_LINK })
    expect(q.status).toBe(200)
    const realSet = w.rows.set.bind(w.rows)
    w.rows.set = ((k: string, v: any) => realSet(k, { ...v, appId: 'merchant_other' })) as any
    const o = await order({ paymentLink: V3_LINK, refundAddress: REFUND, quoteId: q.body.quoteId, acceptedXmrAmount: q.body.xmrAmount, acceptedProvider: q.body.provider })
    expect([o.status, o.body.code]).toEqual([502, 'ROZO_ORDER_FAILED'])
    expect(w.wagyuCreates).toHaveLength(0)
  })
})

describe('optional refund address', () => {
  const orderNoRefund = async (extra: Record<string, unknown> = {}) => {
    const qq = await quote({ paymentLink: LINK })
    if (qq.status !== 200) return qq
    return order({ paymentLink: LINK, quoteId: qq.body.quoteId, acceptedXmrAmount: qq.body.xmrAmount, acceptedProvider: qq.body.provider, ...extra })
  }

  it('omitted: routed to Wagyu (verified to accept it), no refundAddress sent, flag + provider swap id returned', async () => {
    for (const omitted of [{}, { refundAddress: null }, { refundAddress: '   ' }]) {
      resetWorld()
      env = makeEnv()
      const o = await orderNoRefund(omitted)
      expect(o.status, JSON.stringify(o.body)).toBe(200)
      expect(o.body).toMatchObject({ provider: 'wagyu', refundAddressProvided: false, providerSwapId: 'wg_1' })
      expect('refundAddress' in w.wagyuCreates[0]).toBe(false) // never a substitute address
      const s = await status(o.body.orderId)
      expect(s.body).toMatchObject({ refundAddressProvided: false, providerSwapId: 'wg_1' })
    }
  })

  it('given: validated and sent as before; flag true; the provider swap id is shown too', async () => {
    const o = await quotedOrder()
    expect(o.body).toMatchObject({ refundAddressProvided: true, providerSwapId: 'wg_1' })
    expect(w.wagyuCreates[0].refundAddress).toBe(REFUND)
    const bad = await order({ paymentLink: LINK, refundAddress: 'not-monero' })
    expect(bad.body.code).toBe('INVALID_REFUND_ADDRESS')
  })
})

describe('provider swap id on every order (founder 2026-12-09)', () => {
  it('Wagyu: created, reused and status all carry providerSwapId; never the session credential', async () => {
    const o = await quotedOrder()
    expect(o.body).toMatchObject({ reused: false, providerSwapId: 'wg_1', refundAddressProvided: true })
    const again = await order({ paymentLink: LINK, refundAddress: REFUND })
    expect(again.body).toMatchObject({ reused: true, providerSwapId: 'wg_1' })
    const s = await status(o.body.orderId)
    expect(s.body).toMatchObject({ providerSwapId: 'wg_1', refundAddressProvided: true })
    for (const b of [o.body, again.body, s.body]) expect(JSON.stringify(b)).not.toContain('0123456789abcdef0123')
  })

  it('ChangeNOW: the exchange id is shown the same way', async () => {
    w.wagyuDown = true
    w.changenowLossBps = { 8453: 100, 42161: 150 }
    const o = await quotedOrder()
    expect(o.body).toMatchObject({ provider: 'changenow', providerSwapId: 'cn1abcdef' })
    expect((await status(o.body.orderId)).body.providerSwapId).toBe('cn1abcdef')
  })

  it('no provider order (create failed or unknown): no providerSwapId', async () => {
    w.wagyuCreate = 'http400'
    const o = await quotedOrder()
    expect(o.body.providerSwapId).toBeUndefined()
    const rec = await readLinkRecord(env, PL)
    const s = await status(rec.attempts[0].orderId)
    expect(s.body.state).toBe('failed')
    expect(s.body.providerSwapId).toBeUndefined()
  })

  it('omitted while the quote chose ChangeNOW: re-quoted on Wagyu only (QUOTE_CHANGED), ChangeNOW never called', async () => {
    w.wagyuLossBps = { 8453: 150, 42161: 160 }
    w.changenowLossBps = { 8453: 50, 42161: 60 }
    const qq = await quote({ paymentLink: LINK })
    expect(qq.body.provider).toBe('changenow')
    const o = await order({ paymentLink: LINK, quoteId: qq.body.quoteId, acceptedXmrAmount: qq.body.xmrAmount, acceptedProvider: 'changenow' })
    expect(o.status).toBe(409)
    expect(o.body.code).toBe('QUOTE_CHANGED')
    expect(o.body.quote.provider).toBe('wagyu')
    // Confirming the Wagyu quote (still without a refund address) goes through.
    const again = await order({ paymentLink: LINK, quoteId: o.body.quote.quoteId, acceptedXmrAmount: o.body.quote.xmrAmount, acceptedProvider: 'wagyu' })
    expect(again.status, JSON.stringify(again.body)).toBe(200)
    expect(w.changenowCreates).toHaveLength(0)
  })

  it('omitted with Wagyu unavailable: NO_ROUTE, nothing created (refund address stays effectively required there)', async () => {
    w.changenowLossBps = { 8453: 50, 42161: 60 }
    const qq = await quote({ paymentLink: LINK }) // ChangeNOW alone (Wagyu still up here)
    w.wagyuDown = true
    const o = await order({ paymentLink: LINK, quoteId: qq.body.quoteId, acceptedXmrAmount: qq.body.xmrAmount, acceptedProvider: qq.body.provider })
    expect([o.status, o.body.code]).toEqual([503, 'NO_ROUTE'])
    expect(w.changenowCreates).toHaveLength(0)
    expect(w.intentsCreates).toHaveLength(0)
  })

  it('createSwap never sends a no-refund create to a provider not proven to accept it', async () => {
    const spy = globalThis.fetch as unknown as ReturnType<typeof vi.fn>
    spy.mockClear()
    const r = await createSwap({ CHANGENOWAPI_KEY: 'k' }, { provider: 'changenow', chainId: 8453, xmrAtomic: 1n, toAddress: RECEIVE_BASE, refundAddress: null })
    expect(r).toEqual({ kind: 'rejected', status: 0, code: 'refund_address_required' })
    expect(spy).not.toHaveBeenCalled()
  })
})

// ── Internal test invoice on the XMR route (founder 2026-12-13) ─────────────
// The mainnet acceptance order is ONE 30.00 USD XMR order bound to an
// internal rozotest_ invoice: real XMR, real swap, real Rozo payout to the
// settlement wallet, and NO Coinbase call at any point. It settles as
// test_settled through the existing test-invoice branch of the webhook, after
// the same XMR receipt guard a real invoice passes.
describe('XMR acceptance test invoice (rozotest_, exactly 30.00 USD)', () => {
  const SECRET = 'xmr-test-link-secret'
  const WEBHOOK_SECRET = 'xmr-test-webhook-secret'

  async function hmac16(secret: string, msg: string): Promise<string> {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg))
    return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16)
  }
  /** Same format as scripts/mint-test-invoice.mjs; `centsText` may differ from the signed cents (leading zeros). */
  async function mint(cents: number, nonce = 'abcdef0123456789', secret = SECRET, centsText = String(cents)): Promise<string> {
    return `rozotest_${centsText}_${nonce}_${await hmac16(secret, `${cents}.${nonce}`)}`
  }
  function testEnv(extra: Record<string, unknown> = {}): Env {
    return makeEnv({ ROZO_TEST_LINK_SECRET: SECRET, XMR_BETA_ALLOW_TEST_LINKS: 'true', ROZO_WEBHOOK_SECRET: WEBHOOK_SECRET, ...extra })
  }
  function urlsCalled(): string[] {
    const spy = globalThis.fetch as unknown as ReturnType<typeof vi.fn>
    return spy.mock.calls.map(([input]) => (typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url))
  }
  function noMerchantSideCalls(): void {
    for (const u of urlsCalled()) {
      expect(u).not.toContain('agentapi.rozo.ai') // quote-invoice and pay-invoice
      expect(u).not.toContain('payments.coinbase.com')
    }
  }
  async function testOrder(id: string, e: Env) {
    const qq = await quote({ paymentLink: id }, e)
    if (qq.status !== 200) return { qq, oo: null }
    const oo = await order({
      paymentLink: id, refundAddress: REFUND, quoteId: qq.body.quoteId,
      acceptedXmrAmount: qq.body.xmrAmount, acceptedProvider: qq.body.provider,
    }, e)
    return { qq, oo }
  }
  async function signedWebhook(evt: unknown): Promise<Request> {
    const body = JSON.stringify(evt)
    const ts = Date.now().toString()
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${ts}.${body}`)))]
      .map((b) => b.toString(16).padStart(2, '0')).join('')
    return new Request('https://apiserver.mpprouter.dev/v1/services/rozo-agent-api/webhook', {
      method: 'POST',
      headers: { 'x-rozo-timestamp': ts, 'x-rozo-signature': `sha256=${sig}`, 'content-type': 'application/json' },
      body,
    })
  }
  /** Provider USDC arrived (amountReceived) and Rozo paid out to the settlement wallet. */
  async function payout(e: Env, id: string, amountReceived: string, eventId = 'xmr-test-e1') {
    const row = w.rows.get('rozo-1')
    row.status = 'payment_payout_completed'
    row.source = { ...row.source, amountReceived }
    const r = await handleRozoWebhook(await signedWebhook({
      event_id: eventId, type: 'payment_payout_completed',
      data: { id: 'rozo-1', orderId: id, appId: row.appId, source: { amount: amountReceived, chainId: '8453' }, destination: { amount: row.destination.amount } },
    }), e)
    return (await r.json()) as any
  }
  function record(e: Env, id: string): any {
    return JSON.parse((e.MPP_STORE as any).map.get(`invoice-fulfillment:${id}`))
  }

  it('happy path: quote, order and payout settle as test_settled with no Coinbase or agentapi call', async () => {
    const e = testEnv()
    const id = await mint(3000)
    const { qq, oo } = await testOrder(id, e)
    expect(qq.status).toBe(200)
    expect(qq.body).toMatchObject({ creditsUsd: '30.00' })
    expect(oo!.status).toBe(200)
    expect(oo!.body).toMatchObject({ ok: true, credits: '30.00', depositAddress: DEPOSIT, rozoPaymentId: 'rozo-1' })
    expect(w.linkLookups).toBe(0) // quote-invoice never asked about a test id
    // The ordinary order: this test id, the Coinbase app id, test mode, the
    // standard settlement destination (from config, never from the request).
    expect(w.intentsCreates).toHaveLength(1)
    const created = w.intentsCreates[0]
    expect(created).toMatchObject({ orderId: id, source: { chainId: '8453', tokenSymbol: 'USDC' } })
    expect(created.metadata).toMatchObject({ client: 'xmr-beta', testMode: true })
    const realEnv = makeEnv()
    resetWorld()
    const realOrder = await quotedOrder({}, realEnv)
    expect(realOrder.status).toBe(200)
    expect(created.destination.receiverAddress).toMatch(/^0x[0-9a-fA-F]{40}$/)
    expect(created.destination.receiverAddress).toBe(w.intentsCreates[0].destination.receiverAddress)
    // Restore the test world for the payout.
    resetWorld()
    installFetch()
    const e2 = testEnv()
    const id2 = await mint(3000, 'fedcba9876543210')
    expect((await testOrder(id2, e2)).oo!.status).toBe(200)
    expect(await xmrOriginOf(e2, id2, w.rows.get('rozo-1'))).toBe('xmr')
    ;(globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mockClear()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const res = await payout(e2, id2, '30.00')
    expect(res).toMatchObject({ ok: true, test_invoice: true, status: 'test_settled' })
    expect(record(e2, id2).status).toBe('test_settled')
    noMerchantSideCalls()
  })

  it('status endpoint: a settled test order reports test_settled (not credits_delivered) and releases the lock', async () => {
    const e = testEnv()
    const id = await mint(3000)
    const { oo } = await testOrder(id, e)
    expect(oo!.status).toBe(200)
    // Before settlement the status is not terminal and the lock is held.
    resetXmrStatusCache()
    w.rows.get('rozo-1').status = 'payment_payin_completed'
    const before = await status(oo!.body.orderId, e)
    expect(before.body.state).toBe('usdc_sent')
    expect((await readLinkRecord(e, id)).attempts.at(-1)!.state).toBe('active')
    vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(await payout(e, id, '30.00')).toMatchObject({ status: 'test_settled' })
    resetXmrStatusCache()
    const after = await status(oo!.body.orderId, e)
    expect(after.status).toBe(200)
    expect(after.body).toMatchObject({ ok: true, state: 'test_settled', rozo: { status: 'payment_payout_completed', amountReceived: '30.00' } })
    expect(after.body.message).toContain('No merchant invoice was paid')
    // Released exactly like a paid order.
    expect((await readLinkRecord(e, id)).attempts.at(-1)!.state).toBe('released')
    noMerchantSideCalls()
  })

  it('a held test order (receipt more than 3% short) is reported for review and keeps the lock', async () => {
    const e = testEnv()
    const id = await mint(3000)
    const { oo } = await testOrder(id, e)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await payout(e, id, '28.98')).toMatchObject({ status: 'order_binding_failed' })
    resetXmrStatusCache()
    const s = await status(oo!.body.orderId, e)
    expect(s.body.state).toBe('underpaid')
    expect((await readLinkRecord(e, id)).attempts.at(-1)!.state).toBe('active')
  })

  /** The atomic store, with every celo-retry queue write failing when `failRetry.on`. */
  function retryFailingStore(failRetry: { on: boolean }) {
    const inner = makeAtomicStoreMock()
    return {
      idFromName: (name: string) => inner.idFromName(name),
      get: (id: unknown) => {
        const stub = inner.get(id as any)
        return {
          fetch: async (req: Request) => {
            if (failRetry.on && new URL(req.url).pathname.endsWith('/commit')) {
              const body = (await req.clone().json().catch(() => null)) as any
              if (typeof body?.key === 'string' && body.key.startsWith('celo-retry:v1:')) throw new Error('store down')
            }
            return stub.fetch(req)
          },
        }
      },
    }
  }
  /** Payout event whose order cannot be checked yet (amountReceived missing). */
  async function unverifiablePayout(e: Env, id: string, eventId: string) {
    const row = w.rows.get('rozo-1')
    row.status = 'payment_payout_completed'
    row.source = { ...row.source, amountReceived: undefined }
    return handleRozoWebhook(await signedWebhook({
      event_id: eventId, type: 'payment_payout_completed',
      data: { id: 'rozo-1', orderId: id, appId: row.appId, source: { chainId: '8453' }, destination: { amount: row.destination.amount } },
    }), e)
  }

  it('unverifiable receipt, retry queued: 200, deferred and re-driven later, never settled meanwhile', async () => {
    const e = testEnv()
    const id = await mint(3000)
    expect((await testOrder(id, e)).oo!.status).toBe(200)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const r = await unverifiablePayout(e, id, 'xmr-test-defer-ok')
    expect(r.status).toBe(200)
    expect(await r.json()).toMatchObject({ ok: true, test_invoice: true, deferred: 'order_binding_unverified', celoQueued: true })
    expect(record(e, id).status).not.toBe('test_settled')
    expect(await casRead(e, `celo-retry:v1:${id}`).then((x) => x.value)).not.toBeNull()
    // The same event id is processed again (its dedup marker was dropped).
    expect(await payout(e, id, '30.00', 'xmr-test-defer-ok')).toMatchObject({ status: 'test_settled' })
    noMerchantSideCalls()
  })

  it('unverifiable receipt, retry queue write fails: 503 so Rozo resends, record not settled', async () => {
    const failRetry = { on: true }
    const e = testEnv({ ATOMIC_STORE: retryFailingStore(failRetry) })
    const id = await mint(3000)
    expect((await testOrder(id, e)).oo!.status).toBe(200)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await unverifiablePayout(e, id, 'xmr-test-defer-fail')
    expect(r.status).toBe(503)
    expect(await r.json()).toMatchObject({ ok: false, test_invoice: true, deferred: 'order_binding_unverified', retryQueueFailed: true })
    expect(record(e, id).status).not.toBe('test_settled')
    // The resend of the same event is accepted and settles once readable.
    failRetry.on = false
    expect(await payout(e, id, '30.00', 'xmr-test-defer-fail')).toMatchObject({ status: 'test_settled' })
    noMerchantSideCalls()
  })

  it('the same 3% receipt guard as a real XMR invoice: a 2.9% shortfall settles, 3.4% is held and never settles', async () => {
    const e = testEnv()
    const id = await mint(3000)
    expect((await testOrder(id, e)).oo!.status).toBe(200)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const held = await payout(e, id, '28.98') // more than 300 bps below 30.00
    expect(held).toMatchObject({ test_invoice: true, status: 'order_binding_failed' })
    expect(record(e, id).status).toBe('order_binding_failed')
    // A later event never re-opens it (terminal, like a real held invoice).
    expect(await payout(e, id, '30.00', 'xmr-test-e2')).toMatchObject({ alreadyTerminal: 'order_binding_failed' })
    expect(record(e, id).status).toBe('order_binding_failed')
    noMerchantSideCalls()

    resetWorld()
    installFetch()
    const e2 = testEnv()
    const id2 = await mint(3000, 'fedcba9876543210')
    expect((await testOrder(id2, e2)).oo!.status).toBe(200)
    expect(await payout(e2, id2, '29.13')).toMatchObject({ status: 'test_settled' }) // within 300 bps: covered
  })

  it('receipt guard on the test path equals the real guard for the same order and amounts', async () => {
    const e = testEnv()
    const id = await mint(3000)
    expect((await testOrder(id, e)).oo!.status).toBe(200)
    const row = w.rows.get('rozo-1')
    for (const [recv, held] of [['30.00', false], ['29.10', false], ['29.09', true]] as const) {
      const r = await xmrReceiptGuard(e, id, { ...row, source: { ...row.source, amountReceived: recv } }, 30_000_000n)
      expect(r !== null, recv).toBe(held)
    }
  })

  it('gate off (XMR_BETA_ALLOW_TEST_LINKS not "true"): refused before any network call', async () => {
    const id = await mint(3000)
    for (const v of [undefined, 'false', 'TRUE', '1']) {
      const fetchSpy = globalThis.fetch as unknown as ReturnType<typeof vi.fn>
      fetchSpy.mockClear()
      const e = testEnv({ XMR_BETA_ALLOW_TEST_LINKS: v })
      const qq = await quote({ paymentLink: id }, e)
      expect(qq.status, String(v)).toBe(400)
      expect(qq.body.code).toBe('LINK_NOT_SUPPORTED')
      const oo = await order({ paymentLink: id, refundAddress: REFUND, quoteId: 'xq_x', acceptedXmrAmount: '1', acceptedProvider: 'wagyu' }, e)
      expect(oo.body.code).toBe('LINK_NOT_SUPPORTED')
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(w.intentsCreates).toHaveLength(0)
    }
  })

  it('missing secret or bad signature: refused, no order, no agentapi call', async () => {
    const good = await mint(3000)
    const cases: Array<[Env, string]> = [
      [testEnv({ ROZO_TEST_LINK_SECRET: undefined }), good],
      [testEnv({ ROZO_TEST_LINK_SECRET: '' }), good],
      [testEnv(), await mint(3000, 'abcdef0123456789', 'another-secret')],
      [testEnv(), good.slice(0, -1) + (good.endsWith('0') ? '1' : '0')],
    ]
    for (const [e, id] of cases) {
      const qq = await quote({ paymentLink: id }, e)
      expect(qq.status, id).toBe(400)
      expect(['INVALID_LINK', 'LINK_NOT_SUPPORTED', 'INVALID_INPUT']).toContain(qq.body.code)
    }
    expect(w.intentsCreates).toHaveLength(0)
    expect(urlsCalled().some((u) => u.includes('payments.coinbase.com'))).toBe(false)
  })

  it('amount bounds: only exactly 3000 cents; 2999, 3001, 2000, 1 and a leading-zero 3000 are refused', async () => {
    const e = testEnv()
    for (const [cents, text] of [[2999, '2999'], [3001, '3001'], [2000, '2000'], [1, '1'], [3000, '03000']] as const) {
      const id = await mint(cents, 'abcdef0123456789', SECRET, text)
      const qq = await quote({ paymentLink: id }, e)
      expect(qq.status, text).toBe(400)
      expect(qq.body.code).toBe('INVALID_LINK')
      const oo = await order({ paymentLink: id, refundAddress: REFUND, quoteId: 'xq_x', acceptedXmrAmount: '1', acceptedProvider: 'wagyu' }, e)
      expect(oo.body.code).toBe('INVALID_LINK')
    }
    expect(w.intentsCreates).toHaveLength(0)
    expect(w.linkLookups).toBe(0)
  })

  it('non-XMR paths keep the $20 ceiling: a 30.00 or 20.01 test id is refused at create-invoice; 20.00 still works', async () => {
    // No browser fee here, so the 20.00 create needs no quote receipt.
    const e = testEnv({ CHECKOUT_WEB_FEE_BPS: undefined })
    for (const cents of [3000, 2001]) {
      const r = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { payment_id: await mint(cents) }), e)
      expect(r.status, String(cents)).toBe(400)
      expect(((await r.json()) as any).code).toBe('INVALID_INPUT')
    }
    expect(w.intentsCreates).toHaveLength(0)
    const ok = await handleCreateInvoice(post('/v1/services/rozo-agent-api/create-invoice', { payment_id: await mint(2000) }), e)
    expect(ok.status).toBe(200)
    expect(w.intentsCreates).toHaveLength(1)
  })

  it('a real Coinbase link is unchanged with the gate on (agentapi lookup as before)', async () => {
    const e = testEnv()
    const o = await quotedOrder({}, e)
    expect(o.status).toBe(200)
    expect(o.body).toMatchObject({ credits: '50.00', rozoPaymentId: 'rozo-1' })
    expect(w.linkLookups).toBe(2)
    expect(w.intentsCreates[0].orderId).toBe(PL)
    expect(w.intentsCreates[0].metadata.testMode).toBeUndefined()
  })

  it('the open-order watch never reads Coinbase for a test invoice (it still does for a real link)', async () => {
    const e = testEnv()
    const id = await mint(3000)
    expect((await testOrder(id, e)).oo!.status).toBe(200)
    const coinbaseSettled = vi.fn(async () => false)
    const deps = { readSwap: async () => null, fulfillmentStatus: async () => null, coinbaseSettled }
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await sweepXmrOpenOrders(e, Date.now() + 3_600_000, deps)
    expect(coinbaseSettled).not.toHaveBeenCalled()

    resetWorld()
    installFetch()
    const real = makeEnv()
    expect((await quotedOrder({}, real)).status).toBe(200)
    await sweepXmrOpenOrders(real, Date.now() + 3_600_000, deps)
    expect(coinbaseSettled).toHaveBeenCalledWith(PL)
  })
})
