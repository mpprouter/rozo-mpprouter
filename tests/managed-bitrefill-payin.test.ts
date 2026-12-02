import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import {
  createBoundInvoicePayin,
  readBoundInvoiceSettlement,
  reserveManagedInvoice,
  getManagedFundingProgress,
} from '../src/managed-bitrefill/payin'
import { verifyBitrefillOrder } from '../src/routes/bitrefill-settle'
import { handleCreateInvoice } from '../src/routes/create-invoice'

afterEach(() => vi.restoreAllMocks())

function fixture() {
  const records = new Map<string, string>()
  const env = {
    ROZO_INTENTS_API_KEY: 'mock-intents',
    PAYINVOICE_ADMIN_SECRET: 'mock-binding',
    BITREFILL_FUNDER_ALLOWED_INVOICES: '*',
    BITREFILL_ENABLED: 'true',
    BITREFILL_FUNDER_SEND_ENABLED: 'true',
    BITREFILL_PROCUREMENT_ENABLED: 'true',
    BITREFILL_API_KEY: 'test',
    BITREFILL_MANAGED_MAX_USD: '30',
    BITREFILL_MANAGED_DAILY_USD: '60',
    BITREFILL_MANAGED_DAILY_COUNT: '2',
    BITREFILL_MANAGED_RETENTION_DAYS: '1',
    BITREFILL_MANAGED_FEE_BPS: '100',
    BITREFILL_MANAGED_PRODUCTS: 'steam-usa',
    BITREFILL_MANAGED_OWNERS: 'test',
    BITREFILL_MANAGED_DELIVERY_KEY: btoa('x'.repeat(32)),
    ATOMIC_STORE: makeAtomicStoreMock(),
    MPP_STORE: { get: async (k: string) => records.get(k) ?? null },
  } as unknown as Env
  const invoice = {
    invoiceId: crypto.randomUUID(),
    amount: '20',
    address: '0x' + '11'.repeat(20),
    expiresAt: new Date(Date.now() + 40 * 60_000).toISOString(),
  }
  const source = { chainId: '8453', tokenSymbol: 'USDC' }
  const localId = crypto.randomUUID()
  const paymentId = crypto.randomUUID()
  let order: any
  let wire: ((o: any) => string) | null = null
  let posts = 0
  const post = async (managedId = localId) => {
    await reserveManagedInvoice(env, invoice, managedId)
    return createBoundInvoicePayin(env, new Request('https://checkout.test'), invoice, source, managedId)
  }
  const merchantRef = 'bitrefill_' + invoice.invoiceId
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname.includes('/payments/order/')) {
      if (order && url.pathname.endsWith('/merchant_openrouter/' + merchantRef)) return Response.json(order)
      return Response.json({ error: { code: 'paymentNotFound' } }, { status: 404 })
    }
    if (url.pathname.endsWith('/payments/' + paymentId)) {
      // A test may serve exact wire bytes (JSON number tokens).
      if (wire) return new Response(wire(order), { headers: { 'content-type': 'application/json' } })
      return Response.json(order)
    }
    if (url.pathname.endsWith('/payment-api/') && init?.method === 'POST') {
      posts++
      const body = JSON.parse(String(init.body))
      order = {
        ...body,
        id: paymentId,
        status: 'payment_unpaid',
        expiresAt: invoice.expiresAt,
        source: { ...body.source, amount: '20.4', receiverAddress: '0x' + '22'.repeat(20) },
      }
      return Response.json(order)
    }
    throw new Error('unexpected fetch')
  })
  function upstreamCompleted(received: string) {
    order.status = 'payment_payout_completed'
    order.source.amountReceived = received
    order.destination.txHash = '0x' + '22'.repeat(32)
  }
  function merchantPaid() {
    records.set(
      'invoice-fulfillment:' + merchantRef,
      JSON.stringify({
        status: 'paid',
        rozoPaymentId: paymentId,
        bitrefill: { invoiceId: invoice.invoiceId, address: invoice.address, amountAtomic: '20000000' },
      }),
    )
  }
  return {
    env,
    invoice,
    source,
    localId,
    paymentId,
    merchantRef,
    post,
    upstreamCompleted,
    merchantPaid,
    get order() {
      return order
    },
    setWire(fn: ((o: any) => string) | null) {
      wire = fn
    },
    get posts() {
      return posts
    },
  }
}

describe('managed order funding', () => {
  it('binds the deposit, adds the existing fee and only resumes the original managed checkout', async () => {
    const f = fixture()
    const first = await f.post()
    expect(first.total).toBe('20.2')
    expect(first.source).toEqual({ ...f.source, amount: '20.4', receiverAddress: '0x' + '22'.repeat(20) })
    expect(await f.post()).toEqual(first)
    await expect(f.post(crypto.randomUUID())).rejects.toMatchObject({ code: 'INVOICE_CLAIMED' })
    const publicReq = new Request('https://checkout.test/create-invoice', {
      method: 'POST',
      body: JSON.stringify({ provider: 'bitrefill', bitrefill: f.invoice, source: f.source }),
    })
    const refused = await handleCreateInvoice(publicReq, f.env)
    expect(refused.status).toBe(409)
    expect(await refused.json()).not.toHaveProperty('source')
    expect(f.posts).toBe(1)
  })

  it('reserves a newly quoted invoice against both public checkout models before the user chooses a source', async () => {
    const f = fixture()
    await reserveManagedInvoice(f.env, f.invoice, f.localId)
    await expect(reserveManagedInvoice(f.env, f.invoice, crypto.randomUUID())).rejects.toMatchObject({
      code: 'INVOICE_CLAIMED',
    })
    for (const enabled of ['true', 'false']) {
      f.env.BITREFILL_FUNDER_SEND_ENABLED = enabled
      f.env.ROZO_BITREFILL_API_KEY = 'mock-legacy-intents'
      const req = new Request('https://checkout.test/create-invoice', {
        method: 'POST',
        body: JSON.stringify({ provider: 'bitrefill', bitrefill: f.invoice, source: f.source }),
      })
      expect((await handleCreateInvoice(req, f.env)).status).toBe(409)
    }
    expect(f.posts).toBe(0)
  })

  it('accepts only a preclaimed managed order when public checkout is disabled', async () => {
    const f = fixture()
    f.env.BITREFILL_ENABLED = 'false'
    f.env.BITREFILL_FUNDER_ALLOWED_INVOICES = ''
    await expect(
      createBoundInvoicePayin(f.env, new Request('https://test.invalid'), f.invoice, f.source, f.localId),
    ).rejects.toMatchObject({ code: 'BITREFILL_INVOICE_NOT_ALLOWED' })
    const deposit = await f.post()
    expect(deposit.total).toBe('20.2')
  })

  it('expires only an upstream-confirmed expired order without a credited payment', async () => {
    const f = fixture()
    await f.post()
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(f.invoice.expiresAt) + 16 * 60_000)
    f.order.status = 'payment_expired'
    expect(await readBoundInvoiceSettlement(f.env, f.invoice, f.paymentId, f.localId)).toBe('expired')
    f.order.source.amountReceived = '10'
    expect(await readBoundInvoiceSettlement(f.env, f.invoice, f.paymentId, f.localId)).toBe('manual')
    f.upstreamCompleted('20.4')
    f.merchantPaid()
    expect(await readBoundInvoiceSettlement(f.env, f.invoice, f.paymentId, f.localId)).toBe('paid')
  })

  it('only offers a top-up for a confirmed order-bound shortfall explicitly accepted by upstream', async () => {
    const f = fixture()
    await f.post()
    const progress = () => getManagedFundingProgress(f.env, f.invoice, f.paymentId, f.localId)
    expect(await progress()).toMatchObject({ due: '20.4', received: '0', remaining: '20.4', canTopUp: false })
    f.order.source.txHash = 'mock-seen'
    expect(await progress()).toBeNull()
    delete f.order.source.txHash
    f.order.amountMismatch = {
      direction: 'underpay',
      expectedAmount: '20.4',
      receivedAmount: '19.4',
      remainingAmount: '1',
      currency: 'USDC',
      reviewed: false,
    }
    expect(await progress()).toMatchObject({ received: '19.4', remaining: '1', excess: '0', canTopUp: false })
    f.order.amountMismatch.canTopUp = true
    expect(await progress()).toMatchObject({ canTopUp: true })
    expect(await getManagedFundingProgress(f.env, f.invoice, f.paymentId, crypto.randomUUID())).toBeNull()
    f.order.expiresAt = new Date(Date.now() - 1000).toISOString()
    expect(await progress()).toMatchObject({ canTopUp: false })
    delete f.order.amountMismatch
    f.upstreamCompleted('21.1')
    expect(await progress()).toMatchObject({
      remaining: '0',
      received: '21.1',
      excess: '0.7',
      canTopUp: false,
    })
    f.order.source.receiverAddress = 'different_address'
    expect(await progress()).toBeNull()
  })

  it('requires exact source funding even if the upstream exactOut order used underpayment tolerance', async () => {
    const f = fixture()
    await f.post()
    f.upstreamCompleted('20.399999999999999999')
    expect(await verifyBitrefillOrder(f.env, f.merchantRef, f.paymentId)).toMatchObject({
      ok: false,
      terminal: false,
    })
    // Decimal JSON numbers from PostgREST must be read by their original
    // lexeme, not rounded through the JavaScript Number constructor.
    f.order.source.amountReceived = 20.4
    expect((await verifyBitrefillOrder(f.env, f.merchantRef, f.paymentId)).ok).toBe(true)
    f.upstreamCompleted('20.4')
    expect(await verifyBitrefillOrder(f.env, f.merchantRef, f.paymentId)).toMatchObject({
      ok: true,
      managed: true,
    })
    f.upstreamCompleted('21')
    expect(await verifyBitrefillOrder(f.env, f.merchantRef, f.paymentId)).toMatchObject({
      ok: true,
      managedFunding: { due: '20.4', received: '21', excess: '0.6', amountUnit: 'USDC' },
    })
    expect(await readBoundInvoiceSettlement(f.env, f.invoice, f.paymentId, f.localId)).toBe('pending')
    f.merchantPaid()
    expect(await readBoundInvoiceSettlement(f.env, f.invoice, f.paymentId, f.localId)).toBe('paid')
    expect(await readBoundInvoiceSettlement(f.env, f.invoice, f.paymentId, crypto.randomUUID())).toBe(
      'manual',
    )
    for (const field of ['BITREFILL_API_KEY', 'BITREFILL_MANAGED_MAX_USD', 'BITREFILL_MANAGED_DAILY_USD',
      'BITREFILL_MANAGED_DAILY_COUNT', 'BITREFILL_MANAGED_FEE_BPS', 'BITREFILL_MANAGED_OWNERS',
      'BITREFILL_MANAGED_PRODUCTS', 'BITREFILL_MANAGED_RETENTION_DAYS', 'BITREFILL_MANAGED_DELIVERY_KEY'] as const) {
      const original = f.env[field]
      delete f.env[field]
      expect((await verifyBitrefillOrder(f.env, f.merchantRef, f.paymentId)).ok, field).toBe(false)
      expect(await readBoundInvoiceSettlement(f.env, f.invoice, f.paymentId, f.localId)).toBe('paid')
      f.env[field] = original
    }
    f.env.BITREFILL_PROCUREMENT_ENABLED = 'false'
    expect((await verifyBitrefillOrder(f.env, f.merchantRef, f.paymentId)).ok).toBe(false)
  })

  it('reads a JSON-number shortfall by its wire token, and waits when the runtime cannot', async () => {
    const f = fixture()
    await f.post()
    f.upstreamCompleted('20.4')
    // 20.399999999999999999 is one 1e-18 unit short; as a JS number it is 20.4.
    f.setWire((o) =>
      JSON.stringify(o).replace('"amountReceived":"20.4"', '"amountReceived":20.399999999999999999'),
    )
    expect(await verifyBitrefillOrder(f.env, f.merchantRef, f.paymentId)).toEqual({
      ok: false,
      terminal: false,
      reason: 'full managed source amount not confirmed',
    })
    f.setWire((o) => JSON.stringify(o).replace('"amountReceived":"20.4"', '"amountReceived":20.4'))
    expect(await verifyBitrefillOrder(f.env, f.merchantRef, f.paymentId)).toMatchObject({ ok: true, managed: true })
    // Without JSON.parse source text a number token cannot be trusted: the
    // managed gate waits (not terminal, never manual) instead of comparing a
    // rounded value.
    const original = JSON.parse
    const spy = vi.spyOn(JSON, 'parse').mockImplementation(function (text: string, reviver?: any) {
      if (!reviver) return original(text)
      return original(text, function (this: unknown, k: string, v: unknown) {
        return reviver.call(this, k, v)
      })
    } as typeof JSON.parse)
    try {
      expect(await verifyBitrefillOrder(f.env, f.merchantRef, f.paymentId)).toEqual({
        ok: false,
        terminal: false,
        reason: 'managed exact amounts unavailable',
      })
      expect(await readBoundInvoiceSettlement(f.env, f.invoice, f.paymentId, f.localId)).toBe('pending')
    } finally {
      spy.mockRestore()
    }
  })
})
