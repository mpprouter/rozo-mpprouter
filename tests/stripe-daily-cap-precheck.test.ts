/**
 * Stripe daily cap pre-check at quote and create time (founder 2026-12-07).
 *
 * Before this, quote-invoice and create-invoice never looked at the Stripe
 * daily cap: an invoice above today's remaining allowance got an order and a
 * deposit address, the customer paid, and only then did settlement refuse to
 * sign, leaving the money with us for manual handling. Now both refuse first
 * with 422 STRIPE_DAILY_LIMIT_REACHED, and create makes no intents order.
 *
 * The check reads the same 'stripe' ledger and cap that reserveDailySpend
 * uses (STRIPE_FULFILLMENT_DAILY_CAP_USD, code default $120). Coinbase and
 * other providers never read it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleCreateInvoice } from '../src/routes/create-invoice'
import { handleQuoteInvoice } from '../src/routes/pay-invoice-admin'
import { casUpdate } from '../src/routes/stripe-atomic'
import { checkStripeDailyHeadroom, dailySpentKey, emptyStripeRecord, stripeKvKey } from '../src/routes/stripe-fulfillment'
import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'

const STRIPE_URL = 'https://crypto.stripe.com/pay/CDMCapPrecheckBlob_XYZ'
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const COINBASE_ID = 'paymentSession_cap_precheck_test'
// The Stripe test invoice is $10.00 (payment_details.amount is in cents).
const INVOICE_ATOMIC = 10_000_000n

function makeKvStub() {
  const store = new Map<string, string>()
  return {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
  }
}

function makeEnv(cap?: string): Env {
  return {
    PAYINVOICE_ADMIN_SECRET: 'test-admin-secret',
    ROZO_INTENTS_API_KEY: 'test-key',
    MPP_STORE: makeKvStub(),
    ATOMIC_STORE: makeAtomicStoreMock(),
    INVOICE_CAPABILITY_ENCRYPTION_KEY: Buffer.from(new Uint8Array(32).fill(7)).toString('base64'),
    ...(cap !== undefined ? { STRIPE_FULFILLMENT_DAILY_CAP_USD: cap } : {}),
  } as unknown as Env
}

/** Puts today's Stripe ledger total at `atomic` (6-dp USDC). */
async function setSpentToday(env: Env, atomic: bigint) {
  await casUpdate(env, dailySpentKey(new Date(), 'stripe'), () => ({
    op: 'set', value: atomic.toString(), result: true,
  }))
}

/** Every intents request that would create or hand back an order. */
let intentsCalls: string[] = []
let createdIntent: any = null
/** When set, the Stripe orderId lookup finds this order instead of 404. */
let existingOrder: any = null

let cents = 1000
function installFetchMock() {
  cents = 1000
  intentsCalls = []
  createdIntent = null
  existingOrder = null
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (u.includes('/resume_payin_session')) {
      return Response.json({ sessionId: 'cpis_cap123', clientSecret: 'cs', publishableKey: 'pk', mode: 'pay' })
    }
    if (u.includes('/payin_session')) {
      return Response.json({
        id: 'cpis_cap123',
        state: 'checkout',
        business_name: 'Test Merchant',
        merchant: 'acct_test',
        payment_details: { amount: cents, currency: 'usd' },
        supported_currencies: [{
          id: 'usdc.base', chain_id: 8453, currency_network: 'base', mainnet: true, asset_code: 'usdc',
          currency_minor_units: 6, contract_address: BASE_USDC.toLowerCase(), payment_options: ['wallet_connect'],
        }],
        valid_before: '2999-01-01T00:00:00.000Z',
      })
    }
    // Coinbase quote via agentapi.
    if (u.includes('/quote-invoice')) {
      return Response.json({ invoice: { amount: '9.78' }, merchant: 'OpenRouter, Inc.', linkId: COINBASE_ID })
    }
    if (u.includes('/payments/order/')) {
      intentsCalls.push(`GET ${u}`)
      return existingOrder
        ? Response.json(existingOrder)
        : new Response('{"error":{"code":"paymentNotFound"}}', { status: 404 })
    }
    if (u.includes('/payment-api') && init?.method === 'POST') {
      intentsCalls.push(`POST ${u}`)
      createdIntent = JSON.parse(String(init?.body ?? '{}'))
      return Response.json({ id: 'rozo-pay-1', paymentLink: 'https://pay.rozo.ai/x', expiresAt: '2999-01-01T00:00:00.000Z' })
    }
    if (u.includes('/payment-api')) {
      intentsCalls.push(`GET ${u}`)
      return Response.json({ status: 'payment_unpaid' })
    }
    return new Response('{}', { status: 200 })
  }) as typeof fetch)
}

async function quote(env: Env, body: Record<string, unknown>) {
  const res = await handleQuoteInvoice(
    new Request('https://mpp.test/quote-invoice', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }),
    env,
  )
  return { status: res.status, json: (await res.json()) as any }
}

async function create(env: Env, body: Record<string, unknown>) {
  const res = await handleCreateInvoice(
    new Request('https://mpp.test/create-invoice', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }),
    env,
  )
  return { status: res.status, json: (await res.json()) as any }
}

const STRIPE_CREATE = { url: STRIPE_URL, source: { chainId: '8453', tokenSymbol: 'USDC' } }
const orderCreated = () => intentsCalls.some((c) => c.startsWith('POST'))

function expectRefusal(r: { status: number; json: any }) {
  expect(r.status).toBe(422)
  expect(r.json.code).toBe('STRIPE_DAILY_LIMIT_REACHED')
  expect(r.json.ok).toBe(false)
  expect(r.json.message).toMatch(/cannot be paid right now/)
  expect(r.json.quoteReceipt).toBeUndefined()
  expect(r.json.paymentLink).toBeUndefined()
  // No cap or spend figures for the customer, and never the pay URL.
  const raw = JSON.stringify(r.json)
  expect(raw).not.toMatch(/120|110|200/)
  expect(raw).not.toContain('/pay/')
}

beforeEach(() => installFetchMock())
afterEach(() => vi.restoreAllMocks())

describe('Stripe daily cap pre-check: quote-invoice', () => {
  it('quotes normally when the invoice is well under the remaining allowance', async () => {
    const env = makeEnv('120')
    await setSpentToday(env, 50_000_000n)
    const r = await quote(env, { url: STRIPE_URL })
    expect(r.status).toBe(200)
    expect(r.json.provider).toBe('stripe_crypto')
    expect(r.json.quoteReceipt).toBeTruthy()
  })

  it('quotes when the invoice exactly fills the remaining allowance', async () => {
    const env = makeEnv('120')
    await setSpentToday(env, 110_000_000n)
    const r = await quote(env, { url: STRIPE_URL })
    expect(r.status).toBe(200)
  })

  it('refuses with 422 STRIPE_DAILY_LIMIT_REACHED when the invoice exceeds what is left', async () => {
    const env = makeEnv('120')
    await setSpentToday(env, 110_000_001n)
    expectRefusal(await quote(env, { url: STRIPE_URL }))
  })

  it('uses the $1,200 code default when STRIPE_FULFILLMENT_DAILY_CAP_USD is unset', async () => {
    const env = makeEnv()
    await setSpentToday(env, 1_190_000_000n)
    expect((await quote(env, { url: STRIPE_URL })).status).toBe(200)
    await setSpentToday(env, 1_190_000_001n)
    expectRefusal(await quote(env, { url: STRIPE_URL }))
  })

  it('an explicit STRIPE_FULFILLMENT_DAILY_CAP_USD still overrides the default', async () => {
    const env = makeEnv('200')
    await setSpentToday(env, 190_000_000n)
    expect((await quote(env, { url: STRIPE_URL })).status).toBe(200)
  })

  it('does not refuse the quote for an invoice we already hold an order for (may be paid and counted)', async () => {
    const env = makeEnv('120')
    await casUpdate(env, stripeKvKey('cpis_cap123'), () => ({
      op: 'set', value: JSON.stringify(emptyStripeRecord('cpis_cap123', 'stripe_crypto_cpis_cap123')), result: true,
    }))
    await setSpentToday(env, 120_000_000n)
    const r = await quote(env, { url: STRIPE_URL })
    expect(r.status).toBe(200)
  })

  it('leaves a Coinbase quote alone even when the Stripe ledger is exhausted', async () => {
    const env = makeEnv('120')
    await setSpentToday(env, 500_000_000n)
    const r = await quote(env, { payment_id: COINBASE_ID })
    expect(r.status).toBe(200)
    expect(r.json.merchant).toBe('OpenRouter, Inc.')
  })
})

describe('Stripe daily cap pre-check: create-invoice', () => {
  it('creates the order when under the remaining allowance', async () => {
    const env = makeEnv('120')
    await setSpentToday(env, 50_000_000n)
    const r = await create(env, STRIPE_CREATE)
    expect(r.status).toBe(200)
    expect(orderCreated()).toBe(true)
  })

  it('creates the order when the invoice exactly fills the remaining allowance', async () => {
    const env = makeEnv('120')
    await setSpentToday(env, 110_000_000n)
    const r = await create(env, STRIPE_CREATE)
    expect(r.status).toBe(200)
    expect(orderCreated()).toBe(true)
  })

  it('refuses over the remaining allowance and creates no intents order', async () => {
    const env = makeEnv('120')
    await setSpentToday(env, 110_000_001n)
    const r = await create(env, STRIPE_CREATE)
    expectRefusal(r)
    expect(orderCreated()).toBe(false)
    expect(createdIntent).toBeNull()
  })

  it('does not hand back an existing unpaid order over the limit either', async () => {
    const env = makeEnv('120')
    // An unpaid, unexpired order already exists for this invoice.
    existingOrder = {
      id: 'rozo-existing', status: 'payment_unpaid', expiresAt: '2999-01-01T00:00:00.000Z',
      paymentLink: 'https://pay.rozo.ai/existing',
      source: { chainId: '8453', tokenSymbol: 'USDC', amount: '10' },
      metadata: { internal: { original: '10', serviceFee: '0', callerPays: '10', feeBps: 0, pricingVersion: 'checkout-web-fee-v3' } },
    }
    // Under the limit it is handed back as before.
    await setSpentToday(env, 50_000_000n)
    const ok = await create(env, STRIPE_CREATE)
    expect(ok.status).toBe(200)
    expect(ok.json.paymentLink).toContain('existing')
    await setSpentToday(env, 110_000_001n)
    const r = await create(env, STRIPE_CREATE)
    expect(r.status).toBe(422)
    expect(r.json.code).toBe('STRIPE_DAILY_LIMIT_REACHED')
    expect(r.json.paymentLink).toBeUndefined()
    expect(orderCreated()).toBe(false)
  })

  it('uses the $1,200 code default when STRIPE_FULFILLMENT_DAILY_CAP_USD is unset', async () => {
    const env = makeEnv()
    await setSpentToday(env, 1_190_000_001n)
    expectRefusal(await create(env, STRIPE_CREATE))
    expect(orderCreated()).toBe(false)
  })

  it('leaves Coinbase create alone even when the Stripe ledger is exhausted', async () => {
    const env = makeEnv('120')
    await setSpentToday(env, 500_000_000n)
    const r = await create(env, { payment_id: COINBASE_ID, source: { chainId: '8453', tokenSymbol: 'USDC' } })
    expect(r.status).toBe(200)
    expect(orderCreated()).toBe(true)
  })
})

describe('checkStripeDailyHeadroom', () => {
  it('fails open (advisory) when the ledger cannot be read', async () => {
    const env = { STRIPE_FULFILLMENT_DAILY_CAP_USD: '120' } as unknown as Env // no ATOMIC_STORE
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const r = await checkStripeDailyHeadroom(env, new Date(), INVOICE_ATOMIC)
    expect(r.ok).toBe(true)
    expect(r.spentAtomic).toBeNull()
    expect(warn).toHaveBeenCalled()
  })

  it('refuses an invoice above the whole cap even when the ledger cannot be read', async () => {
    const env = { STRIPE_FULFILLMENT_DAILY_CAP_USD: '120' } as unknown as Env // no ATOMIC_STORE
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const r = await checkStripeDailyHeadroom(env, new Date(), 120_000_001n)
    expect(r.ok).toBe(false)
  })

  it('reports remaining as cap minus spent, floored at zero', async () => {
    const env = makeEnv('120')
    await setSpentToday(env, 130_000_000n)
    const r = await checkStripeDailyHeadroom(env, new Date(), 1n)
    expect(r.ok).toBe(false)
    expect(r.capAtomic).toBe(120_000_000n)
    expect(r.remainingAtomic).toBe(0n)
  })
})

it('accepts $500 with $700 already spent, rejects one cent more before creating an order', async () => {
  const env = makeEnv()
  await setSpentToday(env, 700_000_000n)
  cents = 50000
  expect((await quote(env, { url: STRIPE_URL })).status).toBe(200)
  cents++
  for (const r of [await quote(env, { url: STRIPE_URL }), await create(env, STRIPE_CREATE)]) {
    expect(r.status).toBe(422)
    expect(r.json.code).toBe('STRIPE_ORDER_LIMIT_REACHED')
    expect(r.json.paymentLink).toBeUndefined()
  }
  expect(orderCreated()).toBe(false)
})
