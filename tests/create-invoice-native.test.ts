/**
 * Native coin sources (ETH/BNB/SOL) and internal rozotest_ invoices.
 *
 * Native checkout opens per chain via NATIVE_SOURCES; rozo-intents-api is the
 * final gate and quotes the coin amount. A native order is exactOut to the
 * settlement wallet, like Lightning. rozotest_ invoices are signed with
 * ROZO_TEST_LINK_SECRET, skip the Coinbase quote, open every native coin and
 * are closed by the webhook as test_settled instead of paying Coinbase.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleCreateInvoice, nativeQuoteFields, nativeRequoteEligible, resolveSource } from '../src/routes/create-invoice'
import { handleQuoteInvoice } from '../src/routes/pay-invoice-admin'
import {
  ALL_NATIVE_SOURCES,
  ORDER_CAP_USD,
  STABLE_SOURCES,
  ZEC_MAX_USD,
  nativeMaxUsd,
  nativeMaxUsdBySource,
  nativeMaxUsdFor,
  parseNativeSources,
  signTestPaymentId,
  supportedSources,
  verifyTestPaymentId,
} from '../src/routes/native-sources'
import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'

const SECRET = 'test-link-secret'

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
    ...extra,
  } as unknown as Env
}

let createdIntent: any = null
let quoteCalls = 0
let quoteAmount = '10.5'

beforeEach(() => {
  createdIntent = null
  quoteCalls = 0
  quoteAmount = '10.5'
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (u.includes('/quote-invoice')) {
      quoteCalls++
      return new Response(JSON.stringify({
        invoice: { amount: quoteAmount },
        merchant: 'OpenRouter, Inc',
        linkId: 'paymentSession_native_test',
      }), { status: 200 })
    }
    if (u.includes('/payments/order/')) return new Response('{"error":{"code":"paymentNotFound","message":"Payment not found"}}', { status: 404 })
    if (u.includes('/payment-api') && init?.method === 'POST') {
      createdIntent = JSON.parse(String(init?.body ?? '{}'))
      return new Response(JSON.stringify({
        id: 'rozo-pay-native',
        paymentLink: 'https://pay.rozo.ai/n',
        expiresAt: '2999-01-01T12:00:00.000Z',
        quoteExpiresAt: '2999-01-01T00:00:00.000Z',
        source: { amount: '0.00388', chainId: createdIntent?.source?.chainId },
      }), { status: 200 })
    }
    if (u.includes('/payment-api')) return new Response(JSON.stringify({ status: 'payment_unpaid' }), { status: 200 })
    return new Response('{}', { status: 200 })
  }) as typeof fetch)
})

afterEach(() => vi.restoreAllMocks())

async function post(handler: typeof handleCreateInvoice, body: Record<string, unknown>, env = makeEnv()) {
  const res = await handler(
    new Request('https://mpp.test/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    env,
  )
  return { status: res.status, json: (await res.json()) as any }
}

describe('native source table', () => {
  it('parses only the supported native coins', () => {
    expect([...parseNativeSources('eth@8453, BNB@56,SOL@900,ETH@42161,pol@137,ETH@137,POL@1,MATIC@137,garbage')].sort())
      .toEqual(['BNB@56', 'ETH@42161', 'ETH@8453', 'POL@137', 'SOL@900'])
    expect(parseNativeSources(undefined).size).toBe(0)
  })

  it('adds only open native coins to the supported list', () => {
    const none = supportedSources(STABLE_SOURCES, new Set())
    expect(none['8453']).toEqual(['USDC'])
    const some = supportedSources(STABLE_SOURCES, parseNativeSources('ETH@8453,SOL@900'))
    expect(some['8453']).toEqual(['USDC', 'ETH'])
    expect(some['900']).toEqual(['USDC', 'USDT', 'SOL'])
    expect(some['56']).toEqual(['USDC', 'USDT'])
  })

  it('resolveSource rejects a native coin that is not open and resolves one that is', () => {
    const closed = resolveSource({ chainId: '8453', tokenSymbol: 'ETH' })
    expect(closed.error?.code).toBe('UNSUPPORTED_SOURCE')
    expect(closed.error?.supported?.['8453']).toEqual(['USDC'])
    const open = resolveSource({ chainId: '56', tokenSymbol: 'bnb' }, parseNativeSources('BNB@56'))
    expect(open.resolved).toMatchObject({
      chainId: '56', tokenSymbol: 'BNB', tokenAddress: '0x0000000000000000000000000000000000000000',
    })
    const sol = resolveSource({ chainId: '900', tokenSymbol: 'SOL' }, ALL_NATIVE_SOURCES)
    expect(sol.resolved?.tokenAddress).toBe('native')
    // Stablecoins are unaffected.
    expect(resolveSource({ chainId: '56', tokenSymbol: 'USDT' }).resolved?.tokenSymbol).toBe('USDT')
  })
})

describe('rozotest_ payment ids', () => {
  it('round-trips and rejects tampering, wrong secret, no secret and >$20', async () => {
    const id = await signTestPaymentId(SECRET, 150, 'abc123def')
    expect(id).toMatch(/^rozotest_150_abc123def_[0-9a-f]{16}$/)
    expect(await verifyTestPaymentId(SECRET, id)).toBe(150)
    expect(await verifyTestPaymentId('other', id)).toBeNull()
    expect(await verifyTestPaymentId(undefined, id)).toBeNull()
    expect(await verifyTestPaymentId(SECRET, id.replace('rozotest_150', 'rozotest_151'))).toBeNull()
    expect(await verifyTestPaymentId(SECRET, 'rozotest_2001_abc123def_0000000000000000')).toBeNull()
    await expect(signTestPaymentId(SECRET, 2001, 'abc123def')).rejects.toThrow()
  })
})

describe('quote-invoice', () => {
  it('quotes a test id locally, priced exactly like a real invoice, with every native coin', async () => {
    const id = await signTestPaymentId(SECRET, 100, 'quoteq1')
    const { status, json } = await post(handleQuoteInvoice as any, { payment_id: id }, makeEnv({ CHECKOUT_WEB_FEE_BPS: '100' }))
    expect(status).toBe(200)
    expect(quoteCalls).toBe(0)
    expect(json).toMatchObject({ testInvoice: true, callerPays: '1.01', feeBps: 100, linkId: id })
    expect(json.supportedSources['1']).toContain('ETH')
    expect(json.supportedSources['56']).toContain('BNB')
    expect(json.supportedSources['900']).toContain('SOL')
    expect(typeof json.quoteReceipt).toBe('string')
  })

  it('rejects an unsigned test id', async () => {
    const { status, json } = await post(handleQuoteInvoice as any, { payment_id: 'rozotest_100_quoteq1_0000000000000000' })
    expect(status).toBe(400)
    expect(json.code).toBe('INVALID_INPUT')
    expect(quoteCalls).toBe(0)
  })

  it('reports supportedSources from NATIVE_SOURCES on a real quote', async () => {
    const { json } = await post(handleQuoteInvoice as any, { payment_id: 'paymentSession_native_test' }, makeEnv({ NATIVE_SOURCES: 'ETH@8453' }))
    expect(json.supportedSources['8453']).toEqual(['USDC', 'ETH'])
    expect(json.supportedSources['900']).not.toContain('SOL')
  })
})

describe('create-invoice with a native source', () => {
  it('rejects native on a real invoice while NATIVE_SOURCES is unset', async () => {
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: 'paymentSession_native_test', source: { chainId: '8453', tokenSymbol: 'ETH' },
    })
    expect(status).toBe(400)
    expect(json.code).toBe('UNSUPPORTED_SOURCE')
    expect(createdIntent).toBeNull()
  })

  it('creates an exactOut merchant_openrouter order when the coin is open', async () => {
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: 'paymentSession_native_test', source: { chainId: '8453', tokenSymbol: 'ETH' },
    }, makeEnv({ NATIVE_SOURCES: 'ETH@8453' }))
    expect(status).toBe(200)
    expect(createdIntent).toMatchObject({
      appId: 'merchant_openrouter',
      type: 'exactOut',
      source: { chainId: '8453', tokenSymbol: 'ETH' },
      destination: { chainId: '8453', tokenSymbol: 'USDC', amount: json.callerPays },
    })
    expect(createdIntent.source.amount).toBeUndefined()
    expect(json.quoteExpiresAt).toBe('2999-01-01T00:00:00.000Z')
    expect(json.nativeAmount).toBe('0.00388')
  })

  it('caps callerPays with NATIVE_MAX_USD', async () => {
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: 'paymentSession_native_test', source: { chainId: '8453', tokenSymbol: 'ETH' },
    }, makeEnv({ NATIVE_SOURCES: 'ETH@8453', NATIVE_MAX_USD: '10' }))
    expect(status).toBe(400)
    expect(json.code).toBe('UNSUPPORTED_SOURCE')
    expect(createdIntent).toBeNull()
  })

  it('defaults the native cap to ORDER_CAP_USD incl. fee (founder 2026-11-24: 3500)', () => {
    expect(ORDER_CAP_USD).toBe(3500)
    // ZEC has its own cap since 2026-12-07 (a cent below intents NATIVE_MAX_ORDER_USD_ZEC 5000).
    expect(ZEC_MAX_USD).toBe(4999.99)
    expect(nativeMaxUsd(undefined)).toBe(ORDER_CAP_USD)
    expect(nativeMaxUsd('')).toBe(ORDER_CAP_USD)
    expect(nativeMaxUsd('garbage')).toBe(ORDER_CAP_USD)
    expect(nativeMaxUsd('0')).toBe(ORDER_CAP_USD)
    expect(nativeMaxUsd('10')).toBe(10)
  })

  it('per-coin caps: ETH/BNB/SOL and POL at ORDER_CAP_USD (POL ceiling 3,500), ZEC on ZEC_MAX_USD, BTC on its own band', () => {
    for (const c of ['8453', '1', '42161', '56', '900']) expect(nativeMaxUsdFor(c, undefined)).toBe(ORDER_CAP_USD)
    expect(nativeMaxUsdFor('137', undefined)).toBe(Math.min(3500, ORDER_CAP_USD))
    expect(nativeMaxUsdFor('137', '20000')).toBe(3500)
    expect(nativeMaxUsdFor('137', '100')).toBe(100)
    expect(nativeMaxUsdFor('9133', undefined, 'near')).toBe(ZEC_MAX_USD)
    expect(nativeMaxUsdFor('9133', undefined, 'custody')).toBe(ZEC_MAX_USD)
    expect(nativeMaxUsdFor('9000', undefined)).toBe(Math.min(3500, ORDER_CAP_USD))
    const cap = ORDER_CAP_USD
    expect(nativeMaxUsdBySource(parseNativeSources('ETH@8453,ETH@1,BNB@56,SOL@900,ETH@42161,POL@137'), undefined)).toEqual({
      '8453': { ETH: cap }, '1': { ETH: cap }, '56': { BNB: cap }, '900': { SOL: cap },
      '42161': { ETH: cap }, '137': { POL: Math.min(3500, cap) },
    })
    expect(nativeMaxUsdBySource(new Set(['ZEC@9133', 'BTC@9000']), undefined, 'custody')).toEqual({
      '9133': { ZEC: ZEC_MAX_USD }, '9000': { BTC: 1 },
    })
    expect(nativeMaxUsdBySource(new Set(['BTC@9000']), undefined, 'near', undefined, 'beta')).toEqual({ '9000': { BTC: Math.min(3500, cap) } })
  })

  it('quote-invoice reports nativeMaxUsd per open coin', async () => {
    const { status, json } = await post(handleQuoteInvoice as any, { payment_id: 'paymentSession_native_test' }, makeEnv({ NATIVE_SOURCES: 'ETH@8453,BNB@56,SOL@900,POL@137' }))
    expect(status).toBe(200)
    const cap = ORDER_CAP_USD
    expect(json.nativeMaxUsd).toEqual({ '8453': { ETH: cap }, '56': { BNB: cap }, '900': { SOL: cap }, '137': { POL: Math.min(3500, cap) } })
  })

  // POL: the lower of its own $3,500 and the default cap, through create-invoice.
  it.each([
    [String(Math.min(3500, ORDER_CAP_USD)), 200],
    [(Math.min(3500, ORDER_CAP_USD) + 0.01).toFixed(2), 400],
  ])('POL cap: callerPays %s -> %i', async (amount, expected) => {
    quoteAmount = amount
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: 'paymentSession_native_test', source: { chainId: '137', tokenSymbol: 'POL' },
    }, makeEnv({ NATIVE_SOURCES: 'POL@137' }))
    expect(status).toBe(expected)
    if (expected === 400) {
      expect(json.code).toBe('UNSUPPORTED_SOURCE')
      expect(json.message).toContain('$' + Math.min(3500, ORDER_CAP_USD))
      expect(createdIntent).toBeNull()
    }
  })

  // Boundary at the default cap: callerPays > cap is rejected, == cap passes.
  it.each([
    [(ORDER_CAP_USD - 0.01).toFixed(2), 200],
    [String(ORDER_CAP_USD), 200],
    [ORDER_CAP_USD.toFixed(2), 200],
    [(ORDER_CAP_USD + 0.01).toFixed(2), 400],
    ['12750', 400],
  ])('default cap: callerPays %s -> %i', async (amount, expected) => {
    quoteAmount = amount
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: 'paymentSession_native_test', source: { chainId: '8453', tokenSymbol: 'ETH' },
    }, makeEnv({ NATIVE_SOURCES: 'ETH@8453' }))
    expect(status).toBe(expected)
    if (expected === 400) {
      expect(json.code).toBe('UNSUPPORTED_SOURCE')
      expect(json.message).toContain('$' + ORDER_CAP_USD)
      expect(createdIntent).toBeNull()
    } else {
      expect(Number(json.callerPays)).toBe(Number(amount))
      expect(createdIntent?.destination?.amount).toBe(json.callerPays)
    }
  })

  it('creates a test invoice order with any native coin and no Coinbase quote', async () => {
    const id = await signTestPaymentId(SECRET, 150, 'create01')
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: id, source: { chainId: '900', tokenSymbol: 'SOL' },
    })
    expect(status).toBe(200)
    expect(quoteCalls).toBe(0)
    expect(json.testInvoice).toBe(true)
    expect(createdIntent).toMatchObject({
      appId: 'merchant_openrouter',
      orderId: id,
      type: 'exactOut',
      source: { chainId: '900', tokenSymbol: 'SOL' },
      destination: { amount: '1.5' },
    })
  })
})

describe('test invoice with the production fee', () => {
  it('quote -> create with the signed receipt, like the browser', async () => {
    const env = makeEnv({ CHECKOUT_WEB_FEE_BPS: '100' })
    const id = await signTestPaymentId(SECRET, 200, 'withfee1')
    const q = await post(handleQuoteInvoice as any, { payment_id: id }, env)
    const c = await post(handleCreateInvoice, {
      payment_id: id, source: { chainId: '56', tokenSymbol: 'BNB' }, quoteReceipt: q.json.quoteReceipt,
    }, env)
    expect(c.status).toBe(200)
    expect(createdIntent).toMatchObject({ type: 'exactOut', source: { chainId: '56', tokenSymbol: 'BNB' }, destination: { amount: '2.02' } })
  })
})

describe('reusing an unpaid native order', () => {
  it('matches pricing on the USD destination, not the coin amount', async () => {
    const env = makeEnv({ NATIVE_SOURCES: 'ETH@1' })
    vi.restoreAllMocks()
    vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (u.includes('/quote-invoice')) {
        return new Response(JSON.stringify({ invoice: { amount: '10.5' }, merchant: 'OpenRouter, Inc', linkId: 'paymentSession_native_test' }), { status: 200 })
      }
      if (u.includes('/payments/order/')) {
        return new Response(JSON.stringify({
          id: 'rozo-pay-existing',
          status: 'payment_unpaid',
          expiresAt: '2999-01-01T12:00:00.000Z',
          quoteExpiresAt: '2999-01-01T00:00:00.000Z',
          source: { chainId: '1', tokenSymbol: 'ETH', amount: '0.00388' },
          destination: { amount: '10.5' },
          metadata: { original: '10.5', serviceFee: '0', callerPays: '10.5', feeBps: 0, pricingVersion: 'checkout-web-fee-v3' },
        }), { status: 200 })
      }
      if (u.includes('/payment-api')) return new Response(JSON.stringify({ status: 'payment_unpaid' }), { status: 200 })
      return new Response('{}', { status: 200 })
    }) as typeof fetch)
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: 'paymentSession_native_test', source: { chainId: '1', tokenSymbol: 'ETH' },
    }, env)
    expect(json.error?.code).not.toBe('LEGACY_PRICING_ORDER_PENDING')
    expect(status).toBe(200)
    expect(json).toMatchObject({ reused: true, rozoPaymentId: 'rozo-pay-existing', nativeAmount: '0.00388' })
  })
})

describe('nativeRequoteEligible', () => {
  const base = {
    status: 'payment_unpaid',
    expiresAt: '2999-01-01T12:00:00.000Z',
    quoteExpiresAt: '2000-01-01T00:00:00.000Z',
    source: { chainId: '900', tokenSymbol: 'SOL', amount: '0.1' },
  }
  it('is true only for an unpaid ETH/BNB/POL/SOL order past its lock with no funding evidence', () => {
    expect(nativeRequoteEligible(base)).toBe(true)
    for (const [chainId, tokenSymbol] of [['1', 'ETH'], ['8453', 'ETH'], ['42161', 'ETH'], ['56', 'BNB'], ['137', 'POL']]) {
      expect(nativeRequoteEligible({ ...base, source: { chainId, tokenSymbol } })).toBe(true)
    }
    expect(nativeRequoteEligible({ ...base, quoteExpiresAt: '2999-01-01T00:00:00.000Z' })).toBe(false)
    expect(nativeRequoteEligible({ ...base, quoteExpiresAt: undefined })).toBe(false)
    expect(nativeRequoteEligible({ ...base, status: 'payment_payin_completed' })).toBe(false)
    expect(nativeRequoteEligible({ ...base, source: { ...base.source, senderAddress: 'x' } })).toBe(false)
    for (const [chainId, tokenSymbol] of [['9133', 'ZEC'], ['9000', 'BTC'], ['lightning', 'BTC'], ['8453', 'USDC'], ['1', 'BNB']]) {
      expect(nativeRequoteEligible({ ...base, source: { chainId, tokenSymbol } })).toBe(false)
    }
  })
})

describe('nativeQuoteFields', () => {
  it('flags an expired price lock on a reused order', () => {
    const past = nativeQuoteFields({ quoteExpiresAt: '2000-01-01T00:00:00.000Z', source: { amount: '0.1' } })
    expect(past).toMatchObject({ quoteExpired: true, nativeAmount: '0.1' })
    const future = nativeQuoteFields({ quoteExpiresAt: '2999-01-01T00:00:00.000Z' })
    expect(future.quoteExpired).toBeUndefined()
    expect(nativeQuoteFields({ expiresAt: 'x' })).toEqual({})
  })
})

describe('checkout test mode: $0.10 test order on BNB Chain USDC', () => {
  it('keeps the standard settlement destination and tags metadata.testMode', async () => {
    const id = await signTestPaymentId(SECRET, 10, 'tenccent1')
    const { status, json } = await post(handleCreateInvoice, { payment_id: id, source: { chainId: '56', tokenSymbol: 'USDC' } })
    expect(status).toBe(200)
    expect(json.testInvoice).toBe(true)
    expect(quoteCalls).toBe(0)
    expect(createdIntent).toMatchObject({
      appId: 'merchant_openrouter',
      orderId: id,
      type: 'exactIn',
      source: { chainId: '56', tokenSymbol: 'USDC', amount: '0.1' },
      // Unchanged by test mode: Base USDC to the funder/settlement wallet.
      destination: { chainId: '8453', receiverAddress: '0x282bE0C42E5c944b0285CEc363117AB077cC084A', tokenSymbol: 'USDC' },
      metadata: { testMode: true },
    })
  })

  it('real orders carry no testMode tag', async () => {
    await post(handleCreateInvoice, { payment_id: 'paymentSession_native_test' })
    expect(createdIntent.metadata.testMode).toBeUndefined()
  })
})

describe('Arbitrum ETH native source (founder 2026-10-06)', () => {
  it('is offered only when ETH@42161 is open, with the zero token address', () => {
    expect(supportedSources(STABLE_SOURCES, parseNativeSources('ETH@8453'))['42161']).toEqual(['USDC', 'USDT'])
    expect(supportedSources(STABLE_SOURCES, parseNativeSources('ETH@8453,ETH@42161'))['42161']).toEqual(['USDC', 'USDT', 'ETH'])
    const arb = resolveSource({ chainId: '42161', tokenSymbol: 'ETH' }, parseNativeSources('ETH@42161'))
    expect(arb.resolved).toMatchObject({ chainId: '42161', tokenSymbol: 'ETH', tokenAddress: '0x0000000000000000000000000000000000000000' })
    expect(resolveSource({ chainId: '42161', tokenSymbol: 'ETH' }, parseNativeSources('ETH@8453')).error?.code).toBe('UNSUPPORTED_SOURCE')
  })
})

describe('Polygon POL native source (2026-10-10)', () => {
  it('parses POL@137 and resolves it with the zero token address only when open', () => {
    expect([...parseNativeSources('POL@137')]).toEqual(['POL@137'])
    expect(ALL_NATIVE_SOURCES.has('POL@137')).toBe(true)
    const pol = resolveSource({ chainId: '137', tokenSymbol: 'pol' }, parseNativeSources('POL@137'))
    expect(pol.resolved).toMatchObject({ chainId: '137', tokenSymbol: 'POL', tokenAddress: '0x0000000000000000000000000000000000000000' })
    expect(resolveSource({ chainId: '137', tokenSymbol: 'POL' }, parseNativeSources('ETH@8453')).error?.code).toBe('UNSUPPORTED_SOURCE')
    // Polygon stablecoins are unaffected.
    expect(resolveSource({ chainId: '137', tokenSymbol: 'USDT' }).resolved?.tokenSymbol).toBe('USDT')
  })

  it('quote lists POL under 137 only when POL@137 is open', async () => {
    const open = await post(handleQuoteInvoice as any, { payment_id: 'paymentSession_native_test' }, makeEnv({ NATIVE_SOURCES: 'ETH@8453,POL@137' }))
    expect(open.json.supportedSources['137']).toEqual(['USDC', 'USDT', 'POL'])
    const closed = await post(handleQuoteInvoice as any, { payment_id: 'paymentSession_native_test' }, makeEnv({ NATIVE_SOURCES: 'ETH@8453' }))
    expect(closed.json.supportedSources['137']).toEqual(['USDC', 'USDT'])
  })

  it('create-invoice rejects POL when not configured', async () => {
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: 'paymentSession_native_test', source: { chainId: '137', tokenSymbol: 'POL' },
    }, makeEnv({ NATIVE_SOURCES: 'ETH@8453,BNB@56' }))
    expect(status).toBe(400)
    expect(json.code).toBe('UNSUPPORTED_SOURCE')
    expect(createdIntent).toBeNull()
  })

  it('create-invoice accepts POL when configured: exactOut merchant_openrouter order', async () => {
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: 'paymentSession_native_test', source: { chainId: 137, tokenSymbol: 'POL' },
    }, makeEnv({ NATIVE_SOURCES: 'POL@137' }))
    expect(status).toBe(200)
    expect(createdIntent).toMatchObject({
      appId: 'merchant_openrouter',
      type: 'exactOut',
      source: { chainId: '137', tokenSymbol: 'POL' },
      destination: { chainId: '8453', tokenSymbol: 'USDC', amount: json.callerPays },
    })
    expect(createdIntent.source.amount).toBeUndefined()
  })
})

describe('rotating an unpaid order to or from a native coin', () => {
  const LINK = 'paymentSession_native_test'
  const PRICING = { original: '10.5', serviceFee: '0', callerPays: '10.5', feeBps: 0, pricingVersion: 'checkout-web-fee-v3' }
  const stableRow = {
    id: 'rozo-pay-existing',
    status: 'payment_unpaid',
    expiresAt: '2999-01-01T12:00:00.000Z',
    paymentLink: 'https://pay.rozo.ai/old',
    source: { chainId: '8453', tokenSymbol: 'USDC', amount: '10.5' },
    destination: { amount: '10.5' },
    metadata: PRICING,
  }
  const nativeRow = {
    id: 'rozo-pay-existing',
    status: 'payment_unpaid',
    expiresAt: '2999-01-01T12:00:00.000Z',
    quoteExpiresAt: '2999-01-01T00:00:00.000Z',
    paymentLink: 'https://pay.rozo.ai/old',
    source: { chainId: '56', tokenSymbol: 'BNB', amount: '0.0175', tokenAddress: '0x0000000000000000000000000000000000000000' },
    destination: { amount: '10.5' },
    metadata: PRICING,
  }
  const readSource = (r: any) => ({ chainId: r.source.chainId, tokenSymbol: r.source.tokenSymbol })
  const lightningRow = {
    ...stableRow,
    source: { chainId: 'lightning', tokenSymbol: 'BTC', amount: '0.00012' },
  }

  let checkoutCalls: any[] = []
  let refetchCalls = 0
  // refetch: the full row GET /payments/:id returns after a failed rotation
  // (default: the unchanged existing row; a Response is returned as is).
  function mockUpstream(existing: any, checkout: () => Response, refetch: () => any = () => existing) {
    checkoutCalls = []
    refetchCalls = 0
    vi.restoreAllMocks()
    vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (u.includes('/quote-invoice')) {
        return new Response(JSON.stringify({ invoice: { amount: '10.5' }, merchant: 'OpenRouter, Inc', linkId: LINK }), { status: 200 })
      }
      if (u.includes('/payments/order/')) return new Response(JSON.stringify(existing), { status: 200 })
      if (u.endsWith('/checkout') && init?.method === 'POST') {
        checkoutCalls.push(JSON.parse(String(init?.body ?? '{}')))
        return checkout()
      }
      if (init?.method === 'GET' && u.endsWith('/payments/rozo-pay-existing')) {
        refetchCalls++
        const r = refetch()
        return r instanceof Response ? r : new Response(JSON.stringify(r), { status: 200 })
      }
      if (u.includes('/payment-api') && init?.method === 'POST') {
        throw new Error('must not create a new order when an unpaid one is reusable')
      }
      if (u.includes('/payment-api')) return new Response(JSON.stringify({ status: 'payment_unpaid' }), { status: 200 })
      return new Response('{}', { status: 200 })
    }) as typeof fetch)
  }
  const env = () => makeEnv({ NATIVE_SOURCES: 'BNB@56,ETH@8453' })
  // Lightning rotate-out passes through only with the Worker flag on.
  const envLnOut = () => makeEnv({ NATIVE_SOURCES: 'BNB@56,ETH@8453', LIGHTNING_ROTATE_OUT_ENABLED: 'true' })

  it('stablecoin -> native: rotates upstream and answers with the native response fields', async () => {
    mockUpstream(stableRow, () => new Response(JSON.stringify({ ...nativeRow, paymentLink: 'https://pay.rozo.ai/new' }), { status: 200 }))
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: LINK, source: { chainId: '56', tokenSymbol: 'BNB' },
    }, env())
    expect(status).toBe(200)
    expect(checkoutCalls).toEqual([{ source: { chainId: '56', tokenSymbol: 'BNB' } }])
    expect(json).toMatchObject({
      ok: true,
      reused: true,
      sourceRotated: true,
      rozoPaymentId: 'rozo-pay-existing',
      paymentLink: 'https://pay.rozo.ai/new',
      expiresAt: '2999-01-01T12:00:00.000Z',
      quoteExpiresAt: '2999-01-01T00:00:00.000Z',
      nativeAmount: '0.0175',
      source: { chainId: '56', tokenSymbol: 'BNB' },
    })
    expect(json.sourceMismatch).toBeUndefined()
  })

  it('native -> stablecoin: rotates upstream and answers with the stablecoin shape (no native fields)', async () => {
    // Defensive: even if the rotated row still echoed a price lock, a
    // stablecoin source must not be reported with a native amount.
    mockUpstream(nativeRow, () => new Response(JSON.stringify({ ...stableRow, quoteExpiresAt: '2999-01-01T00:00:00.000Z' }), { status: 200 }))
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: LINK, source: { chainId: '8453', tokenSymbol: 'USDC' },
    }, env())
    expect(status).toBe(200)
    expect(checkoutCalls).toHaveLength(1)
    expect(json).toMatchObject({ reused: true, sourceRotated: true, source: { chainId: '8453', tokenSymbol: 'USDC' } })
    expect(json.nativeAmount).toBeUndefined()
    expect(json.quoteExpiresAt).toBeUndefined()
  })

  for (const upstreamCode of ['invalidRequest', 'nativeRotationUnsupported']) {
    it(`upstream ${upstreamCode} reads exactly like the old native_not_rotatable outcome`, async () => {
      mockUpstream(stableRow, () => new Response(JSON.stringify({ error: { code: upstreamCode, message: 'no' } }), { status: 400 }))
      const { status, json } = await post(handleCreateInvoice, {
        payment_id: LINK, source: { chainId: '56', tokenSymbol: 'BNB' },
      }, env())
      expect(status).toBe(200)
      expect(checkoutCalls).toHaveLength(1)
      expect(json).toMatchObject({
        ok: true,
        reused: true,
        sourceMismatch: true,
        paymentLink: 'https://pay.rozo.ai/old',
        source: { chainId: '8453', tokenSymbol: 'USDC' },
      })
      expect(json.sourceRotated).toBeUndefined()
      expect(json.nativeAmount).toBeUndefined()
      // The upstream reason is kept after the mapped code.
      expect(json.warnings.some((w: string) => w.includes('(native_not_rotatable: no)'))).toBe(true)
    })
  }

  it('native -> stablecoin with NATIVE_ROTATION off (upstream invalidRequest): native_not_rotatable mismatch', async () => {
    mockUpstream(nativeRow, () => new Response(JSON.stringify({
      error: { code: 'invalidRequest', message: 'Native coin rotation is not enabled' },
    }), { status: 400 }))
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: LINK, source: { chainId: '8453', tokenSymbol: 'USDC' },
    }, env())
    expect(status).toBe(200)
    expect(checkoutCalls).toHaveLength(1)
    expect(json).toMatchObject({
      reused: true,
      sourceMismatch: true,
      paymentLink: 'https://pay.rozo.ai/old',
      source: { chainId: '56', tokenSymbol: 'BNB' },
      // Still the native order: its native fields are kept.
      nativeAmount: '0.0175',
      quoteExpiresAt: '2999-01-01T00:00:00.000Z',
    })
    expect(json.sourceRotated).toBeUndefined()
    expect(json.warnings.some((w: string) =>
      w.includes('(native_not_rotatable: Native coin rotation is not enabled)'))).toBe(true)
  })

  it('other upstream refusals keep their own code in the mismatch warning', async () => {
    mockUpstream(stableRow, () => new Response(JSON.stringify({ error: { code: 'priceUnavailable', message: 'no' } }), { status: 503 }))
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: LINK, source: { chainId: '56', tokenSymbol: 'BNB' },
    }, env())
    expect(status).toBe(200)
    expect(json.sourceMismatch).toBe(true)
    expect(json.warnings.some((w: string) => w.includes('(priceUnavailable)'))).toBe(true)
  })

  it('upstream paymentDetected 409 still returns the PAYMENT_DETECTED body', async () => {
    mockUpstream(stableRow, () => new Response(JSON.stringify({
      error: { code: 'paymentDetected', message: 'We received a payment on this order.' },
      data: { detected: { chainId: '8453', chainName: 'Base', tokenSymbol: 'USDC', amount: '10.5' } },
    }), { status: 409 }))
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: LINK, source: { chainId: '56', tokenSymbol: 'BNB' },
    }, env())
    expect(status).toBe(409)
    expect(json).toMatchObject({
      ok: false,
      code: 'PAYMENT_DETECTED',
      error: { code: 'PAYMENT_DETECTED' },
      linkId: LINK,
      rozoPaymentId: 'rozo-pay-existing',
      status: 'payment_unpaid',
      detected: { chainId: '8453', tokenSymbol: 'USDC', amount: '10.5' },
    })
  })

  it('upstream payinAlreadyDetected 409 returns the PAYMENT_DETECTED body with the default message', async () => {
    mockUpstream(stableRow, () => new Response(JSON.stringify({
      error: { code: 'payinAlreadyDetected', message: 'a payin was already received' },
    }), { status: 409 }))
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: LINK, source: { chainId: '56', tokenSymbol: 'BNB' },
    }, env())
    expect(status).toBe(409)
    expect(json).toMatchObject({
      ok: false,
      code: 'PAYMENT_DETECTED',
      error: {
        code: 'PAYMENT_DETECTED',
        message: 'We received a payment on this order. It is being processed, please do not pay again.',
      },
      linkId: LINK,
      rozoPaymentId: 'rozo-pay-existing',
      status: 'payment_unpaid',
      detected: { chainId: null, tokenSymbol: null, amount: null },
    })
    expect(json.paymentLink).toBeUndefined()
    expect(json.reused).toBeUndefined()
  })

  it('lost /checkout response: re-reads the order and serves the native row it committed', async () => {
    const committed = {
      ...nativeRow,
      paymentLink: 'https://pay.rozo.ai/new',
      source: { ...nativeRow.source, receiverAddress: '0xNEWDEPOSIT' },
    }
    mockUpstream(stableRow, () => { throw new TypeError('network connection lost') }, () => committed)
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: LINK, source: { chainId: '56', tokenSymbol: 'BNB' },
    }, env())
    expect(status).toBe(200)
    expect(checkoutCalls).toHaveLength(1)
    expect(refetchCalls).toBe(1)
    expect(json).toMatchObject({
      ok: true,
      reused: true,
      sourceRotated: true,
      paymentLink: 'https://pay.rozo.ai/new',
      quoteExpiresAt: '2999-01-01T00:00:00.000Z',
      nativeAmount: '0.0175',
      source: { chainId: '56', tokenSymbol: 'BNB' },
    })
    expect(json.raw.source.receiverAddress).toBe('0xNEWDEPOSIT')
    expect(json.sourceMismatch).toBeUndefined()
    expect(json.warnings ?? []).toEqual([])
  })

  it('5xx from /checkout with the order unchanged: reports the mismatch from the re-read row', async () => {
    mockUpstream(stableRow, () => new Response('upstream exploded', { status: 500 }))
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: LINK, source: { chainId: '56', tokenSymbol: 'BNB' },
    }, env())
    expect(status).toBe(200)
    expect(refetchCalls).toBe(1)
    expect(json).toMatchObject({ sourceMismatch: true, source: { chainId: '8453', tokenSymbol: 'USDC' } })
    expect(json.warnings.some((w: string) => w.includes('(HTTP 500)'))).toBe(true)
  })

  it('rotation fails AND the re-read fails: no payable response', async () => {
    mockUpstream(
      stableRow,
      () => { throw new TypeError('network connection lost') },
      () => new Response('down', { status: 503 }),
    )
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: LINK, source: { chainId: '56', tokenSymbol: 'BNB' },
    }, env())
    expect(status).toBe(502)
    expect(json.ok).not.toBe(true)
    expect(json.code).toBe('INTENTS_API_FAILED')
    expect(json.paymentLink).toBeUndefined()
    expect(json.raw).toBeUndefined()
  })

  // Lightning rotation is passed through to /checkout (rozo-intents-api
  // LIGHTNING_ROTATION). The rotated row is convertToResponseV2, the same shape
  // the Lightning create path echoes (lnInvoice in raw.source).
  const lightningRotatedRow = {
    id: 'rozo-pay-existing',
    status: 'payment_unpaid',
    expiresAt: '2999-01-01T00:30:00.000Z',
    paymentLink: 'https://pay.rozo.ai/ln',
    provider: 'boltz',
    source: { chainId: 'lightning', tokenSymbol: 'BTC', amount: '12000', amountUnit: 'sats', lnInvoice: 'lnbc120u1ptestinvoice' },
    destination: { amount: '10.5' },
    supportedTokens: [{ chainId: 'lightning', tokenSymbol: 'BTC' }],
    metadata: PRICING,
  }

  it('stablecoin -> Lightning: rotates upstream and echoes the BOLT11 order like a Lightning create', async () => {
    mockUpstream(stableRow, () => new Response(JSON.stringify(lightningRotatedRow), { status: 200 }))
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: LINK, source: { chainId: 'lightning', tokenSymbol: 'BTC' },
    }, env())
    expect(status).toBe(200)
    expect(checkoutCalls).toEqual([{ source: { chainId: 'lightning', tokenSymbol: 'BTC' } }])
    expect(json).toMatchObject({
      ok: true,
      reused: true,
      sourceRotated: true,
      rozoPaymentId: 'rozo-pay-existing',
      paymentLink: 'https://pay.rozo.ai/ln',
      expiresAt: '2999-01-01T00:30:00.000Z',
      source: { chainId: 'lightning', tokenSymbol: 'BTC' },
    })
    expect(json.raw).toEqual(lightningRotatedRow)
    expect(json.raw.source.lnInvoice).toBe('lnbc120u1ptestinvoice')
    expect(json.nativeAmount).toBeUndefined()
    expect(json.sourceMismatch).toBeUndefined()
  })

  it('Lightning -> stablecoin: rotates upstream and answers with the plain stablecoin shape', async () => {
    mockUpstream(lightningRow, () => new Response(JSON.stringify({ ...stableRow, paymentLink: 'https://pay.rozo.ai/usdc' }), { status: 200 }))
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: LINK, source: { chainId: '8453', tokenSymbol: 'USDC' },
    }, envLnOut())
    expect(status).toBe(200)
    expect(checkoutCalls).toHaveLength(1)
    expect(json).toMatchObject({
      reused: true,
      sourceRotated: true,
      paymentLink: 'https://pay.rozo.ai/usdc',
      source: { chainId: '8453', tokenSymbol: 'USDC' },
    })
    expect(json.raw.source.lnInvoice).toBeUndefined()
    expect(json.nativeAmount).toBeUndefined()
  })

  for (const [label, existing, requested, upstreamCode] of [
    ['into Lightning', stableRow, { chainId: 'lightning', tokenSymbol: 'BTC' }, 'lightningRotationUnsupported'],
    ['out of Lightning', lightningRow, { chainId: '8453', tokenSymbol: 'USDC' }, 'checkoutNotAllowed'],
    ['into Lightning (older upstream)', stableRow, { chainId: 'lightning', tokenSymbol: 'BTC' }, 'invalidRequest'],
    ['into Lightning (upstream without Lightning rotation)', stableRow, { chainId: 'lightning', tokenSymbol: 'BTC' }, 'invalidChainId'],
  ] as const) {
    it(`LIGHTNING_ROTATION off, ${label} (${upstreamCode}): lightning_not_rotatable mismatch`, async () => {
      mockUpstream(existing, () => new Response(JSON.stringify({
        error: { code: upstreamCode, message: 'Lightning rotation is not enabled' },
      }), { status: 400 }))
      const { status, json } = await post(handleCreateInvoice, { payment_id: LINK, source: requested }, envLnOut())
      expect(status).toBe(200)
      expect(checkoutCalls).toHaveLength(1)
      expect(refetchCalls).toBe(1)
      expect(json).toMatchObject({
        ok: true,
        reused: true,
        sourceMismatch: true,
        paymentLink: 'https://pay.rozo.ai/old',
        source: readSource(existing),
      })
      expect(json.sourceRotated).toBeUndefined()
      expect(json.warnings.some((w: string) =>
        w.includes('(lightning_not_rotatable: Lightning rotation is not enabled)'))).toBe(true)
    })
  }

  it('LIGHTNING_ROTATE_OUT_ENABLED unset: Lightning rotate-out is refused locally, no /checkout, GET blip still 200', async () => {
    mockUpstream(
      lightningRow,
      () => { throw new Error('/checkout must not be called while Lightning rotate-out is gated') },
      () => new Response('down', { status: 503 }),
    )
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: LINK, source: { chainId: '8453', tokenSymbol: 'USDC' },
    }, env())
    expect(status).toBe(200)
    expect(checkoutCalls).toHaveLength(0)
    expect(refetchCalls).toBe(1) // status-only re-read, its failure is not fatal
    expect(json).toMatchObject({
      reused: true,
      sourceMismatch: true,
      paymentLink: 'https://pay.rozo.ai/old',
      source: { chainId: 'lightning', tokenSymbol: 'BTC' },
    })
    expect(json.warnings.some((w: string) => w.includes('(lightning_not_rotatable)'))).toBe(true)
  })

  it('LIGHTNING_ROTATE_OUT_ENABLED unset: rotation INTO Lightning still passes through', async () => {
    mockUpstream(stableRow, () => new Response(JSON.stringify(lightningRotatedRow), { status: 200 }))
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: LINK, source: { chainId: 'lightning', tokenSymbol: 'BTC' },
    }, env())
    expect(status).toBe(200)
    expect(checkoutCalls).toHaveLength(1)
    expect(json.sourceRotated).toBe(true)
  })

  describe('keepExistingSource: true', () => {
    for (const [label, existing, requested, mkEnv] of [
      ['stablecoin -> native', stableRow, { chainId: '56', tokenSymbol: 'BNB' }, env],
      ['native -> stablecoin', nativeRow, { chainId: '8453', tokenSymbol: 'USDC' }, env],
      ['stablecoin -> Lightning', stableRow, { chainId: 'lightning', tokenSymbol: 'BTC' }, env],
      ['Lightning -> stablecoin (rotate-out enabled)', lightningRow, { chainId: '8453', tokenSymbol: 'USDC' }, envLnOut],
    ] as const) {
      it(`${label}: no /checkout, existing order returned with caller_keeps_source`, async () => {
        mockUpstream(existing, () => { throw new Error('/checkout must not be called') })
        const { status, json } = await post(handleCreateInvoice, {
          payment_id: LINK, source: requested, keepExistingSource: true,
        }, mkEnv())
        expect(status).toBe(200)
        expect(checkoutCalls).toHaveLength(0)
        expect(json).toMatchObject({
          ok: true,
          reused: true,
          sourceMismatch: true,
          rozoPaymentId: 'rozo-pay-existing',
          paymentLink: 'https://pay.rozo.ai/old',
          source: readSource(existing),
        })
        expect(json.sourceRotated).toBeUndefined()
        expect(json.warnings.some((w: string) => w.includes('(caller_keeps_source)'))).toBe(true)
      })
    }

    it('Lightning rotate-out gated: outcome identical to the request without the flag', async () => {
      mockUpstream(lightningRow, () => { throw new Error('/checkout must not be called') })
      const body = { payment_id: LINK, source: { chainId: '8453', tokenSymbol: 'USDC' } }
      const plain = await post(handleCreateInvoice, body, env())
      const kept = await post(handleCreateInvoice, { ...body, keepExistingSource: true }, env())
      expect(kept.status).toBe(plain.status)
      expect(kept.json).toEqual(plain.json)
      expect(kept.json.warnings.some((w: string) => w.includes('(lightning_not_rotatable)'))).toBe(true)
    })
  })

  // Founder 2026-12-11: after a native order's price lock ends, the payer can
  // get a fresh quote right away instead of waiting out the 12 h late grace.
  describe('native order past its price lock (re-quote in place)', () => {
    const PAST = '2000-01-01T00:00:00.000Z'
    const expiredRow = { ...nativeRow, quoteExpiresAt: PAST }
    const requotedRow = {
      ...nativeRow,
      quoteExpiresAt: '2999-01-01T01:00:00.000Z',
      paymentLink: 'https://pay.rozo.ai/requoted',
      previousAddressCheck: 'clear',
      source: { ...nativeRow.source, amount: '0.0180', receiverAddress: '0xNEWLEG' },
    }
    const BNB = { chainId: '56', tokenSymbol: 'BNB' }

    for (const keep of [false, true]) {
      it(`same coin${keep ? ' with keepExistingSource' : ''}: /checkout re-quotes the SAME order`, async () => {
        mockUpstream(expiredRow, () => new Response(JSON.stringify(requotedRow), { status: 200 }))
        const { status, json } = await post(handleCreateInvoice, {
          payment_id: LINK, source: BNB, ...(keep ? { keepExistingSource: true } : {}),
        }, env())
        expect(status).toBe(200)
        expect(checkoutCalls).toEqual([{ source: BNB }])
        expect(json).toMatchObject({
          ok: true,
          reused: true,
          quoteRefreshed: true,
          previousAddressCheck: 'clear',
          rozoPaymentId: 'rozo-pay-existing',
          paymentLink: 'https://pay.rozo.ai/requoted',
          quoteExpiresAt: '2999-01-01T01:00:00.000Z',
          nativeAmount: '0.0180',
          source: BNB,
        })
        expect(json.quoteExpired).toBeUndefined()
        expect(json.sourceRotated).toBeUndefined()
        expect(json.sourceMismatch).toBeUndefined()
        expect(json.quoteRefreshFailed).toBeUndefined()
        expect(json.warnings.some((w: string) => w.includes('re-quoted'))).toBe(true)
      })
    }

    it('lock still live: no /checkout, the order is handed back unchanged', async () => {
      mockUpstream(nativeRow, () => { throw new Error('/checkout must not be called') })
      const { status, json } = await post(handleCreateInvoice, { payment_id: LINK, source: BNB }, env())
      expect(status).toBe(200)
      expect(checkoutCalls).toHaveLength(0)
      expect(json.quoteRefreshed).toBeUndefined()
      expect(json.paymentLink).toBe('https://pay.rozo.ai/old')
    })

    for (const [label, evidence] of [
      ['a source tx hash', { source: { ...expiredRow.source, txHash: '0xabc' } }],
      ['an amount received', { source: { ...expiredRow.source, amountReceived: '0.01' } }],
      ['an amount mismatch', { amountMismatch: { expected: '0.0175', received: '0.01' } }],
    ] as const) {
      it(`funding evidence (${label}): no re-quote, the expired order is handed back`, async () => {
        mockUpstream({ ...expiredRow, ...evidence }, () => { throw new Error('/checkout must not be called') })
        const { status, json } = await post(handleCreateInvoice, { payment_id: LINK, source: BNB }, env())
        expect(checkoutCalls).toHaveLength(0)
        expect(status).toBe(200)
        expect(json.quoteRefreshed).toBeUndefined()
        expect(json.quoteExpired).toBe(true)
      })
    }

    it('upstream payinAlreadyDetected: PAYMENT_DETECTED, nothing payable', async () => {
      mockUpstream(expiredRow, () => new Response(JSON.stringify({
        error: { code: 'payinAlreadyDetected', message: 'a late native payin was already detected' },
      }), { status: 409 }))
      const { status, json } = await post(handleCreateInvoice, { payment_id: LINK, source: BNB }, env())
      expect(status).toBe(409)
      expect(json.code).toBe('PAYMENT_DETECTED')
      expect(json.paymentLink).toBeUndefined()
      expect(json.raw).toBeUndefined()
    })

    it('upstream refuses (NATIVE_ROTATION off): old order, quoteExpired, quoteRefreshFailed, no source mismatch', async () => {
      mockUpstream(expiredRow, () => new Response(JSON.stringify({
        error: { code: 'invalidRequest', message: 'Native coin rotation is not enabled' },
      }), { status: 400 }))
      const { status, json } = await post(handleCreateInvoice, { payment_id: LINK, source: BNB }, env())
      expect(status).toBe(200)
      expect(checkoutCalls).toHaveLength(1)
      expect(json).toMatchObject({
        reused: true, quoteRefreshFailed: true, quoteExpired: true, paymentLink: 'https://pay.rozo.ai/old', source: BNB,
      })
      expect(json.sourceMismatch).toBeUndefined()
      expect(json.quoteRefreshed).toBeUndefined()
      expect(json.warnings.some((w: string) => w.includes('could not be made (native_not_rotatable'))).toBe(true)
    })

    it('lost /checkout response, re-read shows a live lock: quoteRefreshed from the re-read row', async () => {
      mockUpstream(expiredRow, () => { throw new TypeError('network connection lost') }, () => requotedRow)
      const { status, json } = await post(handleCreateInvoice, { payment_id: LINK, source: BNB }, env())
      expect(status).toBe(200)
      expect(refetchCalls).toBe(1)
      expect(json).toMatchObject({ quoteRefreshed: true, paymentLink: 'https://pay.rozo.ai/requoted' })
      expect(json.raw.source.receiverAddress).toBe('0xNEWLEG')
      expect(json.quoteRefreshFailed).toBeUndefined()
    })

    it('lost /checkout response, re-read still expired: quoteRefreshFailed, never quoteRefreshed', async () => {
      mockUpstream(expiredRow, () => { throw new TypeError('network connection lost') })
      const { status, json } = await post(handleCreateInvoice, { payment_id: LINK, source: BNB }, env())
      expect(status).toBe(200)
      expect(refetchCalls).toBe(1)
      expect(json).toMatchObject({ quoteRefreshFailed: true, quoteExpired: true })
      expect(json.quoteRefreshed).toBeUndefined()
      expect(json.sourceMismatch).toBeUndefined()
    })

    for (const [label, reread] of [
      ['a source tx hash', { ...expiredRow, source: { ...expiredRow.source, txHash: '0xpaid' } }],
      ['an amount received', { ...expiredRow, source: { ...expiredRow.source, amountReceived: '0.0175' } }],
      ['an amount mismatch', { ...expiredRow, amountMismatch: { received: '0.01' } }],
      ['a txHash on a refreshed row', { ...requotedRow, source: { ...requotedRow.source, txHash: '0xpaid' } }],
    ] as const) {
      it(`failed /checkout, re-read shows ${label}: PAYMENT_DETECTED, nothing payable`, async () => {
        mockUpstream(expiredRow, () => new Response('upstream exploded', { status: 500 }), () => reread)
        const { status, json } = await post(handleCreateInvoice, { payment_id: LINK, source: BNB }, env())
        expect(refetchCalls).toBe(1)
        expect(status).toBe(409)
        expect(json.code).toBe('PAYMENT_DETECTED')
        expect(json.paymentLink).toBeUndefined()
        expect(json.raw).toBeUndefined()
        expect(json.quoteRefreshed).toBeUndefined()
      })
    }

    for (const [label, lock] of [['missing', undefined], ['malformed', 'not-a-date'], ['still expired', PAST]] as const) {
      it(`/checkout 200 but the returned lock is ${label}: never quoteRefreshed`, async () => {
        mockUpstream(expiredRow, () => new Response(JSON.stringify({ ...requotedRow, quoteExpiresAt: lock }), { status: 200 }))
        const { status, json } = await post(handleCreateInvoice, { payment_id: LINK, source: BNB }, env())
        expect(status).toBe(200)
        expect(json.quoteRefreshed).toBeUndefined()
        expect(json.quoteRefreshFailed).toBe(true)
        expect(json.warnings.some((w: string) => w.includes('(quote_not_refreshed)'))).toBe(true)
      })
      it(`lost /checkout response, re-read lock ${label}: never quoteRefreshed`, async () => {
        mockUpstream(expiredRow, () => { throw new TypeError('lost') }, () => ({ ...requotedRow, quoteExpiresAt: lock }))
        const { status, json } = await post(handleCreateInvoice, { payment_id: LINK, source: BNB }, env())
        expect(status).toBe(200)
        expect(json.quoteRefreshed).toBeUndefined()
        expect(json.quoteRefreshFailed).toBe(true)
      })
    }

    it('lost /checkout response and the re-read fails: 502, nothing payable', async () => {
      mockUpstream(
        expiredRow,
        () => { throw new TypeError('network connection lost') },
        () => new Response('down', { status: 503 }),
      )
      const { status, json } = await post(handleCreateInvoice, { payment_id: LINK, source: BNB }, env())
      expect(status).toBe(502)
      expect(json.code).toBe('INTENTS_API_FAILED')
      expect(json.paymentLink).toBeUndefined()
    })

    it('re-read shows the order left payment_unpaid: ORDER_ALREADY_ACTIVE', async () => {
      mockUpstream(
        expiredRow,
        () => new Response('upstream exploded', { status: 500 }),
        () => ({ ...expiredRow, status: 'payment_payin_completed' }),
      )
      const { status, json } = await post(handleCreateInvoice, { payment_id: LINK, source: BNB }, env())
      expect(status).toBe(409)
      expect(json.error.code).toBe('ORDER_ALREADY_ACTIVE')
    })

    it('another source with keepExistingSource: the dead quote no longer blocks the rotation', async () => {
      mockUpstream(expiredRow, () => new Response(JSON.stringify({ ...stableRow, paymentLink: 'https://pay.rozo.ai/usdc' }), { status: 200 }))
      const { status, json } = await post(handleCreateInvoice, {
        payment_id: LINK, source: { chainId: '8453', tokenSymbol: 'USDC' }, keepExistingSource: true,
      }, env())
      expect(status).toBe(200)
      expect(checkoutCalls).toEqual([{ source: { chainId: '8453', tokenSymbol: 'USDC' } }])
      expect(json).toMatchObject({ sourceRotated: true, paymentLink: 'https://pay.rozo.ai/usdc' })
      expect(json.quoteRefreshed).toBeUndefined()
    })
  })

  it('a non-Lightning checkoutNotAllowed keeps its own label', async () => {
    mockUpstream(stableRow, () => new Response(JSON.stringify({ error: { code: 'checkoutNotAllowed', message: 'eurc' } }), { status: 400 }))
    const { json } = await post(handleCreateInvoice, {
      payment_id: LINK, source: { chainId: '56', tokenSymbol: 'BNB' },
    }, env())
    expect(json.sourceMismatch).toBe(true)
    expect(json.warnings.some((w: string) => w.includes('(checkoutNotAllowed)'))).toBe(true)
  })

  it('Lightning rotation refused and the re-read fails: 502, nothing payable (/checkout was called)', async () => {
    mockUpstream(
      lightningRow,
      () => new Response(JSON.stringify({ error: { code: 'checkoutNotAllowed', message: 'off' } }), { status: 400 }),
      () => new Response('down', { status: 503 }),
    )
    const { status, json } = await post(handleCreateInvoice, {
      payment_id: LINK, source: { chainId: '8453', tokenSymbol: 'USDC' },
    }, envLnOut())
    expect(status).toBe(502)
    expect(json.code).toBe('INTENTS_API_FAILED')
    expect(json.paymentLink).toBeUndefined()
  })
})
