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
          : { status: raw, price_currency:'EUR', price_amount:'12.35', expire_at:'2026-12-01T10:00:00Z' }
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
        : {status:'new',price_currency:'USD',price_amount:'1.00',fees:[{type:'processing_fee',amount:'0.02',currency:{symbol:'EUR'}}]}
      vi.stubGlobal('fetch',vi.fn().mockResolvedValue(Response.json(data)))
      const invoice = (await (await endpoint()(url)).json()).invoice
      expect(invoice.fiatAmount).toBe('1.00')
      expect(provider === 'btcpay' ? invoice.fee : invoice.processingFee).toBe(provider === 'btcpay' ? '0.0000001 BTC' : '0.02 EUR')
    })
    it('preserves HUF and missing payment selection', async () => {
      vi.stubGlobal('fetch',vi.fn().mockResolvedValue(Response.json({ status:'new',invoiceCurrency:'HUF',orderAmountFiat:'501 HUF',price_amount:'501',price_currency:'HUF' })))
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
