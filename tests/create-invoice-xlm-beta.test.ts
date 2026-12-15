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
const HUB = 'GB4CLVAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA6EB4'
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

const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString()

beforeEach(() => {
  createdIntent = null
  createCalls = 0
  quoteAmount = '10.5'
  merchantName = 'OpenRouter, Inc'
  createdSource = { chainId: '1500', tokenSymbol: 'XLM', amount: '90.1234567', receiverAddress: HUB, receiverMemo: MEMO }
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
    if (u.includes('/payments/order/')) {
      return new Response('{"error":{"code":"paymentNotFound","message":"Payment not found"}}', { status: 404 })
    }
    if (u.includes('/payment-api') && init?.method === 'POST') {
      createCalls++
      createdIntent = JSON.parse(String(init?.body ?? '{}'))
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
