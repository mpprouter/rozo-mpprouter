/**
 * create-invoice memo-free Stellar USDC (STELLAR_DEDICATED_CREATE_INVOICE,
 * default off): the optional top-level `stellarPayinMode: "dedicated_address"`
 * is forwarded as source.stellarPayinMode only when the switch is "on" and the
 * source is Stellar USDC without the contract intent; when rozo-intents-api
 * cannot allocate, the same create is sent once more without it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleCreateInvoice } from '../src/routes/create-invoice'
import { dedicatedFallbackReason, PRE_ROW_DEDICATED_REFUSALS, wantsStellarDedicated, withoutDedicated } from '../src/routes/stellar-dedicated-create'
import { dedicatedCreateRegion, probeRegion, REGION_PROBE_TIMEOUT_MS, withRegion } from '../src/routes/intents-region'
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
let createUrls: string[] = []
let createHeaders: any[] = []
let mockedImpl: typeof fetch
let quoteAnswer: (() => Response) | null = null
let probes: Array<{ url: string; init: any }> = []
let probeAnswer: () => Response | Promise<Response> = () => new Response(null, { status: 204 })

function installFetchMock() {
  creates = []
  createSignals = []
  createAnswers = []
  createUrls = []
  createHeaders = []
  quoteAnswer = null
  probes = []
  probeAnswer = () => new Response(null, { status: 204 })
  mockedImpl = (async (input: any, init?: any) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (u.includes('/quote-invoice')) {
      if (quoteAnswer) return quoteAnswer()
      return new Response(JSON.stringify({ invoice: { amount: '10.5' }, merchant: 'OpenRouter, Inc', linkId: 'paymentSession_ded_test' }), { status: 200 })
    }
    if (u.includes('/payments/order/')) {
      return new Response('{"error":{"code":"paymentNotFound","message":"Payment not found"}}', { status: 404 })
    }
    if (u.includes('/payment-api') && init?.method === 'OPTIONS') {
      probes.push({ url: u, init })
      return probeAnswer()
    }
    if (u.includes('/payment-api') && init?.method === 'POST') {
      createUrls.push(u)
      createHeaders.push(init.headers)
      creates.push(JSON.parse(String(init?.body ?? '{}')))
      createSignals.push(!!init?.signal)
      const next = createAnswers.shift()
      if (next) return next()
      return new Response(JSON.stringify({ id: 'rozo-pay-1', paymentLink: 'https://pay.rozo.ai/x', expiresAt: '2999-01-01T00:00:00.000Z' }), { status: 200 })
    }
    if (u.includes('/payment-api')) return new Response(JSON.stringify({ status: 'payment_unpaid' }), { status: 200 })
    return new Response('{}', { status: 200 })
  }) as typeof fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation(mockedImpl)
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
/** rozo-intents-api error shape (shared/cors.ts errorResponse). */
const upstreamError = (code: string) => JSON.stringify({ error: { code, message: 'x' }, requestId: '00000000-0000-4000-8000-000000000000' })
const refusal = (code: string, status = 503) => () => new Response(upstreamError(code), { status })

/**
 * Every refusal on the rozo-intents-api create path for a request that carries
 * source.stellarPayinMode, in path order (payment-api payment-handler create,
 * shared/stellar-dedicated-payin.ts). `row` says whether an order row for this
 * orderId exists when the refusal is sent; `fallback` is what the router does.
 * Rule: fall back exactly when the refusal is caused by the dedicated request
 * and no row exists. A row (or a refusal not about the pay-in mode) never
 * falls back: one order, one pay-in method.
 */
const UPSTREAM_REFUSALS: Array<{ step: string; status: number; code: string; row: boolean; dedicated: boolean; fallback: boolean }> = [
  { step: 'parse source.stellarPayinMode (value other than dedicated_address)', status: 400, code: 'invalidStellarPayinMode', row: false, dedicated: true, fallback: true },
  { step: 'scenario: native swap, rewards or MP merchant app; non-Stellar, non-USDC, blocked intent, anyAmount', status: 400, code: 'stellarPayinModeUnsupported', row: false, dedicated: true, fallback: true },
  { step: 'keyed create rate limit (before dedupe)', status: 429, code: 'rateLimited', row: false, dedicated: false, fallback: false },
  { step: 'dedupe: orderId exists in the other pay-in mode', status: 409, code: 'payinModeConflict', row: true, dedicated: true, fallback: false },
  { step: 'dedupe: orderId exists (same mode, resumed)', status: 409, code: 'orderIdConflict', row: true, dedicated: false, fallback: false },
  { step: 'provider is not rozo / routing check / no order expiry', status: 400, code: 'stellarPayinModeUnsupported', row: false, dedicated: true, fallback: true },
  { step: 'API key not bound to the app (checkDedicatedCredential)', status: 403, code: 'stellarDedicatedAddressNotAllowed', row: false, dedicated: true, fallback: true },
  { step: 'gate: allocation switch off', status: 503, code: 'stellarDedicatedAddressDisabled', row: false, dedicated: true, fallback: true },
  { step: 'gate: network mismatch', status: 503, code: 'stellarDedicatedAddressNetworkMismatch', row: false, dedicated: true, fallback: true },
  { step: 'gate: app policy not allowed', status: 403, code: 'stellarDedicatedAddressNotAllowed', row: false, dedicated: true, fallback: true },
  { step: 'gate read failed / order deps not configured / allocation error', status: 503, code: 'stellarDedicatedAddressUnavailable', row: false, dedicated: true, fallback: true },
  { step: 'allocation: address pool empty', status: 503, code: 'stellarDedicatedAddressCapacity', row: false, dedicated: true, fallback: true },
  { step: 'allocation: bad amount or expiry', status: 400, code: 'stellarPayinModeUnsupported', row: false, dedicated: true, fallback: true },
  { step: 'freeze route (stellar_fwd_freeze_route rpc error), allocation cancelled', status: 503, code: 'stellarRouteUnavailable', row: false, dedicated: true, fallback: true },
  { step: 'legacy freeze destination: frozen to another value', status: 409, code: 'stellarDedicatedAddressDestinationMismatch', row: false, dedicated: true, fallback: true },
  { step: 'insert or later failure without a dedicated code', status: 500, code: 'internalError', row: false, dedicated: false, fallback: false },
]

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

  it.each(UPSTREAM_REFUSALS)('upstream refusal table: $step ($status $code) -> fallback $fallback', ({ status, code, fallback }) => {
    expect(dedicatedFallbackReason(status, upstreamError(code))).toBe(fallback ? code : null)
  })

  it('the fallback list is exactly the pre-row dedicated refusals of the table (complete by construction)', () => {
    const fromTable = new Set(UPSTREAM_REFUSALS.filter((r) => r.fallback).map((r) => `${r.status}:${r.code}`))
    expect(new Set(PRE_ROW_DEDICATED_REFUSALS.map(([st, c]) => `${st}:${c}`))).toEqual(fromTable)
    for (const r of UPSTREAM_REFUSALS) expect(r.fallback, r.step).toBe(!r.row && r.dedicated)
  })

  it('reads the real upstream shape; a known code with another status, a flat body or garbage behave as specified', () => {
    expect(dedicatedFallbackReason(503, JSON.stringify({ code: 'stellarRouteUnavailable' }))).toBe('stellarRouteUnavailable')
    expect(dedicatedFallbackReason(500, upstreamError('stellarRouteUnavailable'))).toBeNull()
    expect(dedicatedFallbackReason(429, upstreamError('stellarDedicatedAddressCapacity'))).toBeNull()
    expect(dedicatedFallbackReason(503, 'not json')).toBeNull()
    expect(dedicatedFallbackReason(503, JSON.stringify({ error: 'stellarRouteUnavailable' }))).toBeNull()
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
    ['stellarRouteUnavailable', 503],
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
    ['stellarRouteUnavailable', 503],
  ])('while holding the checkout lock (XMR_BETA_MODE on): same fallback (%s), fence re-checked, retry carries its signal', async (code, status) => {
    createAnswers.push(refusal(code, status))
    const r = await create({ ...base, stellarPayinMode: 'dedicated_address' }, { ...ON, XMR_BETA_MODE: 'on' })
    expect(r.status).toBe(200)
    expect(creates).toHaveLength(2)
    expect(createSignals).toEqual([true, true])
    expect(creates[0].source.stellarPayinMode).toBe('dedicated_address')
    expect(creates[1].source.stellarPayinMode).toBeUndefined()
  })

  it.each([
    ['invalidAmount', 400],
    ['payinModeConflict', 409],
    ['orderIdConflict', 409],
    ['rateLimited', 429],
  ])('a refusal that is not pre-row dedicated (%s) is returned as it is, no retry', async (code, status) => {
    createAnswers.push(refusal(code, status))
    const r = await create({ ...base, stellarPayinMode: 'dedicated_address' }, ON)
    expect(creates).toHaveLength(1)
    expect(r.status).not.toBe(200)
  })
})

describe('STELLAR_DEDICATED_CREATE_REGION', () => {
  const R = 'us-east-1'
  const PINNED = { ...ON, STELLAR_DEDICATED_CREATE_REGION: R }
  const from = (region: string, status = 204) => () => new Response(null, { status, headers: { 'x-sb-edge-region': region } })
  const dedicated = { ...base, stellarPayinMode: 'dedicated_address' }
  const PLAIN = 'https://intentapiv4.rozo.ai/functions/v1/payment-api/'

  it('reads a region id; off, unset and malformed values mean no region', () => {
    expect(dedicatedCreateRegion({ STELLAR_DEDICATED_CREATE_REGION: ' us-east-1 ' })).toBe(R)
    for (const v of [undefined, '', 'off', 'on', 'true', 'US-EAST-1', 'us-east-1&x=1', 'us-east']) {
      expect(dedicatedCreateRegion({ STELLAR_DEDICATED_CREATE_REGION: v })).toBeNull()
    }
    expect(withRegion(PLAIN, null)).toBe(PLAIN)
    expect(withRegion(PLAIN, R)).toBe(`${PLAIN}?forceFunctionRegion=us-east-1`)
  })

  it('off: no probe, the create URL is unchanged', async () => {
    for (const env of [ON, { ...ON, STELLAR_DEDICATED_CREATE_REGION: 'off' }]) await create(dedicated, env)
    expect(probes).toHaveLength(0)
    expect(createUrls).toEqual([PLAIN, PLAIN])
  })

  it('on and the region answers: the dedicated create carries it; the probe is a keyless OPTIONS', async () => {
    probeAnswer = from(R)
    const r = await create(dedicated, PINNED)
    expect(r.status).toBe(200)
    expect(createUrls).toEqual([`${PLAIN}?forceFunctionRegion=us-east-1`])
    expect(probes).toHaveLength(1)
    expect(probes[0].url).toContain('forceFunctionRegion=us-east-1')
    expect(probes[0].init.headers).toBeUndefined()
    expect(probes[0].init.body).toBeUndefined()
  })

  it('any other create: no probe and no region', async () => {
    probeAnswer = from(R)
    await create(base, PINNED)
    await create({ payment_id: 'paymentSession_ded_test', source: { chainId: '8453', tokenSymbol: 'USDC' }, stellarPayinMode: 'dedicated_address' }, PINNED)
    expect(probes).toHaveLength(0)
    expect(createUrls).toEqual([PLAIN, PLAIN])
  })

  it.each([
    ['another region answered', from('eu-west-1')],
    ['no region header', () => new Response(null, { status: 204 })],
    ['region error', from(R, 503)],
    ['network error', () => Promise.reject(new Error('down'))],
    ['probe timeout', () => Promise.reject(new DOMException('t', 'TimeoutError'))],
  ])('region not usable (%s): one create without a region, order created', async (_n, answer) => {
    probeAnswer = answer
    const r = await create(dedicated, PINNED)
    expect(r.status).toBe(200)
    expect(createUrls).toEqual([PLAIN])
    expect(creates[0].source.stellarPayinMode).toBe('dedicated_address')
  })

  it('a request that never settles is dropped at the deadline and aborted', async () => {
    vi.useFakeTimers()
    try {
      let signal: AbortSignal | undefined
      const hang = ((_u: string, init: any) => {
        signal = init.signal
        return new Promise(() => {}) // ignores the abort on purpose
      }) as unknown as typeof fetch
      let done: string | null | undefined
      void probeRegion(R, hang).then((v) => { done = v })
      await vi.advanceTimersByTimeAsync(REGION_PROBE_TIMEOUT_MS - 1)
      expect(done).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(done).toBeNull()
      expect(signal!.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a response body whose cancel never finishes does not hold the probe', async () => {
    const stuck = new Response(new ReadableStream({ cancel: () => new Promise(() => {}) }), { status: 200, headers: { 'x-sb-edge-region': R } })
    expect(await probeRegion(R, (async () => stuck) as unknown as typeof fetch)).toBe(R)
  })

  it('the probe starts before the quote; the create is sent only after it settled', async () => {
    const order: string[] = []
    probeAnswer = async () => {
      order.push('probe start')
      await new Promise((r) => setTimeout(r, 20))
      order.push('probe end')
      return from(R)()
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) => {
      const u = String(input?.url ?? input)
      if (u.includes('/quote-invoice')) order.push('quote')
      if (u.includes('/payment-api') && init?.method === 'POST') order.push('create')
      return mockedImpl(input, init)
    }) as typeof fetch)
    await create(dedicated, { ...PINNED, XMR_BETA_MODE: 'on' })
    expect(order[0]).toBe('probe start')
    expect(order.indexOf('quote')).toBeGreaterThan(0)
    expect(order.indexOf('create')).toBeGreaterThan(order.indexOf('probe end'))
    expect(order.filter((o) => o === 'create')).toHaveLength(1)
  })

  it('a refused quote returns at once while the probe is still open', async () => {
    probeAnswer = () => new Promise(() => {})
    quoteAnswer = () => new Response('{}', { status: 404 })
    const r = await create(dedicated, PINNED)
    expect(r.status).toBe(404)
    expect(creates).toHaveLength(0)
  })

  it('the region changes the URL only: same body and headers as without it', async () => {
    const sent = async (env: Record<string, string>) => {
      installFetchMock()
      probeAnswer = from(R)
      vi.spyOn(Date, 'now').mockReturnValue(1_797_000_000_000)
      await create(dedicated, env)
      return { body: creates[0], headers: createHeaders[0] }
    }
    const off = await sent(ON)
    expect(await sent(PINNED)).toEqual(off)
  })

  it.each([
    ['network error', {}, () => { throw new Error('reset') }, 502],
    ['timeout under the checkout lock', { XMR_BETA_MODE: 'on' }, () => { throw new DOMException('t', 'TimeoutError') }, 503],
    ['gateway error', {}, () => new Response('bad gateway', { status: 502 }), 502],
  ])('unknown outcome of a create with a region (%s): never sent again', async (_n, extra, answer, status) => {
    probeAnswer = from(R)
    createAnswers.push(answer as () => Response)
    const r = await create(dedicated, { ...PINNED, ...extra })
    expect(r.status).toBe(status)
    expect(creates).toHaveLength(1)
  })

  it('a proven refusal before any order: the shared-address retry carries no region', async () => {
    probeAnswer = from(R)
    createAnswers.push(refusal('stellarDedicatedAddressCapacity'))
    const r = await create(dedicated, PINNED)
    expect(r.status).toBe(200)
    expect(createUrls).toEqual([`${PLAIN}?forceFunctionRegion=us-east-1`, PLAIN])
    expect(creates[1].source.stellarPayinMode).toBeUndefined()
  })
})
