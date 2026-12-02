// Plan one quote: a pasted bill is verified server-side and quoted in separate
// parts. With today's configuration every quote is non-collectable and no
// collection link is ever returned.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleInvoiceDetails } from '../src/routes/invoice-details'
import { handleCreateInvoice } from '../src/routes/create-invoice'
import { hostedInvoice, verifyHostedInvoice } from '../src/routes/hosted-invoice'
import { buildHostedQuote, HOSTED_QUOTE_CONFIG, MIN_BUYER_WINDOW_MS, PAYOUT_WINDOW_MS, type QuoteConfig, type VerifiedHostedInvoice } from '../src/routes/hosted-quote'
import { detectProvider } from '../src/routes/pay-invoice-admin'
import type { Env } from '../src/index'
import { simulatedPayout } from './helpers/hosted-fulfilment-sim'

// BIP173 test vector, not a wallet we control or pay.
const PAYEE = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'
const NC = 'https://btcpay.namecheap.com/i/FakeInvoice123'
const unpaidModel = {
  invoiceId: 'FakeInvoice123', status: 'New', invoiceCurrency: 'USD', orderAmountFiat: '$1.00',
  orderAmount: '0.00001666', due: '0.00001767', networkFee: 0.00000101,
  paymentMethodId: 'BTC-CHAIN', expirationSeconds: 899, address: PAYEE,
}
const page = (model: object) => new Response('<script>\n const initialSrvModel = ' + JSON.stringify(model) + ';\n</script>', { headers: { 'content-type': 'text/html' } })

function endpoint() {
  const kv = new Map<string, string>()
  const env = { MPP_STORE: { get: (k: string) => kv.get(k), put: (k: string, v: string) => kv.set(k, v) } } as unknown as Env
  return (url: string) => handleInvoiceDetails(new Request('https://test.invalid', { method: 'POST', body: JSON.stringify({ url }) }), env)
}
const noLink = (body: unknown) => expect(JSON.stringify(body)).not.toMatch(/paymentLink|payment_link|checkoutUrl|"link"|rozo\.ai\/pay|checkout\.rozo\.ai/i)
afterEach(() => vi.unstubAllGlobals())

const facts = (over: Partial<VerifiedHostedInvoice> = {}): VerifiedHostedInvoice => ({
  provider: 'btcpay', trusted: true, state: 'unpaid', payee: PAYEE, asset: 'BTC', network: 'Bitcoin',
  amountDue: '0.00001767', merchantAmount: { amount: '1.00', currency: 'USD' },
  gatewayFeeIncluded: { amount: '0.00000101', currency: 'BTC' },
  deadline: new Date(Date.parse('2026-12-02T00:15:00Z')).toISOString(), ...over,
})
const NOW = Date.parse('2026-12-02T00:00:00Z')
const open: QuoteConfig = { fulfilmentEnabled: true, serviceFee: { amount: '0.00000100', currency: 'BTC' }, payout: simulatedPayout().adapter }

describe('Namecheap BTCPay verified quote', () => {
  it('quotes an unpaid production-shaped bill as separate parts and blocks collection today', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(page(unpaidModel)))
    const res = await endpoint()(NC)
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body.quote).toMatchObject({
      provider: 'btcpay', linkKind: 'invoice', status: 'unpaid', payeeMasked: 'bc1qw5...f3t4',
      merchantAmount: { amount: '1.00', currency: 'USD' },
      gatewayFeeIncluded: { amount: '0.00000101', currency: 'BTC' },
      amountDue: { amount: '0.00001767', asset: 'BTC', network: 'Bitcoin' },
      payoutCost: null, rozoServiceFee: null, buyerTotal: null, collectable: false,
      blockers: ['PAYOUT_CHANNEL_NOT_APPROVED', 'SERVICE_FEE_NOT_APPROVED', 'FULFILMENT_DISABLED'],
    })
    expect(Date.parse(body.quote.merchantDeadline) - Date.parse(body.quote.quoteValidUntil)).toBe(PAYOUT_WINDOW_MS)
    expect(JSON.stringify(body)).not.toContain(PAYEE)
    expect(JSON.stringify(body)).not.toContain(NC)
    noLink(body)
  })

  it('never encodes a service fee or payout channel in production config', () => {
    expect(HOSTED_QUOTE_CONFIG).toEqual({ fulfilmentEnabled: false, serviceFee: null, payout: null })
    expect(Object.isFrozen(HOSTED_QUOTE_CONFIG)).toBe(true)
  })

  it('is collectable only when every part is known and every gate is open', () => {
    const q = buildHostedQuote(facts(), open, NOW)
    expect(q).toMatchObject({ collectable: true, blockers: [], payoutCost: { amount: '0.00000200', currency: 'BTC' },
      rozoServiceFee: { amount: '0.00000100', currency: 'BTC' }, buyerTotal: { amount: '0.00002067', currency: 'BTC' } })
    expect(buildHostedQuote(facts(), { ...open, serviceFee: { amount: '0.05', currency: 'USD' } }, NOW))
      .toMatchObject({ collectable: false, buyerTotal: null, blockers: ['FIELD_MISSING:buyerTotal'] })
    expect(buildHostedQuote(facts(), { ...open, fulfilmentEnabled: false }, NOW).blockers).toEqual(['FULFILMENT_DISABLED'])
  })

  it.each([
    ['expired', facts({ state: 'expired', deadline: null }), ['STATUS_NOT_UNPAID', 'DEADLINE_UNKNOWN']],
    ['paid', facts({ state: 'paid' }), ['STATUS_NOT_UNPAID']],
    ['partially paid', facts({ state: 'partially_paid' }), ['STATUS_NOT_UNPAID']],
    ['untrusted', facts({ trusted: false }), ['UNTRUSTED_SOURCE']],
    ['no payee', facts({ payee: null }), ['FIELD_MISSING:payee']],
    ['bad checksum payee', facts({ payee: PAYEE.slice(0, -1) + '5' }), ['FIELD_MISSING:payee']],
    ['no amount', facts({ amountDue: null }), ['FIELD_MISSING:amountDue']],
    ['sub-satoshi amount', facts({ amountDue: '0.000017671' }), ['FIELD_MISSING:amountDue']],
    ['no face value', facts({ merchantAmount: null }), ['FIELD_MISSING:merchantAmount']],
    ['near expiry', facts({ deadline: new Date(NOW + PAYOUT_WINDOW_MS + MIN_BUYER_WINDOW_MS - 1).toISOString() }), ['DEADLINE_TOO_CLOSE']],
  ] as const)('blocks %s', (_name, input, expected) => {
    const q = buildHostedQuote(input, open, NOW)
    expect(q.collectable).toBe(false)
    for (const code of expected) expect(q.blockers).toContain(code)
  })

  it('reads the payee and identity from the registered checkout, then rechecks it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(page({ ...unpaidModel, paid: '0.00000500' })))
    const target = hostedInvoice(NC)!
    expect(await verifyHostedInvoice(target)).toMatchObject({ trusted: true, payee: PAYEE, state: 'partially_paid', amountDue: '0.00001767' })
    // A complete invoice with a paid amount stays paid and reports what was paid.
    for (const status of ['Complete', 'Confirmed']) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(page({ ...unpaidModel, status, due: '0', paid: '0.00001767' })))
      expect(await verifyHostedInvoice(target)).toMatchObject({ trusted: true, state: 'paid', paidAmount: '0.00001767' })
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ...unpaidModel, invoiceId: 'Other' })))
    expect(await verifyHostedInvoice(target)).toMatchObject({ trusted: false })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('no', { status: 503 })))
    expect(await verifyHostedInvoice(target)).toBeNull()
  })

  it('quotes an expired bill as not collectable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(page({ ...unpaidModel, status: 'Expired', expirationSeconds: 0 })))
    const body = await (await endpoint()(NC)).json()
    expect(body.quote).toMatchObject({ status: 'expired', merchantDeadline: null, quoteValidUntil: null, collectable: false })
    expect(body.quote.blockers).toEqual(expect.arrayContaining(['STATUS_NOT_UNPAID', 'DEADLINE_UNKNOWN']))
  })
})

describe('Bitrefill link kinds', () => {
  const id = '00000000-0000-4000-8000-000000000003'
  it.each([
    ['payment invoice', `https://www.bitrefill.com/checkout/${id}`, 'invoice', 'UNTRUSTED_SOURCE'],
    ['product page', 'https://www.bitrefill.com/us/en/gift-cards/netflix-usa/', 'product_page', 'LINK_KIND_PRODUCT_PAGE'],
    ['private checkout fragment', `https://www.bitrefill.com/checkout/${id}#fixture-secret`, 'private_claim', 'LINK_KIND_PRIVATE_CLAIM'],
    ['private checkout query', `https://www.bitrefill.com/checkout/${id}?token=fixture-secret`, 'private_claim', 'LINK_KIND_PRIVATE_CLAIM'],
    ['gift link', 'https://www.bitrefill.com/gift/fixture-secret', 'private_claim', 'LINK_KIND_PRIVATE_CLAIM'],
    ['redeem link', 'https://bitrefill.com/en/us/redeem/fixture-secret', 'private_claim', 'LINK_KIND_PRIVATE_CLAIM'],
  ])('%s is classified by pattern only and never fetched', async (_name, url, kind, blocker) => {
    const read = vi.fn()
    vi.stubGlobal('fetch', read)
    const res = await endpoint()(url)
    const body = await res.json()
    expect(res.status).toBe(422)
    expect(body).toMatchObject({ ok: false, provider: 'bitrefill', code: 'BITREFILL_UNVERIFIED', linkKind: kind,
      quote: { linkKind: kind, collectable: false, blockers: [blocker], amountDue: null, buyerTotal: null } })
    expect(JSON.stringify(body)).not.toContain('fixture-secret')
    noLink(body)
    expect(read).toHaveBeenCalledTimes(0)
  })
})

describe('regression and boundaries', () => {
  it('leaves Coinbase and Stripe recognition to the existing resolvers', () => {
    for (const url of [
      'https://payments.coinbase.com/payment-links/pl_01ABCdef',
      'https://payments.coinbase.com/payment-sessions/paymentSession_01ABCdef',
      'https://crypto.stripe.com/pay/CDMTestBlob_ABC123xyz',
    ]) expect(hostedInvoice(url)).toBeNull()
    expect(detectProvider('https://payments.coinbase.com/payment-links/pl_01ABCdef')).toBe('coinbase')
    expect(detectProvider('https://payments.coinbase.com/payment-sessions/paymentSession_01ABCdef')).toBe('coinbase')
    expect(detectProvider('https://crypto.stripe.com/pay/CDMTestBlob_ABC123xyz')).toBe('stripe_crypto')
  })

  it('keeps the CoinGate response free of a quote', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ status: 'new', price: { amount: '12.35', currency: { symbol: 'EUR' } } })))
    const res = await endpoint()('https://pay.coingate.com/invoice/00000000-0000-4000-8000-000000000001')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    const body = await res.json()
    expect(body).toMatchObject({ ok: true, invoice: { provider: 'coingate', state: 'unpaid', payable: false } })
    expect(body).not.toHaveProperty('quote')
  })

  it.each([
    'https://btcpay.namecheap.com.example/i/FakeInvoice123',
    'https://btcpay.example.com/i/FakeInvoice123',
    'https://www.bitrefill.com.example/checkout/00000000-0000-4000-8000-000000000003',
  ])('does not contact unregistered origin %s', async (url) => {
    const read = vi.fn()
    vi.stubGlobal('fetch', read)
    expect((await endpoint()(url)).status).toBe(400)
    expect(read).toHaveBeenCalledTimes(0)
  })

  it.each([NC, 'https://www.bitrefill.com/checkout/00000000-0000-4000-8000-000000000003'])('create-invoice issues no collection link for %s', async (url) => {
    const read = vi.fn()
    vi.stubGlobal('fetch', read)
    const res = await handleCreateInvoice(new Request('https://mpp.test/create-invoice', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }),
    }), { MPP_STORE: { get: async () => null, put: async () => {} } } as unknown as Env)
    expect(res.status).toBeGreaterThanOrEqual(400)
    noLink(await res.json())
    expect(read).toHaveBeenCalledTimes(0)
  })
})
