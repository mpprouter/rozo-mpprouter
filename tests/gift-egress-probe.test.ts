import { describe, expect, it, vi } from 'vitest'
import { GiftCardLedger } from '../src/gift-cards/ledger'
import { PurchaseLedger } from '../src/gift-cards/purchase-api'
import { US_EGRESS_INSTANCE, answerProbe, compareEgress, refusalText } from '../src/gift-cards/egress-probe'

const trace = (loc: string, colo: string) => `fl=1\nip=203.0.113.9\ncolo=${colo}\nloc=${loc}\n`
const web = (status: number, loc = 'US', colo = 'IAD') => vi.fn(async (u: any) => String(u).includes('cdn-cgi/trace') ? new Response(trace(loc, colo)) : new Response('secret body', { status })) as any

describe('US egress probe', () => {
  it('returns place and status only: no body, IP or key', async () => {
    const f = web(403)
    const text = await (await answerProbe(new Request('https://gift.internal/probe/openai-usa'), 'k-1', f)).text()
    expect(JSON.parse(text)).toEqual({ loc: 'US', colo: 'IAD', status: 403, text: null, type: 'text/plain', cf: false })
    expect(text).not.toMatch(/secret|k-1|203\.0/)
    const call = f.mock.calls.find((c: any) => String(c[0]).includes('bitrefill'))
    expect(call[0]).toBe('https://api.bitrefill.com/v2/products/openai-usa')
    expect(call[1].method).toBe('GET')
  })
  it('keeps only the short supplier error text, masked', () => {
    expect(refusalText(JSON.stringify({ status: 403, error_code: 'forbidden', message: 'Not available for a@b.co from 203.0.113.9 key-1 abcdefghijklmnopqrstuvwxyz012', data: { secret: 'x' } }), 'key-1')).toBe('forbidden | Not available for [email] from [ip] [key] [id]')
    expect(refusalText('<html>blocked</html>', 'k')).toBeNull()
    expect(refusalText(JSON.stringify({ message: 'a b '.repeat(200) }), 'k')!.length).toBe(200)
  })
  it('refuses other paths and a missing key without any request', async () => {
    const f = web(200)
    for (const path of ['/probe/', '/probe/a/b', '/probe/%2e%2e', '/__purchase/orders', '/v2/invoices']) expect((await answerProbe(new Request('https://gift.internal' + path), 'k', f)).status).toBe(404)
    expect((await answerProbe(new Request('https://gift.internal/probe/openai-usa'), undefined, f)).status).toBe(404)
    expect(f).not.toHaveBeenCalled()
  })
  it('asks the named instance with a US hint and never throws', async () => {
    const get = vi.fn(() => ({ fetch: async () => Response.json({ loc: 'US', colo: 'IAD', status: 200 }) }))
    const ns = { idFromName: (n: string) => n, get } as any
    expect(await compareEgress(ns, 'openai-usa', web(200, 'DE', 'FRA'))).toEqual({ here: { loc: 'DE', colo: 'FRA' }, us: { loc: 'US', colo: 'IAD', status: 200 } })
    expect(get).toHaveBeenCalledWith(US_EGRESS_INSTANCE, { locationHint: 'enam' })
    expect(await compareEgress({ ...ns, get: () => { throw new Error('x') } }, 'openai-usa', web(200))).toBeNull()
    expect(await compareEgress(undefined, 'openai-usa')).toBeNull()
  })
  it('the probe instance is chosen by object id and serves nothing else', async () => {
    const ns = { idFromName: (n: string) => ({ toString: () => 'id:' + n }) }
    const make = (name: string) => new GiftCardLedger({ id: ns.idFromName(name), storage: { get: async () => undefined } } as any, { GIFT_CARDS: ns } as any) as any
    expect(make(US_EGRESS_INSTANCE).egressProbe).toBe(true)
    expect(make('pilot-ledger-v1').egressProbe).toBe(false)
    expect((await make(US_EGRESS_INSTANCE).fetch(new Request('https://gift.internal/refresh', { method: 'POST' }))).status).toBe(404)
  })
})

describe('refused card alert', () => {
  const setup = () => {
    const m = new Map<string, any>()
    const store: any = { get: async (k: string) => m.get(k), put: async (k: string, v: any) => { m.set(k, structuredClone(v)) }, delete: async (k: string) => m.delete(k), transaction: async (f: any) => f(store) } as any
    const led = new PurchaseLedger({ store, env: {} } as any) as any
    const told: string[] = []
    led.tell = async (t: string) => { told.push(t) }
    return { led, told, p: { brand: 'OPENAI', billing_country: 'US', face_currency: 'USD', product_id: 'openai-usa' } }
  }
  it('second failure in a row alerts once, recovery alerts once', async () => {
    const { led, told, p } = setup()
    await led.watchPinned(p, 'http_403'); expect(told).toHaveLength(0)
    await led.watchPinned(p, 'http_403'); await led.watchPinned(p, 'http_403')
    expect(told).toHaveLength(1); expect(told[0]).toContain('openai-usa'); expect(told[0]).toContain('http_403')
    await led.watchPinned(p, null); await led.watchPinned(p, null)
    expect(told).toHaveLength(2)
  })
  it('one blip never alerts', async () => {
    const { led, told, p } = setup()
    await led.watchPinned(p, 'transport'); await led.watchPinned(p, null); await led.watchPinned(p, 'transport')
    expect(told).toHaveLength(0)
  })
})
