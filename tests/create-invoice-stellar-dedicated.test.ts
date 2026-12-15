/**
 * create-invoice memo-free Stellar USDC (STELLAR_DEDICATED_CREATE_INVOICE,
 * default off): the optional top-level `stellarPayinMode: "dedicated_address"`
 * is forwarded as source.stellarPayinMode only when the switch is "on" and the
 * source is Stellar USDC without the contract intent; when rozo-intents-api
 * cannot allocate, the same create is sent once more without it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleCreateInvoice } from '../src/routes/create-invoice'
import { dedicatedFallbackReason, wantsStellarDedicated, withoutDedicated } from '../src/routes/stellar-dedicated-create'
import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'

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
    MPP_STORE: makeKvStub(),
    ...extra,
  } as unknown as Env
}

let creates: any[] = []
let createSignals: boolean[] = []
let createAnswers: Array<() => Response> = []

function installFetchMock() {
  creates = []
  createSignals = []
  createAnswers = []
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (u.includes('/quote-invoice')) {
      return new Response(JSON.stringify({ invoice: { amount: '10.5' }, merchant: 'OpenRouter, Inc', linkId: 'paymentSession_ded_test' }), { status: 200 })
    }
    if (u.includes('/payments/order/')) {
      return new Response('{"error":{"code":"paymentNotFound","message":"Payment not found"}}', { status: 404 })
    }
    if (u.includes('/payment-api') && init?.method === 'POST') {
      creates.push(JSON.parse(String(init?.body ?? '{}')))
      createSignals.push(!!init?.signal)
      const next = createAnswers.shift()
      if (next) return next()
      return new Response(JSON.stringify({ id: 'rozo-pay-1', paymentLink: 'https://pay.rozo.ai/x', expiresAt: '2999-01-01T00:00:00.000Z' }), { status: 200 })
    }
    if (u.includes('/payment-api')) return new Response(JSON.stringify({ status: 'payment_unpaid' }), { status: 200 })
    return new Response('{}', { status: 200 })
  }) as typeof fetch)
}

async function create(body: Record<string, unknown>, env: Record<string, string> = {}) {
  const res = await handleCreateInvoice(
    new Request('https://mpp.test/create-invoice', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    makeEnv(env),
  )
  return { status: res.status, json: (await res.json()) as any }
}

const ON = { STELLAR_DEDICATED_CREATE_INVOICE: 'on' }
const STELLAR_USDC = { chainId: '1500', tokenSymbol: 'USDC' }
const base = { payment_id: 'paymentSession_ded_test', source: STELLAR_USDC }
const refusal = (code: string, status = 503) => () => new Response(JSON.stringify({ error: 'x', code }), { status })

beforeEach(() => installFetchMock())
afterEach(() => vi.restoreAllMocks())

describe('helpers', () => {
  it('wantsStellarDedicated: switch exactly on, the exact value, Stellar USDC, no contract intent', () => {
    expect(wantsStellarDedicated(ON, 'dedicated_address', STELLAR_USDC, null)).toBe(true)
    for (const v of [undefined, '', 'ON', 'true', 'off']) expect(wantsStellarDedicated({ STELLAR_DEDICATED_CREATE_INVOICE: v }, 'dedicated_address', STELLAR_USDC, null)).toBe(false)
    expect(wantsStellarDedicated(ON, 'dedicated', STELLAR_USDC, null)).toBe(false)
    expect(wantsStellarDedicated(ON, 'dedicated_address', { chainId: '1500', tokenSymbol: 'XLM' }, null)).toBe(false)
    expect(wantsStellarDedicated(ON, 'dedicated_address', { chainId: '8453', tokenSymbol: 'USDC' }, null)).toBe(false)
    expect(wantsStellarDedicated(ON, 'dedicated_address', STELLAR_USDC, 'stellar_payin_contracts')).toBe(false)
  })

  it('fallback only on the dedicated refusals', () => {
    for (const c of ['stellarDedicatedAddressCapacity', 'stellarDedicatedAddressDisabled', 'stellarDedicatedAddressUnavailable', 'stellarDedicatedAddressNetworkMismatch'])
      expect(dedicatedFallbackReason(503, JSON.stringify({ code: c }))).toBe(c)
    expect(dedicatedFallbackReason(403, JSON.stringify({ code: 'stellarDedicatedAddressNotAllowed' }))).toBe('stellarDedicatedAddressNotAllowed')
    expect(dedicatedFallbackReason(409, JSON.stringify({ code: 'payinModeConflict' }))).toBe('payinModeConflict')
    expect(dedicatedFallbackReason(409, JSON.stringify({ code: 'orderIdConflict' }))).toBeNull()
    expect(dedicatedFallbackReason(429, JSON.stringify({ code: 'stellarDedicatedAddressCapacity' }))).toBeNull()
    expect(dedicatedFallbackReason(503, 'not json')).toBeNull()
    expect(withoutDedicated({ source: { chainId: '1500', stellarPayinMode: 'dedicated_address' } })).toEqual({ source: { chainId: '1500' } })
  })
})

describe('create-invoice', () => {
  it('switch off: the field is ignored and the intents body is byte for byte the same as without it', async () => {
    await create(base)
    const plain = JSON.stringify({ ...creates[0], orderId: 'X', metadata: { ...creates[0].metadata } })
    installFetchMock()
    await create({ ...base, stellarPayinMode: 'dedicated_address' })
    expect(creates).toHaveLength(1)
    expect(creates[0].source.stellarPayinMode).toBeUndefined()
    expect(JSON.stringify({ ...creates[0], orderId: 'X', metadata: { ...creates[0].metadata } })).toBe(plain)
  })

  it('switch on: forwarded as source.stellarPayinMode on a Stellar USDC create', async () => {
    const r = await create({ ...base, stellarPayinMode: 'dedicated_address' }, ON)
    expect(r.status).toBe(200)
    expect(creates).toHaveLength(1)
    expect(creates[0].source).toMatchObject({ chainId: '1500', tokenSymbol: 'USDC', stellarPayinMode: 'dedicated_address' })
  })

  it('switch on, no request field or another source: not forwarded', async () => {
    await create(base, ON)
    await create({ payment_id: 'paymentSession_ded_test', source: { chainId: '8453', tokenSymbol: 'USDC' }, stellarPayinMode: 'dedicated_address' }, ON)
    for (const c of creates) expect(c.source.stellarPayinMode).toBeUndefined()
  })

  it.each([
    ['stellarDedicatedAddressCapacity', 503],
    ['stellarDedicatedAddressNotAllowed', 403],
    ['payinModeConflict', 409],
  ])('intents refuses (%s): one retry without the field, the order is shared address plus memo', async (code, status) => {
    createAnswers.push(refusal(code, status))
    const r = await create({ ...base, stellarPayinMode: 'dedicated_address' }, ON)
    expect(r.status).toBe(200)
    expect(creates).toHaveLength(2)
    expect(creates[0].source.stellarPayinMode).toBe('dedicated_address')
    expect(creates[1].source.stellarPayinMode).toBeUndefined()
    expect({ ...creates[1], source: { ...creates[1].source } }).toEqual(withoutDedicated(creates[0]))
  })

  it.each([
    ['stellarDedicatedAddressCapacity', 503],
    ['payinModeConflict', 409],
  ])('while holding the checkout lock (XMR_BETA_MODE on): same fallback (%s), fence re-checked, retry carries its signal', async (code, status) => {
    createAnswers.push(refusal(code, status))
    const r = await create({ ...base, stellarPayinMode: 'dedicated_address' }, { ...ON, XMR_BETA_MODE: 'on' })
    expect(r.status).toBe(200)
    expect(creates).toHaveLength(2)
    expect(createSignals).toEqual([true, true])
    expect(creates[0].source.stellarPayinMode).toBe('dedicated_address')
    expect(creates[1].source.stellarPayinMode).toBeUndefined()
  })

  it('any other refusal is returned as it is, no retry', async () => {
    createAnswers.push(refusal('invalidAmount', 400))
    const r = await create({ ...base, stellarPayinMode: 'dedicated_address' }, ON)
    expect(creates).toHaveLength(1)
    expect(r.status).not.toBe(200)
  })
})
