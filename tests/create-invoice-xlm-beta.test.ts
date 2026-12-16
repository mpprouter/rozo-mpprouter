/**
 * Native Stellar XLM (chain 1500), hidden Beta behind ?beta=xlm.
 *
 * Design: ainative docs/design/20261108-xlm-beta-openrouter.zh.md section 2(b)
 * and 20261215-stellar-xlm-chat-payin.zh.md section 7.3 (founder 2026-12-15:
 * 500 USD per order, ?beta=xlm only, merchant_openrouter only).
 *
 * XLM opens only when NATIVE_SOURCES_BETA lists XLM@1500 AND the request
 * carries ?beta=xlm; never through NATIVE_SOURCES, never by the rozotest_
 * all-native set. An XLM order is handed out only with payable instructions
 * (G address + amount + memo, or a ready memo-free dedicated address), never
 * with the contract pay-in intent.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  handleCreateInvoice,
  nativeRequoteEligible,
  xlmPayInstructions,
  xlmPayableBlock,
  xlmReceiveFields,
  xlmSep7Uri,
} from '../src/routes/create-invoice'
import { classifyCreateFailure } from '../src/routes/create-failure-alert'
import { handleQuoteInvoice } from '../src/routes/pay-invoice-admin'
import {
  ALL_NATIVE_SOURCES,
  BETA_NATIVE_SOURCES,
  PUBLIC_BETA_NATIVE_SOURCES,
  STABLE_SOURCES,
  XLM_MAX_USD,
  isNativeSymbol,
  isStellarXlm,
  nativeMaxUsdFor,
  nativeMinUsd,
  orderCapUsdFor,
  parseBetaNativeSources,
  parseNativeSources,
  signTestPaymentId,
  sourceMeta,
  supportedSources,
  withBetaSources,
  withoutOpenRouterOnlySources,
} from '../src/routes/native-sources'
import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'

const SECRET = 'test-link-secret'
const SESSION_ID = 'paymentSession_xlm_test'
const PROD_NATIVE = 'ETH@8453,ETH@1,BNB@56,SOL@900,ETH@42161,POL@137'
const PROD_BETA = 'ZEC@9133,BTC@9000,LTC@9001,DOGE@9003,BCH@9004'
// Randomly generated test key (valid StrKey checksum), not a company address.
const HUB = 'GAONTG6GYJ743LTPD5ZF5X2THAQQRVQ36RGN7H3LHD5RDRGGJN3DH7CK'
const MEMO = 'rz0123456789ABCDEFGHJKMN'
const XLM = { chainId: '1500', tokenSymbol: 'XLM' }

function makeKvStub() {
  const store = new Map<string, string>()
  return {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
  }
}

function makeEnv(extra: Record<string, string> = {}): Env {
  return {
    PAYINVOICE_ADMIN_SECRET: 'test-admin-secret',
    ROZO_INTENTS_API_KEY: 'test-key',
    ATOMIC_STORE: makeAtomicStoreMock(),
    ROZO_TEST_LINK_SECRET: SECRET,
    MPP_STORE: makeKvStub(),
    NATIVE_SOURCES: PROD_NATIVE,
    NATIVE_SOURCES_BETA: `${PROD_BETA},XLM@1500`,
    ...extra,
  } as unknown as Env
}

let createdIntent: any = null
let createCalls = 0
let quoteAmount = '10.5'
let merchantName = 'OpenRouter, Inc'
/** Source block the intents create answer carries. */
let createdSource: Record<string, unknown> = {}
/** Rows by orderId (slot) for GET /payments/order/<app>/<orderId>; by id for GET /payments/<id>. */
let ordersBySlot: Record<string, any> = {}
/** Answer of the intents create instead of 200 (the XLM refusal tests). */
let createFailure: (() => Response) | null = null
let checkoutCalls = 0
let txMatchCalls = 0

const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString()

beforeEach(() => {
  createdIntent = null
  createCalls = 0
  quoteAmount = '10.5'
  merchantName = 'OpenRouter, Inc'
  createdSource = { chainId: '1500', tokenSymbol: 'XLM', amount: '90.1234567', receiverAddress: HUB, receiverMemo: MEMO }
  ordersBySlot = {}
  createFailure = null
  checkoutCalls = 0
  txMatchCalls = 0
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (u.includes('payments.coinbase.com/next-api/')) {
      return new Response(JSON.stringify({
        paymentSessionId: SESSION_ID,
        status: 'PAYMENT_SESSION_STATUS_CREATED',
        amount: quoteAmount,
        asset: 'usdc',
        expiresAt: inMinutes(24 * 60),
        customerDisplay: { merchantName },
        target: {
          paymentTargetWallet: {
            address: '0x4C3f2E391498e2590bd327a7A1CAA68Dd42c4647',
            network: 'PAYMENT_TARGET_NETWORK_BASE',
          },
        },
      }), { status: 200 })
    }
    if (u.includes('/quote-invoice')) {
      return new Response(JSON.stringify({
        invoice: { amount: quoteAmount },
        merchant: merchantName,
        linkId: SESSION_ID,
      }), { status: 200 })
    }
    if (u.includes('tx-match')) {
      txMatchCalls++
      return new Response('{}', { status: 500 })
    }
    if (u.includes('/payments/order/')) {
      const slot = decodeURIComponent(u.split('/').pop() ?? '')
      const row = ordersBySlot[slot]
      return row
        ? new Response(JSON.stringify(row), { status: 200 })
        : new Response('{"error":{"code":"paymentNotFound","message":"Payment not found"}}', { status: 404 })
    }
    if (u.includes('/checkout') && init?.method === 'POST') {
      checkoutCalls++
      return new Response('{"error":{"code":"unsupported","message":"no"}}', { status: 400 })
    }
    if (u.includes('/payment-api') && init?.method !== 'POST') {
      const id = decodeURIComponent(u.split('/').pop() ?? '')
      const row = Object.values(ordersBySlot).find((r: any) => r?.id === id)
      if (row) return new Response(JSON.stringify(row), { status: 200 })
    }
    if (u.includes('/payment-api') && init?.method === 'POST') {
      createCalls++
      createdIntent = JSON.parse(String(init?.body ?? '{}'))
      if (createFailure) return createFailure()
      return new Response(JSON.stringify({
        id: 'rozo-pay-xlm',
        paymentLink: 'https://pay.rozo.ai/x',
        expiresAt: '2999-01-01T01:00:00.000Z',
        quoteExpiresAt: '2999-01-01T01:00:00.000Z',
        source: createdSource,
      }), { status: 200 })
    }
    if (u.includes('/payment-api')) return new Response(JSON.stringify({ status: 'payment_unpaid' }), { status: 200 })
    return new Response('{}', { status: 200 })
  }) as typeof fetch)
})

afterEach(() => vi.restoreAllMocks())

async function post(
  handler: (r: Request, e: Env) => Promise<Response>,
  body: Record<string, unknown>,
  { env = makeEnv(), query = '' }: { env?: Env; query?: string } = {},
) {
  const res = await handler(
    new Request(`https://mpp.test/x${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env,
  )
  return { status: res.status, json: (await res.json()) as any }
}

describe('XLM source table', () => {
  it('is a beta coin: never GA, never Public Beta, never in the rozotest_ all-native set', () => {
    expect(BETA_NATIVE_SOURCES.has('XLM@1500')).toBe(true)
    expect(PUBLIC_BETA_NATIVE_SOURCES.has('XLM@1500')).toBe(false)
    expect(ALL_NATIVE_SOURCES.has('XLM@1500')).toBe(false)
    expect(parseNativeSources(`${PROD_NATIVE},XLM@1500`).has('XLM@1500')).toBe(false)
  })

  it('is absent by default: Stellar lists USDC only', () => {
    const base = parseNativeSources(PROD_NATIVE)
    expect(supportedSources(STABLE_SOURCES, base)['1500']).toEqual(['USDC'])
    expect(supportedSources(STABLE_SOURCES, withBetaSources(base, PROD_BETA, 'https://x/q'))['1500']).toEqual(['USDC'])
  })

  it('is absent without ?beta=xlm even when NATIVE_SOURCES_BETA lists it', () => {
    const allowed = withBetaSources(parseNativeSources(PROD_NATIVE), `${PROD_BETA},XLM@1500`, 'https://x/q')
    expect(allowed.has('XLM@1500')).toBe(false)
    // Another beta param does not open it either.
    expect(withBetaSources(new Set(), 'XLM@1500', 'https://x/q?beta=zec').has('XLM@1500')).toBe(false)
  })

  it('is absent with ?beta=xlm when NATIVE_SOURCES_BETA does not list it', () => {
    expect(withBetaSources(new Set(), PROD_BETA, 'https://x/q?beta=xlm').has('XLM@1500')).toBe(false)
    expect(withBetaSources(new Set(), '', 'https://x/q?beta=xlm').has('XLM@1500')).toBe(false)
  })

  it('is present only with both the listing and ?beta=xlm', () => {
    expect(parseBetaNativeSources('xlm@1500').has('XLM@1500')).toBe(true)
    const allowed = withBetaSources(parseNativeSources(PROD_NATIVE), `${PROD_BETA},XLM@1500`, 'https://x/q?beta=xlm')
    expect(allowed.has('XLM@1500')).toBe(true)
    expect(supportedSources(STABLE_SOURCES, allowed)['1500']).toEqual(['USDC', 'XLM'])
  })

  it('caps callerPays at 500 USD, lowered (never raised) by NATIVE_MAX_USD; min 0.1 mirrors intents', () => {
    expect(XLM_MAX_USD).toBe(500)
    expect(nativeMaxUsdFor('1500', undefined)).toBe(500)
    expect(nativeMaxUsdFor('1500', '13500')).toBe(500)
    expect(nativeMaxUsdFor('1500', '100')).toBe(100)
    expect(orderCapUsdFor('1500', 'XLM')).toBe(500)
    // Stellar USDC is not touched.
    expect(orderCapUsdFor('1500', 'USDC')).toBe(3500)
    expect(nativeMinUsd(new Set(['XLM@1500']))).toEqual({ '1500': { XLM: 0.1 } })
  })

  it('only XLM on 1500 is native; Stellar USDC stays a stablecoin', () => {
    expect(isNativeSymbol('1500', 'XLM')).toBe(true)
    expect(isNativeSymbol('1500', 'USDC')).toBe(false)
    expect(isStellarXlm('1500', 'xlm')).toBe(true)
    expect(isStellarXlm('1500', 'USDC')).toBe(false)
    expect(isStellarXlm('8453', 'XLM')).toBe(false)
  })

  it('sourceMeta: beta, shared hub (not single use), memo per order', () => {
    expect(sourceMeta(new Set(['XLM@1500']))['XLM@1500']).toEqual({
      refund_address_required: false,
      beta: true,
      address_single_use: false,
      memo_per_order: true,
    })
  })

  it('is dropped for a non-OpenRouter quote', () => {
    expect(withoutOpenRouterOnlySources(new Set(['XLM@1500', 'ETH@8453'])).has('XLM@1500')).toBe(false)
  })

  it('is never re-quoted in place (same as before: XLM keeps its own order)', () => {
    const row = {
      status: 'payment_unpaid',
      source: { chainId: '1500', tokenSymbol: 'XLM', amount: '1', receiverAddress: HUB, receiverMemo: MEMO },
      quoteExpiresAt: '2000-01-01T00:00:00.000Z',
    }
    expect(nativeRequoteEligible(row)).toBe(false)
  })
})

describe('XLM payable instructions', () => {
  const row = (source: Record<string, unknown>) => ({ id: 'p1', source: { chainId: '1500', tokenSymbol: 'XLM', ...source } })

  it('hub + memo is payable, with a MEMO_TEXT SEP-7 uri', () => {
    const p = xlmPayInstructions(row({ amount: '12.5', receiverAddress: HUB, receiverMemo: MEMO }))
    expect(p).toEqual({ mode: 'hub_memo', receiverAddress: HUB, receiverMemo: MEMO, memoType: 'MEMO_TEXT', amount: '12.5' })
    expect(xlmSep7Uri(p!)).toBe(`web+stellar:pay?destination=${HUB}&amount=12.5&memo=${MEMO}&memo_type=MEMO_TEXT`)
  })

  it('a ready memo-free dedicated address is payable, with no memo params', () => {
    const p = xlmPayInstructions(row({
      amount: '12.5', receiverAddress: HUB, receiverMemo: null,
      stellarPayin: { mode: 'dedicated_address', status: 'ready', expiresAt: null },
    }))
    expect(p?.mode).toBe('dedicated_address')
    expect(p?.receiverMemo).toBeNull()
    expect(xlmSep7Uri(p!)).toBe(`web+stellar:pay?destination=${HUB}&amount=12.5`)
  })

  it('is missing without a memo and without a ready dedicated address', () => {
    expect(xlmPayInstructions(row({ amount: '12.5', receiverAddress: HUB, receiverMemo: null }))).toBeNull()
    expect(xlmPayInstructions(row({ amount: '12.5', receiverAddress: HUB, receiverMemo: '' }))).toBeNull()
    expect(xlmPayInstructions(row({
      amount: '12.5', receiverAddress: HUB, receiverMemo: null,
      stellarPayin: { mode: 'dedicated_address', status: 'pending' },
    }))).toBeNull()
  })

  it('is missing with a bad address, a bad amount or an oversized memo', () => {
    expect(xlmPayInstructions(row({ amount: '12.5', receiverAddress: '', receiverMemo: MEMO }))).toBeNull()
    expect(xlmPayInstructions(row({ amount: '12.5', receiverAddress: '0xabc', receiverMemo: MEMO }))).toBeNull()
    expect(xlmPayInstructions(row({ amount: '0', receiverAddress: HUB, receiverMemo: MEMO }))).toBeNull()
    expect(xlmPayInstructions(row({ amount: '1.12345678', receiverAddress: HUB, receiverMemo: MEMO }))).toBeNull()
    expect(xlmPayInstructions(row({ amount: '12.5', receiverAddress: HUB, receiverMemo: 'x'.repeat(29) }))).toBeNull()
  })

  it('xlmPayableBlock only refuses XLM rows; xlmReceiveFields only fills XLM rows', async () => {
    const bad = row({ amount: '12.5', receiverAddress: HUB, receiverMemo: null })
    const res = xlmPayableBlock(bad, { chainId: '1500', tokenSymbol: 'XLM' })
    expect(res?.status).toBe(502)
    expect(((await res!.json()) as any).code).toBe('XLM_PAY_INSTRUCTIONS_MISSING')
    expect(xlmPayableBlock(bad, { chainId: '1500', tokenSymbol: 'USDC' })).toBeNull()
    expect(xlmReceiveFields({ source: { chainId: '1500', tokenSymbol: 'USDC', receiverAddress: HUB, receiverMemo: '12345678', amount: '1' } })).toEqual({})
  })
})

describe('quote-invoice with XLM', () => {
  it('hides XLM without ?beta=xlm', async () => {
    const { status, json } = await post(handleQuoteInvoice as any, { payment_id: SESSION_ID })
    expect(status).toBe(200)
    expect(json.supportedSources['1500']).toEqual(['USDC'])
    expect(json.sourceMeta['XLM@1500']).toBeUndefined()
  })

  it('shows XLM with ?beta=xlm and the listing, max 500', async () => {
    const { status, json } = await post(handleQuoteInvoice as any, { payment_id: SESSION_ID }, { query: '?beta=xlm' })
    expect(status).toBe(200)
    expect(json.supportedSources['1500']).toEqual(['USDC', 'XLM'])
    expect(json.sourceMeta['XLM@1500']).toMatchObject({ beta: true, memo_per_order: true })
    expect(json.nativeMaxUsd['1500']).toEqual({ XLM: 500 })
  })

  it('hides XLM with ?beta=xlm when the code-deploy listing (without XLM) is in place', async () => {
    const { json } = await post(handleQuoteInvoice as any, { payment_id: SESSION_ID }, {
      env: makeEnv({ NATIVE_SOURCES_BETA: PROD_BETA }), query: '?beta=xlm',
    })
    expect(json.supportedSources['1500']).toEqual(['USDC'])
  })

  it('hides XLM for a non-OpenRouter merchant even with ?beta=xlm', async () => {
    merchantName = 'Venice AI'
    const { json } = await post(handleQuoteInvoice as any, { payment_id: SESSION_ID }, { query: '?beta=xlm' })
    expect(json.supportedSources['1500']).toEqual(['USDC'])
  })

  it('a rozotest_ quote does not auto-open XLM (only with ?beta=xlm)', async () => {
    const id = await signTestPaymentId(SECRET, 100, 'xlmquote1')
    const plain = await post(handleQuoteInvoice as any, { payment_id: id })
    expect(plain.json.supportedSources['900']).toContain('SOL')
    expect(plain.json.supportedSources['1500']).toEqual(['USDC'])
    const beta = await post(handleQuoteInvoice as any, { payment_id: id }, { query: '?beta=xlm' })
    expect(beta.json.supportedSources['1500']).toEqual(['USDC', 'XLM'])
  })
})

describe('create-invoice with XLM', () => {
  it('rejects XLM without ?beta=xlm as UNSUPPORTED_SOURCE, before any create', async () => {
    const { status, json } = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: XLM })
    expect(status).toBe(400)
    expect(json.code).toBe('UNSUPPORTED_SOURCE')
    expect(json.supported_sources['1500']).toEqual(['USDC'])
    expect(createCalls).toBe(0)
  })

  it('rejects XLM with ?beta=xlm when NATIVE_SOURCES_BETA does not list it', async () => {
    const { status, json } = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: XLM }, {
      env: makeEnv({ NATIVE_SOURCES_BETA: PROD_BETA }), query: '?beta=xlm',
    })
    expect(status).toBe(400)
    expect(json.code).toBe('UNSUPPORTED_SOURCE')
    expect(createCalls).toBe(0)
  })

  it('rejects a rozotest_ XLM order without ?beta=xlm', async () => {
    const id = await signTestPaymentId(SECRET, 100, 'xlmcreate1')
    const { status, json } = await post(handleCreateInvoice, { payment_id: id, source: XLM })
    expect(status).toBe(400)
    expect(json.code).toBe('UNSUPPORTED_SOURCE')
    expect(createCalls).toBe(0)
  })

  it('creates an exactOut order and returns address, memo, memo type and SEP-7 uri', async () => {
    const { status, json } = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: XLM }, { query: '?beta=xlm' })
    expect(status).toBe(200)
    expect(createdIntent.type).toBe('exactOut')
    expect(createdIntent.source).toEqual({ chainId: '1500', tokenSymbol: 'XLM' })
    expect(createdIntent.intent).toBeUndefined()
    expect(json.nativeAmount).toBe('90.1234567')
    expect(json.quoteExpiresAt).toBe('2999-01-01T01:00:00.000Z')
    expect(json.source).toMatchObject({
      chainId: '1500',
      tokenSymbol: 'XLM',
      receiverAddress: HUB,
      receiverMemo: MEMO,
      memoType: 'MEMO_TEXT',
      memoRequired: true,
      payinMode: 'hub_memo',
      paymentUri: `web+stellar:pay?destination=${HUB}&amount=90.1234567&memo=${MEMO}&memo_type=MEMO_TEXT`,
    })
  })

  it.each([
    ['500.01', 400],
    ['600', 400],
    ['500', 200],
  ])('500 USD cap on callerPays: %s -> %i', async (amount, expected) => {
    quoteAmount = amount
    const { status, json } = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: XLM }, { query: '?beta=xlm' })
    expect(status).toBe(expected)
    if (expected === 400) {
      expect(json.code).toBe('UNSUPPORTED_SOURCE')
      expect(json.message).toContain('$500')
      expect(createCalls).toBe(0)
    } else {
      expect(Number(json.callerPays)).toBeLessThanOrEqual(500)
    }
  })

  it('refuses a non-OpenRouter invoice', async () => {
    merchantName = 'Venice AI'
    const { status, json } = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: XLM }, { query: '?beta=xlm' })
    expect(status).toBe(400)
    expect(json.code).toBe('UNSUPPORTED_SOURCE')
    expect(createCalls).toBe(0)
  })

  it('rejects XLM with the stellar_payin_contracts intent', async () => {
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: SESSION_ID, source: XLM, intent: 'stellar_payin_contracts',
    }, { query: '?beta=xlm' })
    expect(status).toBe(400)
    expect(json.code).toBe('INVALID_INTENT')
    expect(createCalls).toBe(0)
  })

  it('an XLM order without memo and without a dedicated address is an error, not a 200', async () => {
    createdSource = { chainId: '1500', tokenSymbol: 'XLM', amount: '90.1234567', receiverAddress: HUB, receiverMemo: null }
    const { status, json } = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: XLM }, { query: '?beta=xlm' })
    expect(status).toBe(502)
    expect(json.ok).toBe(false)
    expect(json.code).toBe('XLM_PAY_INSTRUCTIONS_MISSING')
    expect(json.source).toBeUndefined()
  })

  it('an XLM order with a ready memo-free dedicated address is payable', async () => {
    createdSource = {
      chainId: '1500', tokenSymbol: 'XLM', amount: '90.1234567', receiverAddress: HUB, receiverMemo: null,
      stellarPayin: { mode: 'dedicated_address', status: 'ready', expiresAt: null },
    }
    const { status, json } = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: XLM }, { query: '?beta=xlm' })
    expect(status).toBe(200)
    expect(json.source).toMatchObject({ payinMode: 'dedicated_address', receiverMemo: null, memoRequired: false })
    expect(json.source.paymentUri).toBe(`web+stellar:pay?destination=${HUB}&amount=90.1234567`)
  })

  it('Stellar USDC with the contract intent still works (unchanged)', async () => {
    createdSource = { chainId: '1500', tokenSymbol: 'USDC', amount: '10.6', receiverAddress: HUB, receiverMemo: '12345678' }
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: SESSION_ID, source: { chainId: '1500', tokenSymbol: 'USDC' }, intent: 'stellar_payin_contracts',
    })
    expect(status).toBe(200)
    expect(createdIntent.intent).toBe('stellar_payin_contracts')
    expect(json.source.receiverMemo).toBeUndefined()
  })
})

// ── Refused XLM creates ─────────────────────────────────────────────────────

describe('a refused XLM create', () => {
  const LIMIT = "XLM payins have reached today's limit; pay with USDC"
  const DOWN = 'XLM payins are temporarily unavailable; pay with USDC'
  const paused = (message: string, code = 'nativePayinPaused', status = 503) => () =>
    new Response(JSON.stringify({ error: { code, message } }), { status })
  /** The intents create fails and leaves `row` (or nothing) on the slot. */
  const failLeaving = (res: () => Response, row: any) => {
    createFailure = () => {
      if (row) ordersBySlot[createdIntent.orderId] = row
      return res()
    }
  }
  const unpublished = { receiverAddress: null, receiverMemo: null }
  const create = (source: any = XLM) => post(handleCreateInvoice, { payment_id: SESSION_ID, source }, { query: '?beta=xlm' })

  it.each([
    [LIMIT, 'XLM_LIMIT_REACHED'],
    ["native payins have reached today's limit; pay with USDC/USDT", 'XLM_LIMIT_REACHED'],
    ['XLM payins are temporarily at capacity; try again shortly or pay with USDC/USDT', 'XLM_LIMIT_REACHED'],
    [DOWN, 'XLM_UNAVAILABLE'],
    ['XLM payins are paused: price history unavailable', 'XLM_UNAVAILABLE'],
  ])('%s, order gone -> 400 %s', async (message, code) => {
    failLeaving(paused(message), null)
    const { status, json } = await create()
    expect(status).toBe(400)
    expect(json.code).toBe(code)
    expect(json.message).toContain('No order was created. Pay with USDC on Stellar')
    expect(json.message).not.toMatch(/today/i)
    expect(json.error).toBe(json.message)
    expect(json.hint).toBeUndefined()
    expect(classifyCreateFailure(status, json).alert).toBe(false)
    expect(createCalls).toBe(1)
  })

  it('an order closed without ever getting instructions counts as not created', async () => {
    failLeaving(paused(DOWN), xlmRow({ status: 'payment_bounced' }, unpublished))
    expect(await create()).toMatchObject({ status: 400, json: { code: 'XLM_UNAVAILABLE' } })
  })

  it.each([
    ['still unpaid without instructions (may yet be published)', () => xlmRow({}, unpublished)],
    ['published', () => xlmRow()],
    ['closed but it had instructions', () => xlmRow({ status: 'payment_bounced' })],
  ])('an order left %s keeps the unknown outcome', async (_name, row) => {
    for (const message of [LIMIT, DOWN]) {
      ordersBySlot = {}
      failLeaving(paused(message), row())
      const { status, json } = await create()
      expect(status).toBe(502)
      expect(json).toMatchObject({ code: 'INTENTS_API_FAILED', stage: 'create_http_error', upstream_status: 503 })
    }
  })

  it('a failed read after the refusal keeps the unknown outcome', async () => {
    const real = vi.mocked(globalThis.fetch).getMockImplementation()!
    vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) =>
      createCalls > 0 && String(input?.url ?? input).includes('/payments/order/')
        ? new Response('upstream error', { status: 500 })
        : real(input, init)) as typeof fetch)
    failLeaving(paused(LIMIT), null)
    expect(await create()).toMatchObject({ status: 502, json: { code: 'INTENTS_API_FAILED' } })
    expect(createCalls).toBe(1)
  })

  it.each([
    ['another code', paused(DOWN, 'internalError')],
    ['another status', paused(DOWN, 'nativePayinPaused', 500)],
    ['a non-JSON 503', () => new Response('<html>503</html>', { status: 503 })],
  ])('%s keeps the unknown outcome', async (_name, res) => {
    failLeaving(res, null)
    expect(await create()).toMatchObject({ status: 502, json: { code: 'INTENTS_API_FAILED' } })
  })

  it('never applies to another coin', async () => {
    failLeaving(paused(DOWN), null)
    expect(await create({ chainId: '1500', tokenSymbol: 'USDC' })).toMatchObject({ status: 502, json: { code: 'INTENTS_API_FAILED' } })
  })

  it('the same bill can be paid with Stellar USDC right after a refusal', async () => {
    failLeaving(paused(LIMIT), null)
    expect((await create()).status).toBe(400)
    createFailure = null
    createdSource = { chainId: '1500', tokenSymbol: 'USDC', amount: '10.6', receiverAddress: HUB, receiverMemo: '12345678' }
    const { status, json } = await create({ chainId: '1500', tokenSymbol: 'USDC' })
    expect(status).toBe(200)
    expect(json.source.tokenSymbol).toBe('USDC')
  })
})

// ── Existing orders for the same bill (one bill = one payable order) ────────

const FUTURE = '2999-01-01T00:00:00.000Z'
const PAST = '2000-01-01T00:00:00.000Z'
const USDC = { chainId: '1500', tokenSymbol: 'USDC' }
function xlmRow(over: Record<string, unknown> = {}, src: Record<string, unknown> = {}) {
  return {
    id: 'pay-xlm-old', status: 'payment_unpaid', expiresAt: FUTURE, quoteExpiresAt: FUTURE,
    source: { chainId: '1500', tokenSymbol: 'XLM', amount: '90.1234567', receiverAddress: HUB, receiverMemo: MEMO, ...src },
    destination: { chainId: '8453', tokenSymbol: 'USDC', amount: '10.6' },
    metadata: {},
    ...over,
  }
}
const UNPUBLISHED = { receiverAddress: null, receiverMemo: null }

/** Pricing metadata and destination exactly as a fresh create writes them, so a stored row reads as same-pricing. */
let pricedRowFields: { metadata: any; destination: any; symbol: string; sourceAmount?: string } | null = null
async function pricedFields(source: { chainId: string; tokenSymbol: string } = XLM) {
  if (pricedRowFields && pricedRowFields.symbol === source.tokenSymbol) return pricedRowFields
  const saved = ordersBySlot
  const savedSource = createdSource
  ordersBySlot = {}
  createdSource = { ...createdSource, tokenSymbol: source.tokenSymbol }
  await post(handleCreateInvoice, { payment_id: SESSION_ID, source }, { query: '?beta=xlm' })
  createdSource = savedSource
  pricedRowFields = { metadata: createdIntent.metadata, destination: createdIntent.destination, symbol: source.tokenSymbol, sourceAmount: createdIntent.source?.amount }
  ordersBySlot = saved
  createCalls = 0
  createdIntent = null
  return pricedRowFields
}
async function seed(row: any) {
  const f = await pricedFields({ chainId: '1500', tokenSymbol: String(row?.source?.tokenSymbol ?? 'XLM') })
  // exactIn (stablecoin) rows carry the priced amount on the source side.
  const source = f.sourceAmount ? { ...row.source, amount: f.sourceAmount } : row.source
  ordersBySlot[SESSION_ID] = { ...row, source, metadata: f.metadata, destination: f.destination }
}

describe('a failed XLM attempt never strands the bill', () => {
  it('xlmNeverPublished: only XLM rows with no address, no memo, no dedicated block and no funding evidence', async () => {
    const { xlmNeverPublished } = await import('../src/routes/relink-guard')
    expect(xlmNeverPublished(xlmRow({ status: 'payment_bounced' }, UNPUBLISHED))).toBe(true)
    expect(xlmNeverPublished(xlmRow({ status: 'payment_expired' }, UNPUBLISHED))).toBe(true)
    expect(xlmNeverPublished(xlmRow({}, UNPUBLISHED))).toBe(true)
    expect(xlmNeverPublished(xlmRow({ status: 'payment_bounced' }))).toBe(false) // memo was published
    expect(xlmNeverPublished(xlmRow({ status: 'payment_bounced' }, { receiverAddress: null }))).toBe(false)
    expect(xlmNeverPublished(xlmRow({ status: 'payment_bounced' }, { ...UNPUBLISHED, txHash: 'abc' }))).toBe(false)
    expect(xlmNeverPublished(xlmRow({ status: 'payment_bounced' }, { ...UNPUBLISHED, stellarPayin: { mode: 'dedicated_address', status: 'pending' } }))).toBe(false)
    expect(xlmNeverPublished(xlmRow({ status: 'payment_completed' }, UNPUBLISHED))).toBe(false)
    expect(xlmNeverPublished({ ...xlmRow({ status: 'payment_bounced' }, UNPUBLISHED), source: { chainId: '1500', tokenSymbol: 'USDC', receiverAddress: null, receiverMemo: null } })).toBe(false)
  })

  it('case 1a: bounced XLM order without address or memo, user picks USDC: fresh USDC order in the next slot', async () => {
    await seed(xlmRow({ status: 'payment_bounced' }, UNPUBLISHED))
    createdSource = { chainId: '1500', tokenSymbol: 'USDC', amount: '10.6', receiverAddress: HUB, receiverMemo: '12345678' }
    const { status, json } = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: USDC })
    expect(status).toBe(200)
    expect(createCalls).toBe(1)
    expect(createdIntent.orderId).not.toBe(SESSION_ID)
    expect(createdIntent.source.tokenSymbol).toBe('USDC')
    expect(json.replacesExpiredPaymentIds).toEqual(['pay-xlm-old'])
    expect(checkoutCalls).toBe(0)
    expect(txMatchCalls).toBe(0)
  })

  it('case 1b: unpaid XLM order past expiresAt without address or memo, user retries XLM: fresh order', async () => {
    await seed(xlmRow({ expiresAt: PAST, quoteExpiresAt: PAST }, UNPUBLISHED))
    const { status, json } = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: XLM }, { query: '?beta=xlm' })
    expect(status).toBe(200)
    expect(createCalls).toBe(1)
    expect(json.source.receiverMemo).toBe(MEMO)
  })

  it('case 1c: live unpaid XLM order still without address or memo (create may be in flight): 502 retry, no switch, no second order', async () => {
    await seed(xlmRow({}, UNPUBLISHED))
    const { status, json } = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: USDC })
    expect(status).toBe(502)
    expect(json.code).toBe('XLM_PAY_INSTRUCTIONS_MISSING')
    expect(createCalls).toBe(0)
    expect(checkoutCalls).toBe(0)
  })

  it('a bounced XLM order whose memo was published still blocks the bill (money may have moved)', async () => {
    await seed(xlmRow({ status: 'payment_bounced' }))
    const { status, json } = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: USDC })
    expect(status).toBe(409)
    expect(json.error.code).toBe('ORDER_ALREADY_ACTIVE')
    expect(createCalls).toBe(0)
  })

  it('case 2: live unpaid Stellar USDC order, user picks XLM: the USDC order comes back unchanged (sourceMismatch), no /checkout, no new order', async () => {
    await seed(xlmRow({ id: 'pay-usdc-old' }, { tokenSymbol: 'USDC', amount: '10.6', receiverMemo: '12345678' }))
    const { status, json } = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: XLM }, { query: '?beta=xlm' })
    expect(status).toBe(200)
    expect(json.reused).toBe(true)
    expect(json.sourceMismatch).toBe(true)
    expect(json.rozoPaymentId).toBe('pay-usdc-old')
    expect(json.source).toMatchObject({ chainId: '1500', tokenSymbol: 'USDC' })
    expect(json.source.paymentUri).toBeUndefined()
    expect(checkoutCalls).toBe(0)
    expect(createCalls).toBe(0)
  })

  it('case 3: live payable XLM order, user picks USDC: the XLM order comes back unchanged (sourceMismatch), no /checkout, no new order', async () => {
    await seed(xlmRow())
    const { status, json } = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: USDC })
    expect(status).toBe(200)
    expect(json.reused).toBe(true)
    expect(json.sourceMismatch).toBe(true)
    expect(json.rozoPaymentId).toBe('pay-xlm-old')
    expect(json.source).toMatchObject({ chainId: '1500', tokenSymbol: 'XLM', receiverMemo: MEMO, memoRequired: true })
    expect(checkoutCalls).toBe(0)
    expect(createCalls).toBe(0)
  })

  it('same source on a live payable XLM order is reused as is', async () => {
    await seed(xlmRow())
    const { status, json } = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: XLM }, { query: '?beta=xlm' })
    expect(status).toBe(200)
    expect(json.reused).toBe(true)
    expect(json.sourceMismatch).toBeUndefined()
    expect(json.source.receiverMemo).toBe(MEMO)
    expect(checkoutCalls).toBe(0)
  })
})

describe('existing-order view of a dropped XLM order', () => {
  it('a bounced XLM order without address or memo is not live and not money in flight', async () => {
    const { isLive, pickCurrentOrder } = await import('../src/routes/existing-order')
    const dropped = xlmRow({ status: 'payment_bounced' }, UNPUBLISHED)
    expect(isLive(dropped)).toBe(false)
    expect(isLive(xlmRow({}, UNPUBLISHED))).toBe(true) // unpaid: create may still be publishing
    const published = xlmRow({ status: 'payment_bounced' })
    expect(pickCurrentOrder([{ id: 'a', slot: 'base', row: published, live: true }])).toBe(published)
    const fresh = xlmRow({ id: 'pay-new' }, { tokenSymbol: 'USDC', receiverMemo: '12345678' })
    expect(pickCurrentOrder([
      { id: 'a', slot: 'base', row: dropped, live: false },
      { id: 'b', slot: 'retry', row: fresh, live: true },
    ])).toBe(fresh)
  })
})

describe('dropped XLM order as rozo-intents-api serialises it', () => {
  /** Caller view of an XLM order bounced by the reservation cleanup: errorCode scrubbed
   * to payout_failed, generic bounceCode internal_error, refundStatus none, no address or memo. */
  function droppedRow(over: Record<string, unknown> = {}, src: Record<string, unknown> = {}) {
    return {
      id: 'pay-xlm-dropped', appId: 'merchant_openrouter', orderId: SESSION_ID,
      status: 'payment_bounced',
      errorCode: 'payout_failed',
      errorMessage: 'This payment could not be completed. Contact support with your payment ID.',
      bounceCode: 'internal_error',
      refundStatus: 'none',
      type: 'exactOut',
      createdAt: '2026-12-15T09:00:00.000Z', updatedAt: '2026-12-15T09:00:01.000Z',
      expiresAt: FUTURE,
      display: { title: 'OpenRouter', currency: 'USD' },
      source: {
        chainId: '1500', tokenSymbol: 'XLM', tokenAddress: 'native', amount: '90.1234567',
        receiverAddress: '', receiverMemo: null, fee: '0.1',
        senderAddress: null, txHash: null, amountReceived: null, confirmedAt: null,
        ...src,
      },
      destination: { chainId: '8453', tokenSymbol: 'USDC', amount: '10.6', receiverAddress: '0x0000000000000000000000000000000000000001', txHash: null, confirmedAt: null },
      metadata: {},
      ...over,
    }
  }

  it('generic bounceCode on a never-published XLM row is not funding evidence', async () => {
    const { xlmNeverPublished, rowFundingEvidence } = await import('../src/routes/relink-guard')
    expect(rowFundingEvidence(droppedRow())).toBe('bounceCode')
    expect(xlmNeverPublished(droppedRow())).toBe(true)
  })

  it('any other bounce code, or received / tx / sender / refund evidence, still counts', async () => {
    const { xlmNeverPublished } = await import('../src/routes/relink-guard')
    expect(xlmNeverPublished(droppedRow({ bounceCode: 'underpaid' }))).toBe(false)
    expect(xlmNeverPublished(droppedRow({ bounceCode: 'manual_review' }))).toBe(false)
    expect(xlmNeverPublished(droppedRow({}, { amountReceived: '1' }))).toBe(false)
    expect(xlmNeverPublished(droppedRow({}, { txHash: 'ab'.repeat(32) }))).toBe(false)
    expect(xlmNeverPublished(droppedRow({}, { senderAddress: HUB }))).toBe(false)
    expect(xlmNeverPublished(droppedRow({ refundStatus: 'pending' }))).toBe(false)
    expect(xlmNeverPublished(droppedRow({}, { receiverMemo: MEMO }))).toBe(false)
    // The generic code is only ignored on a bounced row.
    expect(xlmNeverPublished(droppedRow({ status: 'payment_unpaid' }))).toBe(false)
  })

  it('a bill whose XLM attempt was dropped this way gets a fresh order, not ORDER_ALREADY_ACTIVE', async () => {
    await seed(droppedRow())
    createdSource = { chainId: '1500', tokenSymbol: 'USDC', amount: '10.6', receiverAddress: HUB, receiverMemo: '12345678' }
    const { status, json } = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: USDC })
    expect(status).toBe(200)
    expect(createCalls).toBe(1)
    expect(createdIntent.orderId).not.toBe(SESSION_ID)
    expect(json.replacesExpiredPaymentIds).toEqual(['pay-xlm-dropped'])
    expect(checkoutCalls).toBe(0)
  })

  it('a bounced XLM row with a real bounce code still blocks the bill', async () => {
    await seed(droppedRow({ bounceCode: 'underpaid' }))
    const { status, json } = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: USDC })
    expect(status).toBe(409)
    expect(json.error.code).toBe('ORDER_ALREADY_ACTIVE')
    expect(createCalls).toBe(0)
  })
})
