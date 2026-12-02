import { beforeEach, expect, it, vi } from 'vitest'
import { ManagedBitrefillLedger } from '../src/managed-bitrefill/ledger'
import { managedRoute, MANAGED_PREFIX } from '../src/managed-bitrefill/routes'
import { createUnpaidBitrefillInvoice, readBitrefillDelivery } from '../src/managed-bitrefill/procure'
import {
  createBoundInvoicePayin,
  getManagedFundingProgress,
  readBoundInvoiceSettlement,
} from '../src/managed-bitrefill/payin'
import { readMailboxReceipt } from '../src/managed-bitrefill/mailbox'
import type { Env } from '../src/index'

vi.mock('../src/managed-bitrefill/procure', async (orig) => ({
  ...(await orig<any>()),
  lookupBitrefillProduct: vi.fn(async (_key, productId, faceValue, faceCurrency) => ({ productId, faceValue, faceCurrency })),
  createUnpaidBitrefillInvoice: vi.fn(),
  readBitrefillDelivery: vi.fn(),
}))
vi.mock('../src/managed-bitrefill/payin', async (orig) => ({
  ...(await orig<any>()),
  reserveManagedInvoice: vi.fn(),
  getManagedFundingProgress: vi.fn(),
  createBoundInvoicePayin: vi.fn(),
  readBoundInvoiceSettlement: vi.fn(),
}))
vi.mock('../src/managed-bitrefill/mailbox', () => ({ readMailboxReceipt: vi.fn(async () => false) }))
vi.mock('../src/routes/partner-auth', () => ({
  requirePartnerSession: vi.fn(async (req) => {
    const owner = req.headers.get('authorization')?.split(' ')[1]
    return owner
      ? { ok: true, partnerId: owner }
      : { ok: false, response: new Response(null, { status: 401 }) }
  }),
}))

const id = () => crypto.randomUUID()
function setup() {
  const data = new Map<string, any>()
  let queue = Promise.resolve(),
    alarm: number | null = null
  const storage: any = {
    get: async (k: string) => structuredClone(data.get(k)),
    put: async (k: string | Record<string, any>, v?: any) => {
      for (const [name, row] of typeof k === 'string' ? [[k, v]] : Object.entries(k))
        data.set(name, structuredClone(row))
    },
    delete: async (k: string) => data.delete(k),
    getAlarm: async () => alarm,
    setAlarm: async (v: number) => {
      alarm = v
    },
    list: async ({ prefix, limit }: any) =>
      new Map(
        [...data.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .sort()
          .slice(0, limit),
      ),
    transaction: (fn: any) => {
      const r = queue.then(() => fn(storage))
      queue = r.catch(() => {})
      return r
    },
  }
  const env = {
    BITREFILL_PROCUREMENT_ENABLED: 'true',
    BITREFILL_ENABLED: 'true',
    BITREFILL_FUNDER_SEND_ENABLED: 'true',
    BITREFILL_MANAGED_RETENTION_DAYS: '2',
    BITREFILL_MANAGED_MAX_USD: '55',
    BITREFILL_MANAGED_DAILY_USD: '100',
    BITREFILL_MANAGED_DAILY_COUNT: '8',
    BITREFILL_MANAGED_PRODUCTS: 'steam-usa,grabfood-singapore',
    BITREFILL_MANAGED_OWNERS: 'alice,bob',
    BITREFILL_MANAGED_FEE_BPS: '100',
    BITREFILL_MANAGED_DELIVERY_KEY: btoa('x'.repeat(32)),
    BITREFILL_API_KEY: 'fixture',
  } as Env
  const ledger = new ManagedBitrefillLedger({ storage } as DurableObjectState, env)
  env.MANAGED_BITREFILL = { idFromName: () => '', get: () => ledger } as any
  const call = (path: string, owner: string, body?: object, extra = {}) =>
    managedRoute(
      new Request('https://router.test' + MANAGED_PREFIX + path, {
        headers: { authorization: 'Bearer ' + owner, 'content-type': 'application/json', ...extra },
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
      }),
      env,
    )
  const quote = (token = id()) =>
    call('/quotes', 'alice', { productId: 'steam-usa', faceValue: '20', faceCurrency: 'USD' }, { 'idempotency-key': token })
  return { env, ledger, call, quote, data }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getManagedFundingProgress).mockResolvedValue({
    due: '20.2',
    received: '0',
    remaining: '20.2',
    excess: '0',
    canTopUp: false,
  })
  vi.mocked(createUnpaidBitrefillInvoice).mockImplementation(async () => ({
    invoiceId: id(),
    orderId: id(),
    address: 'mock',
    amount: '20',
    expiresAt: new Date(Date.now() + 900000).toISOString(),
  }))
  vi.mocked(createBoundInvoicePayin).mockImplementation(async () => ({
    paymentId: id(),
    source: { receiverAddress: 'test-receiver', amount: '20.2', chainId: '8453', tokenSymbol: 'USDC' },
    total: '20.2',
    expiresAt: new Date(Date.now() + 900000).toISOString(),
  }))
  vi.mocked(readBoundInvoiceSettlement).mockResolvedValue('pending')
  vi.mocked(readBitrefillDelivery).mockResolvedValue({ link: 'sensitive-fixture' })
})

it('locks one unpaid invoice, returns a deposit-only link and atomically reveals only to its owner', async () => {
  const { call, quote, ledger, data } = setup()
  const idem = id()
  await Promise.all([quote(idem), quote(idem)])
  const q: any = await (await quote(idem)).json()
  expect(createUnpaidBitrefillInvoice).toHaveBeenCalledTimes(1)
  expect(createBoundInvoicePayin).not.toHaveBeenCalled()
  const args = { quoteId: q.quoteId, chainId: '8453', tokenSymbol: 'USDC' }
  expect((await call('/orders', 'bob', args)).status).toBe(404)
  await Promise.all([call('/orders', 'alice', args), call('/orders', 'alice', args)])
  const order: any = await (await call('/orders', 'alice', args)).json()
  expect(createBoundInvoicePayin).toHaveBeenCalledTimes(1)
  const pay = new URL(order.paymentUrl).pathname.slice(MANAGED_PREFIX.length)
  expect(await (await call(pay, '')).text()).toContain('test-receiver')
  await ledger.alarm()
  expect(readBitrefillDelivery).not.toHaveBeenCalled()
  vi.mocked(readBoundInvoiceSettlement).mockResolvedValue('paid')
  await ledger.alarm()
  const path = '/orders/' + q.quoteId
  expect((await call(path, 'bob')).status).toBe(404)
  const status: any = await (await call(path, 'alice')).json()
  const view = new URL(status.viewUrl).pathname.slice(MANAGED_PREFIX.length)
  expect(JSON.stringify([...data.values()])).not.toContain('sensitive-fixture')
  expect((await call(view, 'bob', {})).status).toBe(404)
  expect(await (await call(view, 'alice')).text()).toContain('<button>')
  const responses = await Promise.all([call(view, 'alice', {}), call(view, 'alice', {})])
  expect(responses.map((r) => r.status).sort()).toEqual([200, 404])
  expect(await responses.find((r) => r.ok)!.json()).toEqual({ redemption: { link: 'sensitive-fixture' } })
  expect((await call(view, 'alice')).status).toBe(404)
})

it('fails closed on missing limits, disabled procurement, uncertain create and expired quotes', async () => {
  const { env, quote, call } = setup()
  env.BITREFILL_PROCUREMENT_ENABLED = 'false'
  expect((await quote()).status).toBe(503)
  env.BITREFILL_PROCUREMENT_ENABLED = 'true'
  env.BITREFILL_MANAGED_DAILY_COUNT = undefined
  expect((await quote()).status).toBe(503)
  expect(createUnpaidBitrefillInvoice).not.toHaveBeenCalled()
  env.BITREFILL_MANAGED_DAILY_COUNT = '10'
  vi.mocked(createUnpaidBitrefillInvoice).mockRejectedValueOnce(new Error('timed out'))
  const idem = id()
  expect((await quote(idem)).status).toBe(409)
  expect((await quote(idem)).status).toBe(409)
  expect(createUnpaidBitrefillInvoice).toHaveBeenCalledTimes(1)
  vi.mocked(createUnpaidBitrefillInvoice).mockResolvedValueOnce({
    invoiceId: id(),
    orderId: id(),
    address: 'mock',
    amount: '20',
    expiresAt: '2000-01-01T00:00:00Z',
  })
  const q: any = await (await quote()).json()
  expect(
    (await call('/orders', 'alice', { quoteId: q.quoteId, chainId: '8453', tokenSymbol: 'USDC' })).ok,
  ).toBe(false)
  expect(createBoundInvoicePayin).not.toHaveBeenCalled()
})

it('only shows a confirmed remaining amount on a partial deposit and suppresses inactive instructions', async () => {
  const { call, quote, env } = setup()
  const { quoteId } = (await (await quote()).json()) as any
  const { paymentUrl } = (await (
    await call('/orders', 'alice', { quoteId, chainId: '8453', tokenSymbol: 'USDC' })
  ).json()) as any
  const path = new URL(paymentUrl).pathname.slice(MANAGED_PREFIX.length)
  const partial = { due: '20.2', received: '20', remaining: '0.2', excess: '0', canTopUp: false }
  vi.mocked(getManagedFundingProgress).mockResolvedValue(partial)
  expect(await (await call(path, '')).text()).not.toContain('test-receiver')
  vi.mocked(getManagedFundingProgress).mockResolvedValue({ ...partial, canTopUp: true })
  const prompt = await (await call(path, '')).text()
  expect(prompt).toContain('0.2 USDC')
  expect(prompt).not.toContain('20.2 USDC')
  env.BITREFILL_PROCUREMENT_ENABLED = 'false'
  expect(await (await call(path, '')).text()).not.toContain('test-receiver')
})

it('routes unresolved paid deliveries to human review and clears expired encrypted claims', async () => {
  const { call, quote, ledger, data } = setup()
  const { quoteId } = (await (await quote()).json()) as any
  await call('/orders', 'alice', { quoteId, chainId: '8453', tokenSymbol: 'USDC' })
  vi.mocked(readBoundInvoiceSettlement).mockResolvedValue('paid')
  vi.mocked(readBitrefillDelivery).mockResolvedValue(null)
  await ledger.alarm()
  const stored = data.get('order:' + quoteId)
  expect(stored.state).toBe('paid')
  stored.changedAt -= 24 * 60 * 60 * 1000
  await ledger.alarm()
  expect(data.get('order:' + quoteId).state).toBe('manual_review')
  const second = (await (await quote()).json()) as any
  await call('/orders', 'alice', { quoteId: second.quoteId, chainId: '8453', tokenSymbol: 'USDC' })
  vi.mocked(readBitrefillDelivery).mockResolvedValue({ link: 'test-only' })
  await ledger.alarm()
  const ready = data.get('order:' + second.quoteId)
  expect(ready.redemption).toBeDefined()
  ready.claimUntil = Date.now() - 1
  await ledger.alarm()
  expect(data.get('order:' + second.quoteId).redemption).toBeUndefined()
  expect(data.get('order:' + second.quoteId).state).toBe('manual_review')
})

// ── Non-USD face value (Singapore GrabFood, SGD) ─────────────────────────────

const supplierInvoice = (amount: string) => ({
  invoiceId: id(),
  orderId: id(),
  address: 'mock',
  amount,
  expiresAt: new Date(Date.now() + 900000).toISOString(),
})
const sgdQuote = (call: any, owner: string, faceValue: string, token = id(), extra: object = {}) =>
  call('/quotes', owner, { productId: 'grabfood-singapore', faceValue, faceCurrency: 'SGD', ...extra }, { 'idempotency-key': token })

it('stores the SGD face value, the supplier USDC amount and the buyer total separately', async () => {
  const { call, data } = setup()
  vi.mocked(createUnpaidBitrefillInvoice).mockResolvedValueOnce(supplierInvoice('38.91'))
  const res = await sgdQuote(call, 'alice', '50')
  expect(res.status).toBe(200)
  const q: any = await res.json()
  expect(q).toEqual({
    quoteId: q.quoteId,
    productId: 'grabfood-singapore',
    faceValue: '50',
    faceCurrency: 'SGD',
    invoiceAmount: '38.91',
    invoiceCurrency: 'USDC',
    fee: '0.39',
    total: '39.3',
    totalCurrency: 'USDC',
    expiresAt: expect.any(String),
  })
  const stored = data.get('order:' + q.quoteId)
  expect([stored.faceValue, stored.faceCurrency, stored.invoice.amount, stored.fee, stored.total]).toEqual([
    '50', 'SGD', '38.91', '0.39', '39.3',
  ])
  expect(stored.valueUsd).toBeUndefined()
  // The supplier was asked for an SGD card, never a USD-converted one.
  expect(vi.mocked(createUnpaidBitrefillInvoice).mock.calls[0][1]).toEqual({
    productId: 'grabfood-singapore', faceValue: '50', faceCurrency: 'SGD',
  })
  // The daily amount used is the USDC cost (invoice + fee), not 50.
  const day = new Date().toISOString().slice(0, 10)
  expect(data.get('amount:' + day)).toBe('39300000')
})

it('applies the USD caps to supplier USDC plus fee, never to the face number', async () => {
  const { call, env } = setup()
  env.BITREFILL_MANAGED_MAX_USD = '60'
  // 80 SGD costs 59 USDC + 0.59 fee = 59.59 <= 60: allowed (a face compare would refuse 80 > 60).
  vi.mocked(createUnpaidBitrefillInvoice).mockResolvedValueOnce(supplierInvoice('59'))
  const ok = await sgdQuote(call, 'alice', '80')
  expect(ok.status).toBe(200)
  expect(((await ok.json()) as any).total).toBe('59.59')
  // 50 SGD whose supplier price is 60 USDC: 60 + 0.60 > 60, refused (a face compare would allow 50 < 60).
  vi.mocked(createUnpaidBitrefillInvoice).mockResolvedValueOnce(supplierInvoice('60'))
  const over = await sgdQuote(call, 'alice', '50')
  expect(over.status).toBe(429)
  expect(await over.json()).toEqual({ error: 'CAPACITY_LIMIT' })
  // The fee counts: 59.41 + 0.60 = 60.01 > 60.
  vi.mocked(createUnpaidBitrefillInvoice).mockResolvedValueOnce(supplierInvoice('59.41'))
  expect((await sgdQuote(call, 'alice', '79')).status).toBe(429)
  expect(createBoundInvoicePayin).not.toHaveBeenCalled()
})

it('asks for the face currency instead of assuming USD, and keys idempotency on it', async () => {
  const { call } = setup()
  const bare = await call('/quotes', 'alice', { productId: 'grabfood-singapore', faceValue: '50' }, { 'idempotency-key': id() })
  expect(bare.status).toBe(400)
  expect(await bare.json()).toEqual({ error: 'FACE_CURRENCY_REQUIRED' })
  // The retired USD-only field is not a currency either.
  const legacy = await call('/quotes', 'alice', { productId: 'steam-usa', valueUsd: '20' }, { 'idempotency-key': id() })
  expect(legacy.status).toBe(400)
  expect(createUnpaidBitrefillInvoice).not.toHaveBeenCalled()
  const token = id()
  vi.mocked(createUnpaidBitrefillInvoice).mockResolvedValueOnce(supplierInvoice('38.91'))
  expect((await sgdQuote(call, 'alice', '50', token)).status).toBe(200)
  // Same request id, same number, different currency: a different request.
  const other = await call('/quotes', 'alice', { productId: 'grabfood-singapore', faceValue: '50', faceCurrency: 'MYR' }, { 'idempotency-key': token })
  expect(other.status).toBe(409)
  expect(await other.json()).toEqual({ error: 'IDEMPOTENCY_CONFLICT' })
  // An exact retry returns the frozen quote without a second supplier invoice.
  expect(((await (await sgdQuote(call, 'alice', '50.00', token)).json()) as any).invoiceAmount).toBe('38.91')
  expect(createUnpaidBitrefillInvoice).toHaveBeenCalledTimes(1)
})

it('two buyers buying the same card at once get separate invoices, links and orders', async () => {
  const { call, ledger } = setup()
  const shared = id()
  const [a, b] = await Promise.all([sgdQuote(call, 'alice', '50', shared), sgdQuote(call, 'bob', '50', shared)])
  const qa: any = await a.json(), qb: any = await b.json()
  expect(createUnpaidBitrefillInvoice).toHaveBeenCalledTimes(2)
  expect(qa.quoteId).not.toBe(qb.quoteId)
  const open = (owner: string, quoteId: string) => call('/orders', owner, { quoteId, chainId: '8453', tokenSymbol: 'USDC' })
  expect((await open('bob', qa.quoteId)).status).toBe(404)
  const [oa, ob]: any[] = await Promise.all([(await open('alice', qa.quoteId)).json(), (await open('bob', qb.quoteId)).json()])
  expect(oa.paymentUrl).not.toBe(ob.paymentUrl)
  expect(vi.mocked(createBoundInvoicePayin).mock.calls.map((c) => c[4]).sort()).toEqual([qa.quoteId, qb.quoteId].sort())
  vi.mocked(readBoundInvoiceSettlement).mockResolvedValue('paid')
  await ledger.alarm()
  const statusA: any = await (await call('/orders/' + qa.quoteId, 'alice')).json()
  expect(statusA).toMatchObject({ status: 'ready', claimable: true, faceValue: '50', faceCurrency: 'SGD' })
  const viewA = new URL(statusA.viewUrl).pathname.slice(MANAGED_PREFIX.length)
  // Bob's key cannot read Alice's status, preview or reveal her card.
  expect((await call('/orders/' + qa.quoteId, 'bob')).status).toBe(404)
  expect((await call(viewA, 'bob', undefined, { accept: 'text/html' })).status).toBe(404)
  expect((await call(viewA, 'bob', {})).status).toBe(404)
  const statusB: any = await (await call('/orders/' + qb.quoteId, 'bob')).json()
  expect(statusB.viewUrl).not.toBe(statusA.viewUrl)
  // Preview (GET) does not consume; the first reveal (POST) does, once.
  expect(await (await call(viewA, 'alice', undefined, { accept: 'text/html' })).text()).toContain('<button>')
  expect(await (await call(viewA, 'alice', undefined, { accept: 'text/html' })).text()).toContain('<button>')
  expect((await call(viewA, 'alice', {})).status).toBe(200)
  expect((await call(viewA, 'alice', {})).status).toBe(404)
  expect(await (await call('/orders/' + qa.quoteId, 'alice')).json()).toMatchObject({ status: 'delivered', claimable: false })
  // Bob's own claim is untouched by Alice's reveal.
  expect((await call(new URL(statusB.viewUrl).pathname.slice(MANAGED_PREFIX.length), 'bob', {})).status).toBe(200)
})

it('a view token without the owner session is never enough, on either host', async () => {
  const { call, ledger, env, quote } = setup()
  const { quoteId } = (await (await quote()).json()) as any
  await call('/orders', 'alice', { quoteId, chainId: '8453', tokenSymbol: 'USDC' })
  vi.mocked(readBoundInvoiceSettlement).mockResolvedValue('paid')
  await ledger.alarm()
  const { viewUrl, claimable }: any = await (await call('/orders/' + quoteId, 'alice')).json()
  expect(claimable).toBe(true)
  const path = new URL(viewUrl).pathname
  const anon = (host: string, method: string, accept: string) =>
    managedRoute(new Request('https://' + host + path, { method, headers: { accept }, ...(method === 'POST' ? { body: '{}' } : {}) }), env)
  // Browser preview without a session: sign-in page, no gift data.
  const page = await anon('router.test', 'GET', 'text/html')
  expect(page.status).toBe(401)
  expect(await page.text()).not.toContain('sensitive-fixture')
  expect((await anon('router.test', 'GET', 'application/json')).status).toBe(401)
  expect((await anon('router.test', 'POST', 'application/json')).status).toBe(401)
  expect((await anon('router.test', 'POST', 'text/html')).status).toBe(401)
  // The API host sends a signed-out browser to the partner sign-in host. That
  // host is a custom domain of this same Worker (wrangler.toml [[routes]]
  // coupon.rozo.ai), so the path never reaches a third-party origin.
  const hop = await anon('apiserver.mpprouter.dev', 'GET', 'text/html')
  expect(hop.status).toBe(303)
  expect(new URL(hop.headers.get('location')!).origin).toBe('https://coupon.rozo.ai')
  expect(hop.headers.get('referrer-policy')).toBe('no-referrer')
  expect(hop.headers.get('cache-control')).toBe('no-store')
  // A cookie-bearing cross-site POST is refused before any session lookup.
  const csrf = await managedRoute(
    new Request('https://router.test' + path, { method: 'POST', headers: { cookie: 'x=y', origin: 'https://evil.example' }, body: '{}' }),
    env,
  )
  expect(csrf.status).toBe(403)
  // None of the attempts consumed the claim.
  expect((await call(path.slice(MANAGED_PREFIX.length), 'alice', {})).status).toBe(200)
})

it('matches the catalog in the face currency the buyer named and reports other currencies apart', async () => {
  const { call } = setup()
  const product = {
    id: 'grabfood-singapore', country_code: 'SG', currency: 'SGD', in_stock: true,
    recipient_type: 'none', packages: [{ id: 'grabfood-singapore<&>50', value: 50 }],
  }
  const net = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    expect(String(input)).toBe('https://api.bitrefill.com/v2/products/grabfood-singapore')
    return Response.json({ data: product })
  })
  const search = (qs: string) => call('/products?' + qs, 'alice')
  expect(await (await search('q=grab+food&country=SG&faceValue=50&faceCurrency=SGD')).json()).toEqual({
    products: [{ productId: 'grabfood-singapore', country: 'SG', faceValue: '50', faceCurrency: 'SGD' }],
    otherCurrencyProducts: [],
  })
  expect(await (await search('q=grab+food&country=SG&faceValue=50&faceCurrency=USD')).json()).toEqual({
    products: [],
    otherCurrencyProducts: [{ productId: 'grabfood-singapore', country: 'SG', otherFaceCurrency: 'SGD' }],
  })
  // No currency, or the retired USD-only parameter: ambiguous, refused before any supplier read.
  for (const qs of ['q=grab+food&country=SG&faceValue=50', 'q=grab+food&country=SG&valueUsd=50']) {
    const res = await search(qs)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'INVALID_PRODUCT_FILTER' })
  }
  expect(net).toHaveBeenCalledTimes(2)
  net.mockRestore()
})

it('treats the mailbox receipt as corroboration only, looked up by the exact supplier invoice id', async () => {
  const { call, ledger, env, data } = setup()
  env.BITREFILL_MAILBOX_SESSION = 'mock-session'
  const invoice = supplierInvoice('38.91')
  vi.mocked(createUnpaidBitrefillInvoice).mockResolvedValueOnce(invoice)
  const { quoteId } = (await (await sgdQuote(call, 'alice', '50')).json()) as any
  vi.mocked(createBoundInvoicePayin).mockResolvedValueOnce({
    paymentId: id(),
    source: { receiverAddress: 'test-receiver', amount: '39.3', chainId: '8453', tokenSymbol: 'USDC' },
    total: '39.3',
    expiresAt: new Date(Date.now() + 900000).toISOString(),
  })
  expect((await call('/orders', 'alice', { quoteId, chainId: '8453', tokenSymbol: 'USDC' })).status).toBe(200)
  vi.mocked(readBoundInvoiceSettlement).mockResolvedValue('paid')
  // A matching receipt without a supplier-confirmed delivery releases nothing.
  vi.mocked(readMailboxReceipt).mockResolvedValue(true)
  vi.mocked(readBitrefillDelivery).mockResolvedValue(null)
  await ledger.alarm()
  expect(data.get('order:' + quoteId).state).toBe('paid')
  // Supplier-confirmed delivery with no receipt, or a mailbox outage, still delivers.
  vi.mocked(readMailboxReceipt).mockRejectedValue(new Error('mailbox down'))
  vi.mocked(readBitrefillDelivery).mockResolvedValue({ link: 'sensitive-fixture' })
  await ledger.alarm()
  const ready = data.get('order:' + quoteId)
  expect(ready.state).toBe('ready')
  expect(ready.receiptMatched).toBe(false)
  expect(vi.mocked(readMailboxReceipt).mock.calls.every(([, id]) => id === invoice.invoiceId)).toBe(true)
  // Delivery was verified against the frozen SGD selection.
  expect(vi.mocked(readBitrefillDelivery).mock.calls.at(-1)?.slice(1)).toEqual([
    invoice.invoiceId, invoice.orderId, { productId: 'grabfood-singapore', faceValue: '50', faceCurrency: 'SGD' },
  ])
})

it('refuses to quote or open a payment link while the fee is unset or not the configured payout rate', async () => {
  const { call, env } = setup()
  for (const fee of [undefined, '', '3', '300']) {
    env.BITREFILL_MANAGED_FEE_BPS = fee
    const res = await sgdQuote(call, 'alice', '50')
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'PROCUREMENT_DISABLED' })
  }
  expect(createUnpaidBitrefillInvoice).not.toHaveBeenCalled()
  env.BITREFILL_MANAGED_FEE_BPS = '100'
  vi.mocked(createUnpaidBitrefillInvoice).mockResolvedValueOnce(supplierInvoice('38.91'))
  const { quoteId } = (await (await sgdQuote(call, 'alice', '50')).json()) as any
  for (const field of ['BITREFILL_MANAGED_FEE_BPS', 'BITREFILL_MANAGED_MAX_USD', 'BITREFILL_MANAGED_RETENTION_DAYS', 'BITREFILL_MANAGED_PRODUCTS'] as const) {
    const saved = env[field]
    delete env[field]
    expect((await call('/orders', 'alice', { quoteId, chainId: '8453', tokenSymbol: 'USDC' })).status).toBe(503)
    env[field] = saved
  }
  expect(createBoundInvoicePayin).not.toHaveBeenCalled()
})
