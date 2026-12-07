/**
 * Per-source customer cap (orderCapUsdFor) with the Coinbase funder ceiling
 * above ORDER_CAP_USD (FUNDER_COINBASE_ORDER_CAP_USD = 5,000).
 *
 * Transparent ZEC goes to 4,999.99 (callerPays, fee included). Every other
 * source keeps its present limit: stablecoins and Lightning ORDER_CAP_USD on
 * the invoice amount (the quantity the funder cap always compared, so an
 * invoice <= 3,500 whose callerPays is a fee above 3,500 is still accepted),
 * other native coins ORDER_CAP_USD on callerPays. Production-like env:
 * FUNDER_TIERS_ENABLED on, CHECKOUT_WEB_FEE_BPS 100.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleCreateInvoice } from '../src/routes/create-invoice'
import { handleQuoteInvoice } from '../src/routes/pay-invoice-admin'
import {
  FUNDER_COINBASE_ORDER_CAP_USD,
  ORDER_CAP_USD,
  SOURCE_ORDER_CAP_USD,
  STABLE_SOURCES,
  ZEC_MAX_USD,
  ZEC_SHIELDED_MAX_USD_DEFAULT,
  nativeMaxUsdFor,
  orderCapUsdFor,
} from '../src/routes/native-sources'
import { FUNDER_COINBASE_ORDER_CAP_ATOMIC, FUNDER_ORDER_CAP_ATOMIC } from '../src/funder-address'
import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'

const T1 = '0x1000000000000000000000000000000000000001'
const T2 = '0x2000000000000000000000000000000000000002'
const T3A = '0x3000000000000000000000000000000000000003'
const T3B = '0x4000000000000000000000000000000000000004'
const TIERS = { FUNDER_TIERS_ENABLED: 'true', FUNDER_T1_ADDRESS: T1, FUNDER_T2_ADDRESS: T2, FUNDER_T3A_ADDRESS: T3A, FUNDER_T3B_ADDRESS: T3B }
const SESSION_ID = 'paymentSession_cap_test'
const ZEC_T1 = 't1Rv4exT7bqhZqi2j7xz8bUHDMxwosrjADU'

function makeKv() {
  const store = new Map<string, string>()
  return {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
  }
}

function makeEnv(over: Record<string, unknown> = {}): Env {
  return {
    PAYINVOICE_ADMIN_SECRET: 'test-admin-secret',
    ROZO_INTENTS_API_KEY: 'test-key',
    ATOMIC_STORE: makeAtomicStoreMock(),
    MPP_STORE: makeKv(),
    INVOICE_CAPABILITY_ENCRYPTION_KEY: Buffer.from(new Uint8Array(32).fill(7)).toString('base64'),
    NATIVE_SOURCES: 'ETH@8453,ETH@1,BNB@56,SOL@900,ETH@42161,POL@137',
    NATIVE_SOURCES_BETA: 'ZEC@9133,BTC@9000',
    ZEC_RAIL: 'custody',
    CHECKOUT_WEB_FEE_BPS: '100',
    ...TIERS,
    ...over,
  } as unknown as Env
}

let quoteAmount = '10.5'
let createdIntent: any = null
let creates = 0
let existingRow: any = null

beforeEach(() => {
  quoteAmount = '10.5'
  createdIntent = null
  creates = 0
  existingRow = null
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (u.includes('payments.coinbase.com/next-api/')) {
      return Response.json({
        paymentSessionId: SESSION_ID,
        status: 'PAYMENT_SESSION_STATUS_CREATED',
        amount: quoteAmount,
        asset: 'usdc',
        expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
        customerDisplay: { merchantName: 'OpenRouter, Inc' },
        target: { paymentTargetWallet: { address: '0x4C3f2E391498e2590bd327a7A1CAA68Dd42c4647', network: 'PAYMENT_TARGET_NETWORK_BASE' } },
      })
    }
    if (u.includes('/quote-invoice')) {
      return Response.json({ invoice: { amount: quoteAmount }, merchant: 'OpenRouter, Inc', linkId: SESSION_ID })
    }
    if (u.includes('/payments/order/')) {
      return existingRow ? Response.json(existingRow) : new Response('{"error":{"code":"paymentNotFound"}}', { status: 404 })
    }
    if (u.includes('/payment-api') && init?.method === 'POST') {
      creates++
      createdIntent = JSON.parse(String(init?.body ?? '{}'))
      const zec = createdIntent?.source?.chainId === '9133'
      return Response.json({
        id: 'rozo-pay-cap',
        provider: zec ? 'rozo' : undefined,
        paymentLink: 'https://pay.rozo.ai/x',
        expiresAt: '2999-01-01T00:00:00.000Z',
        quoteExpiresAt: '2999-01-01T00:00:00.000Z',
        ...(zec ? { source: { chainId: '9133', tokenSymbol: 'ZEC', amount: '120.00000000', receiverAddress: ZEC_T1 } } : {}),
        destination: { chainId: '8453', receiverAddress: createdIntent?.destination?.receiverAddress, tokenSymbol: 'USDC' },
      })
    }
    if (u.includes('/payment-api') && existingRow?.id && u.endsWith(`/payments/${existingRow.id}`)) {
      return Response.json(existingRow)
    }
    if (u.includes('/payment-api')) return Response.json({ status: 'payment_unpaid' })
    return new Response('{}', { status: 200 })
  }) as typeof fetch)
})

afterEach(() => vi.restoreAllMocks())

/** Quote first (the fee needs the signed receipt, like the browser), then create. */
async function create(source: Record<string, unknown>, { env = makeEnv(), query = '', extra = {} }: { env?: Env; query?: string; extra?: Record<string, unknown> } = {}) {
  const q = await handleQuoteInvoice(
    new Request(`https://mpp.test/quote-invoice${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payment_id: SESSION_ID }),
    }),
    env,
  )
  const quoteReceipt = ((await q.json()) as any).quoteReceipt
  const res = await handleCreateInvoice(
    new Request(`https://mpp.test/create-invoice${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payment_id: SESSION_ID, source, quoteReceipt, ...extra }),
    }),
    env,
  )
  return { status: res.status, json: (await res.json()) as any }
}

const BASE_USDC = { chainId: '8453', tokenSymbol: 'USDC' }
const STELLAR_USDC = { chainId: '1500', tokenSymbol: 'USDC' }
const SOL_USDT = { chainId: '900', tokenSymbol: 'USDT' }
const ETH_USDT = { chainId: '1', tokenSymbol: 'USDT' }
const LIGHTNING = { chainId: 'lightning', tokenSymbol: 'BTC' }
const ETH = { chainId: '8453', tokenSymbol: 'ETH' }
const ZEC = { chainId: '9133', tokenSymbol: 'ZEC' }

describe('orderCapUsdFor: one customer-side cap per source', () => {
  it('stablecoins on every chain, Lightning, TRON / TON and unknown sources: ORDER_CAP_USD; no per-source overrides yet', () => {
    expect(SOURCE_ORDER_CAP_USD).toEqual({})
    for (const [chainId, tokens] of Object.entries(STABLE_SOURCES)) {
      for (const t of tokens) expect(orderCapUsdFor(chainId, t), `${t}@${chainId}`).toBe(ORDER_CAP_USD)
    }
    expect(orderCapUsdFor('lightning', 'BTC')).toBe(ORDER_CAP_USD)
    expect(orderCapUsdFor('728126428', 'USDT')).toBe(ORDER_CAP_USD)
    expect(orderCapUsdFor('607', 'USDT')).toBe(ORDER_CAP_USD)
    expect(orderCapUsdFor('8453', 'usdc')).toBe(ORDER_CAP_USD)
  })

  it('native coins: nativeMaxUsdFor (ETH/BNB/SOL/POL at ORDER_CAP_USD, ZEC 4,999.99 on both rails, BTC its own ceiling)', () => {
    for (const c of ['8453', '1', '42161']) expect(orderCapUsdFor(c, 'ETH')).toBe(ORDER_CAP_USD)
    expect(orderCapUsdFor('56', 'BNB')).toBe(ORDER_CAP_USD)
    expect(orderCapUsdFor('900', 'SOL')).toBe(ORDER_CAP_USD)
    expect(orderCapUsdFor('137', 'POL')).toBe(3500)
    expect(orderCapUsdFor('9133', 'ZEC')).toBe(4999.99)
    expect(orderCapUsdFor('9133', 'ZEC', undefined, 'custody')).toBe(4999.99)
    expect(orderCapUsdFor('9000', 'BTC')).toBe(nativeMaxUsdFor('9000', undefined))
    // NATIVE_MAX_USD keeps overriding the other native coins, never ZEC or stablecoins.
    expect(orderCapUsdFor('8453', 'ETH', '100')).toBe(100)
    expect(orderCapUsdFor('9133', 'ZEC', '100')).toBe(ZEC_MAX_USD)
    expect(orderCapUsdFor('8453', 'USDC', '100')).toBe(ORDER_CAP_USD)
  })

  it('the Coinbase funder ceiling is the largest customer-side cap; every other funder kind keeps ORDER_CAP_USD', () => {
    expect(FUNDER_COINBASE_ORDER_CAP_USD).toBe(5000)
    expect(FUNDER_COINBASE_ORDER_CAP_ATOMIC).toBe(5_000_000_000n)
    expect(FUNDER_ORDER_CAP_ATOMIC).toBe(3_500_000_000n)
    expect(ZEC_MAX_USD).toBeLessThan(FUNDER_COINBASE_ORDER_CAP_USD)
    expect(ORDER_CAP_USD).toBeLessThanOrEqual(FUNDER_COINBASE_ORDER_CAP_USD)
    // Shielded ZEC never above the transparent cap.
    expect(Math.min(ZEC_SHIELDED_MAX_USD_DEFAULT, ZEC_MAX_USD)).toBeLessThanOrEqual(ZEC_MAX_USD)
  })
})

describe('create-invoice, production-like env (tiers on, 1% fee)', () => {
  const refusedOverCap = (r: { status: number; json: any }) => {
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('FUNDER_TIER_REFUSED')
    expect(r.json.hint).toBe('over_order_cap')
    expect(creates).toBe(0)
  }

  it.each([
    ['Base USDC', BASE_USDC],
    ['Stellar USDC', STELLAR_USDC],
    ['Solana USDT', SOL_USDT],
    ['Ethereum USDT', ETH_USDT],
    ['Lightning BTC', LIGHTNING],
  ] as const)('%s: invoice 3,600 refused with the over-the-limit answer the checkout already shows, nothing created', async (_n, source) => {
    quoteAmount = '3600'
    refusedOverCap(await create(source))
  })

  it('Base USDC: invoice exactly 3,500 is accepted although callerPays is 3,535 (fee): unchanged from today, receiver T3A', async () => {
    quoteAmount = '3500'
    const r = await create(BASE_USDC)
    expect(r.status).toBe(200)
    expect(Number(r.json.callerPays)).toBe(3535)
    expect(createdIntent.destination.receiverAddress).toBe(T3A)
    expect(creates).toBe(1)
  })

  it('Base USDC: invoice 3,500.000001 refused (cap on the invoice amount, inclusive)', async () => {
    quoteAmount = '3500.000001'
    refusedOverCap(await create(BASE_USDC))
  })

  it('Base USDC: invoice 5,000.01 still refused (by the funder ceiling)', async () => {
    quoteAmount = '5000.01'
    refusedOverCap(await create(BASE_USDC))
  })

  it('ETH: callerPays above 3,500 refused (UNSUPPORTED_SOURCE, unchanged); 3,600 invoice refused too', async () => {
    quoteAmount = '3466' // callerPays 3,500.66
    let r = await create(ETH)
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('UNSUPPORTED_SOURCE')
    expect(r.json.message).toContain('$3500 per invoice')
    quoteAmount = '3600'
    r = await create(ETH)
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('UNSUPPORTED_SOURCE')
    expect(creates).toBe(0)
  })

  it('ZEC: invoice 4,900 (callerPays 4,949) accepted, receiver T3A', async () => {
    quoteAmount = '4900'
    const r = await create(ZEC, { query: '?beta=zec', extra: { refund_address: ZEC_T1 } })
    expect(r.status).toBe(200)
    expect(Number(r.json.callerPays)).toBe(4949)
    expect(createdIntent.destination.receiverAddress).toBe(T3A)
    expect(creates).toBe(1)
  })

  it('ZEC: callerPays 4,999.99 accepted, 5,000.00 refused (no fee)', async () => {
    const env = () => makeEnv({ CHECKOUT_WEB_FEE_BPS: '0' })
    quoteAmount = '4999.99'
    const ok = await create(ZEC, { env: env(), query: '?beta=zec', extra: { refund_address: ZEC_T1 } })
    expect(ok.status).toBe(200)
    expect(createdIntent.destination.receiverAddress).toBe(T3A)
    creates = 0
    quoteAmount = '5000.00'
    const r = await create(ZEC, { env: env(), query: '?beta=zec', extra: { refund_address: ZEC_T1 } })
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('UNSUPPORTED_SOURCE')
    expect(r.json.message).toContain('$4999.99 per invoice')
    expect(creates).toBe(0)
  })

  it('ZEC: invoice 4,951 (callerPays 5,000.51 with fee) refused', async () => {
    quoteAmount = '4951'
    const r = await create(ZEC, { query: '?beta=zec', extra: { refund_address: ZEC_T1 } })
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('UNSUPPORTED_SOURCE')
    expect(creates).toBe(0)
  })

  it('ZEC: an existing unpaid 4,900 order paying T3A is reused, nothing new created', async () => {
    quoteAmount = '4900'
    const first = await create(ZEC, { query: '?beta=zec', extra: { refund_address: ZEC_T1 } })
    expect(first.status).toBe(200)
    existingRow = {
      id: 'rozo-pay-existing',
      orderId: SESSION_ID,
      status: 'payment_unpaid',
      provider: 'rozo',
      paymentLink: 'https://pay.rozo.ai/existing',
      expiresAt: '2999-01-01T01:00:00.000Z',
      quoteExpiresAt: '2999-01-01T01:00:00.000Z',
      source: { chainId: '9133', tokenSymbol: 'ZEC', amount: '120.00000000', receiverAddress: ZEC_T1 },
      destination: { ...createdIntent.destination },
      metadata: { ...createdIntent.metadata },
    }
    creates = 0
    const r = await create(ZEC, { query: '?beta=zec', extra: { refund_address: ZEC_T1 } })
    expect(r.status).toBe(200)
    expect(r.json.reused).toBe(true)
    expect(r.json.rozoPaymentId).toBe('rozo-pay-existing')
    expect(creates).toBe(0)
  })

  it('flag off: stablecoins are now capped too (the funder cap only applied with tiers on)', async () => {
    quoteAmount = '3600'
    const r = await create(BASE_USDC, { env: makeEnv({ FUNDER_TIERS_ENABLED: 'false' }) })
    refusedOverCap(r)
  })
})
