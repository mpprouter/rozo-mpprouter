import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleInvoiceDetails } from '../src/routes/invoice-details'
import { hostedInvoice } from '../src/routes/hosted-invoice'
import type { Env } from '../src/index'

const cg = 'https://pay.coingate.com/invoice/00000000-0000-4000-8000-000000000001'
const nc = 'https://btcpay.namecheap.com/i/FakeInvoice123'
function endpoint() {
  const kv = new Map<string,string>()
  const env = { MPP_STORE: { get: (k: string) => kv.get(k), put: (k: string,v: string) => kv.set(k,v) } } as unknown as Env
  return (url: string) => handleInvoiceDetails(new Request('https://test.invalid', { method: 'POST', body: JSON.stringify({ url }) }), env)
}
afterEach(() => vi.unstubAllGlobals())
for (const [url, provider] of [[cg,'coingate'],[nc,'btcpay']]) {
  describe(provider, () => {
    for (const [raw, state] of [['new','unpaid'],['expired','expired'],['complete',provider === 'btcpay' ? 'paid':'unknown'],['paid',provider === 'btcpay' ? 'confirming':'paid'],['unrecognized','unknown']]) {
      it(raw, async () => {
        const data = provider === 'btcpay'
          ? { status: raw, invoiceCurrency:'USD', orderAmountFiat:'$1.00', due:'0.00001234', paymentMethodId:'BTC-CHAIN', networkFee:'0.00000010', expirationSeconds:90 }
          : { status: raw, price:{currency:{symbol:'EUR'},amount:'12.35'}, expire_at:'2026-12-01T10:00:00Z' }
        vi.stubGlobal('fetch',vi.fn().mockResolvedValue(Response.json(data)))
        const {invoice} = await (await endpoint()(url)).json()
        expect(invoice).toMatchObject({provider, payable:false,state, ...(provider === 'btcpay'
          ? {fiatAmount:'1.00',asset:'BTC',amountDue:'0.00001234',fee:'0.00000010 BTC'}
          : {fiatAmount:'12.35',asset:null,network:null,amountDue:null,fee:null})})
      })
    }
    it('keeps USD face value separate from an explicitly reported fee', async () => {
      const data = provider === 'btcpay'
        ? {status:'new',invoiceCurrency:'USD',orderAmountFiat:'$1.00',paymentMethodId:'BTC-CHAIN',networkFee:1e-7}
        : {status:'new',price:{currency:{symbol:'USD'},amount:'1.00'},fees:[{type:'processing_fee',amount:'0.02',currency:{symbol:'EUR'}}]}
      vi.stubGlobal('fetch',vi.fn().mockResolvedValue(Response.json(data)))
      const invoice = (await (await endpoint()(url)).json()).invoice
      expect(invoice.fiatAmount).toBe('1.00')
      expect(provider === 'btcpay' ? invoice.fee : invoice.processingFee).toBe(provider === 'btcpay' ? '0.0000001 BTC' : '0.02 EUR')
    })
    it('preserves HUF and missing payment selection', async () => {
      vi.stubGlobal('fetch',vi.fn().mockResolvedValue(Response.json({ status:'new',invoiceCurrency:'HUF',orderAmountFiat:'501 HUF',price:{amount:'501',currency:{symbol:'HUF'}} })))
      expect((await (await endpoint()(url)).json()).invoice).toMatchObject({fiatAmount:'501',fiatCurrency:'HUF',network:null,asset:null})
    })
    for (const [status, body, expected] of [[200,'<input type="password">','access_required'],[429,'','rate_limited'],[302,'','unreadable'],[200,'x'.repeat(65537),'unreadable']] as const) {
      it('rejects upstream '+status+' '+expected, async () => {
        const read = vi.fn().mockResolvedValue(new Response(body,{status}))
        vi.stubGlobal('fetch',read)
        expect((await (await endpoint()(url)).json()).reason).toBe(expected)
        expect(read).toHaveBeenCalledWith(hostedInvoice(url)?.url,expect.objectContaining({redirect:'manual'}))
      })
    }
    it('handles a timeout', async () => {
      vi.stubGlobal('fetch',vi.fn().mockRejectedValue(new DOMException('timeout','TimeoutError')))
      expect((await endpoint()(url)).status).toBe(502)
    })
    it('limits repeated reads at the existing per-invoice threshold', async () => {
      const read=vi.fn().mockImplementation(() => Promise.resolve(Response.json({status:'new'})))
      vi.stubGlobal('fetch',read)
      const request=endpoint()
      for (let i=0;i<30;i++) expect((await request(url)).status).toBe(200)
      expect((await request(url)).status).toBe(429)
      expect(read).toHaveBeenCalledTimes(30)
    })
    it('rejects unregistered hosts before fetch', async () => {
      const read=vi.fn()
      vi.stubGlobal('fetch',read)
      expect((await endpoint()(url.replace('.com/', '.com.example/'))).status).toBe(400)
      expect(read).not.toHaveBeenCalled()
    })
  })
}

it('reads the anonymous checkout resource and returns only inspection fields', async () => {
  const read = vi.fn().mockResolvedValue(Response.json({
    status: 'expired', price: { amount: '12.25', currency: { symbol: 'USD' } },
    pay: { amount: '0.00022872', currency: { symbol: 'BTC', platform: { title: 'Bitcoin' } } },
    expire_at: '2026-11-27T07:23:49+00:00',
    payment_address: 'private-field', merchant_order_id: 'private-field',
  }))
  vi.stubGlobal('fetch', read)
  const body = await (await endpoint()(cg)).json()
  expect(read).toHaveBeenCalledWith('https://api.coingate.com/api/v2/invoice/' + cg.split('/').pop(),
    expect.objectContaining({ headers: { Accept: 'application/json' }, redirect: 'manual' }))
  expect(body).toMatchObject({ kind: 'hosted_invoice', invoice: { state: 'expired', payable: false,
    fiatAmount: '12.25', fiatCurrency: 'USD', amountDue: '0.00022872', asset: 'BTC', network: 'Bitcoin',
    processingFee: null, fee: null, validBefore: '2026-11-27T07:23:49.000Z' } })
  expect(JSON.stringify(body)).not.toContain('private-field')
})

it('reads the Namecheap embedded checkout model and checks its invoice identity', async () => {
  const model = { invoiceId: 'FakeInvoice123', status: 'Expired', invoiceCurrency: 'USD',
    orderAmountFiat: '$1.00', due: '0.00001764', networkFee: 0.000001,
    paymentMethodId: 'BTC-CHAIN', expirationSeconds: 0 }
  for (const correct of [true, false]) {
    const html = '<script>\n const initialSrvModel = ' +
      JSON.stringify({ ...model, invoiceId: correct ? model.invoiceId : 'DifferentInvoice' }) + ';\n</script>'
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(html, {headers:{'content-type':'text/html'}})))
    const body = await (await endpoint()(nc)).json()
    if (correct) expect(body.invoice).toMatchObject({ state:'expired', fiatAmount:'1.00', amountDue:'0.00001764',
      fee:'0.000001 BTC', validBefore:null, payable:false })
    else expect(body).toMatchObject({ok:false,reason:'unreadable'})
  }
})

describe('customer Bitrefill invoices', () => {
  const invoice = 'https://www.bitrefill.com/checkout/00000000-0000-4000-8000-000000000003'

  it('recognizes checkout and stops without a provider request, quote or fragment disclosure', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    for (const suffix of ['', '/', '#test-only-private-fragment']) {
      expect(hostedInvoice(invoice + suffix)).toEqual(suffix.startsWith('#')
        ? { provider: 'bitrefill', linkKind: 'private_claim' }
        : { provider: 'bitrefill', linkKind: 'invoice', url: invoice })
      const result = await endpoint()(invoice + suffix)
      expect(result.status).toBe(422)
      expect(result.headers.get('Cache-Control')).toBe('no-store')
      const body = await result.json()
      expect(body).toMatchObject({ ok: false, provider: 'bitrefill', payable: false, code: 'BITREFILL_UNVERIFIED' })
      expect(body).not.toHaveProperty('invoice')
      expect(JSON.stringify(body)).not.toContain('test-only-private-fragment')
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rejects lookalikes, order URLs and malformed invoice IDs', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    for (const url of [
      invoice.replace('www.bitrefill.com', 'www.bitrefill.com.example'),
      invoice.replace('checkout/', 'order/'),
      invoice.replace('https://', 'http://'),
      invoice.replace('00000000-', 'invalid-'),
    ]) {
      expect(hostedInvoice(url)).toBeNull()
      expect((await endpoint()(url)).status).toBe(400)
    }
    expect(fetch).not.toHaveBeenCalled()
  })
})
