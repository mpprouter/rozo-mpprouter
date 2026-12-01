import { beforeEach, expect, it, vi } from 'vitest'
import { ManagedBitrefillLedger } from '../src/managed-bitrefill/ledger'
import { managedRoute, MANAGED_PREFIX } from '../src/managed-bitrefill/routes'
import { createUnpaidBitrefillInvoice, readBitrefillDelivery } from '../src/managed-bitrefill/procure'
import {
  createBoundInvoicePayin,
  getManagedFundingProgress,
  readBoundInvoiceSettlement,
} from '../src/managed-bitrefill/payin'
import type { Env } from '../src/index'

vi.mock('../src/managed-bitrefill/procure', async (orig) => ({
  ...(await orig<any>()),
  lookupBitrefillProduct: vi.fn(async (_key, productId, valueUsd) => ({ productId, valueUsd })),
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
    BITREFILL_MANAGED_PRODUCTS: 'steam-usa',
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
    call('/quotes', 'alice', { productId: 'steam-usa', valueUsd: '20' }, { 'idempotency-key': token })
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
