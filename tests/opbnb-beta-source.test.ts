/**
 * opBNB (chain 204, NOT BNB Smart Chain) USDT as a beta stable source.
 *
 * - Closed by default: opens only with "USDT@204" in NATIVE_SOURCES_BETA AND
 *   `?beta=opbnb` on the request. Without both, every response is unchanged.
 * - opBNB USDT has 18 decimals; amounts are compared in integer raw units.
 * - Before any funder payment for a 204-sourced order the payin is verified
 *   independently (celo-finality.ts OPBNB_FINALITY): real USDT contract,
 *   order receiver, amount, tx success, finalized block with the same hash on
 *   two RPCs. OPBNB_FULFILLMENT_PAUSED unset = paused.
 * - Per-order cap OPBNB_MAX_USD (500); Stripe and Bitrefill never take opBNB.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleCreateInvoice, resolveSource } from '../src/routes/create-invoice'
import { handleQuoteInvoice } from '../src/routes/pay-invoice-admin'
import { handleRozoWebhook, type FulfillmentRecord } from '../src/routes/webhook'
import {
  OPBNB_MAX_USD,
  STABLE_SOURCES,
  parseNativeSources,
  stableTokensFor,
  supportedSources,
  withBetaSources,
} from '../src/routes/native-sources'
import {
  OPBNB_FINALITY,
  OPBNB_PRIMARY_RPC,
  OPBNB_SECOND_RPC_DEFAULT,
  OPBNB_USDT,
  celoPayinTerms,
  celoSettlementGate,
  finalityChainFor,
  isCeloChain,
  isOpbnbChain,
  opbnbFulfillmentPaused,
  parseTokenAtomic,
  receiptHasTransfer,
} from '../src/routes/celo-finality'
import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import { boundCoinbaseLink, boundRozoOrder } from './helpers/coinbase-binding'

const PROD_NATIVE = 'ETH@8453,ETH@1,BNB@56,SOL@900,ETH@42161,POL@137'
const PROD_BETA = 'ZEC@9133,BTC@9000'
const OPBNB_USDT_CHECKSUM = '0x9e5AAC1Ba1a2e6aEd6b32689DFcF62A509Ca96f3'
const OPBNB = { chainId: '204', tokenSymbol: 'USDT' }
const E18 = 10n ** 18n

// ── Beta gate (pure) ───────────────────────────────────────────────────────

describe('opBNB beta gate: native-sources', () => {
  const base = parseNativeSources(PROD_NATIVE)

  it('not a default stable source; BSC (56) unchanged', () => {
    expect(STABLE_SOURCES['204']).toBeUndefined()
    expect(stableTokensFor('204', base)).toBeUndefined()
    expect(supportedSources(STABLE_SOURCES, base)['204']).toBeUndefined()
    expect(STABLE_SOURCES['56']).toEqual(['USDC', 'USDT'])
  })

  it('opens only with BOTH the env key and ?beta=opbnb', () => {
    const cases: Array<[string, string, boolean]> = [
      [PROD_BETA, 'https://x/q', false],
      [PROD_BETA, 'https://x/q?beta=opbnb', false], // env key missing
      [`${PROD_BETA},USDT@204`, 'https://x/q', false], // param missing
      [`${PROD_BETA},USDT@204`, 'https://x/q?beta=usdt', false], // token symbol is not the param
      [`${PROD_BETA},USDT@204`, 'https://x/q?beta=bnb', false],
      [`${PROD_BETA},USDT@204`, 'https://x/q?beta=opbnb', true],
      [`${PROD_BETA},USDT@204`, 'https://x/q?beta=btc,opbnb', true],
    ]
    for (const [env, url, open] of cases) {
      const allowed = withBetaSources(base, env, url)
      expect(allowed.has('USDT@204'), `${env} ${url}`).toBe(open)
      expect(supportedSources(STABLE_SOURCES, allowed)['204']).toEqual(open ? ['USDT'] : undefined)
      const r = resolveSource(OPBNB, allowed) as any
      if (open) expect(r.resolved).toMatchObject({ chainId: '204', tokenSymbol: 'USDT', tokenAddress: OPBNB_USDT_CHECKSUM })
      else expect(r.error).toBeTruthy()
    }
  })

  it('USDC on opBNB is never a source, even with the beta open', () => {
    const allowed = withBetaSources(base, `${PROD_BETA},USDT@204`, 'https://x/q?beta=opbnb')
    expect((resolveSource({ chainId: '204', tokenSymbol: 'USDC' }, allowed) as any).error).toBeTruthy()
  })

  it('chain id recognition: 204 is opBNB, 56 is not; Celo unaffected', () => {
    for (const v of ['204', 204, 'eip155:204', '0xcc', '0204', 'opbnb']) expect(isOpbnbChain(v)).toBe(true)
    for (const v of ['56', 56, 'bsc', '42220', '', null, undefined, {}]) expect(isOpbnbChain(v as any)).toBe(false)
    expect(finalityChainFor('204')).toBe(OPBNB_FINALITY)
    expect(finalityChainFor('56')).toBeNull()
    expect(isCeloChain('204')).toBe(false)
  })
})

// ── 18-decimal amounts ─────────────────────────────────────────────────────

describe('opBNB USDT 18-decimal amounts', () => {
  const RECEIVER = '0x1111111111111111111111111111111111111111'
  const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
  const pad = (a: string) => '0x' + a.slice(2).toLowerCase().padStart(64, '0')
  const log = (value: bigint, token = OPBNB_USDT) => ({
    address: token,
    topics: [TRANSFER, pad('0x2222222222222222222222222222222222222222'), pad(RECEIVER)],
    data: '0x' + value.toString(16).padStart(64, '0'),
    removed: false,
  })

  it('parses with 18 decimals, integer only', () => {
    expect(parseTokenAtomic('1', 18)).toBe(E18)
    expect(parseTokenAtomic('10.595', 18)).toBe(10_595_000_000_000_000_000n)
    expect(parseTokenAtomic('0.000000000000000001', 18)).toBe(1n) // 1 raw unit
    expect(parseTokenAtomic('0.0000000000000000011', 18)).toBeNull() // beyond precision
    expect(parseTokenAtomic('0.0000000000000000010', 18)).toBe(1n) // trailing zero harmless
    expect(parseTokenAtomic('1e18', 18)).toBeNull()
    expect(parseTokenAtomic('-1', 18)).toBeNull()
    expect(parseTokenAtomic('500.000000000000000001', 18)).toBe(500n * E18 + 1n)
  })

  it('order terms use 18 decimals, not 6', () => {
    const t = celoPayinTerms(
      { source: { txHash: '0x' + 'ab'.repeat(32), tokenSymbol: 'USDT', tokenAddress: OPBNB_USDT_CHECKSUM, receiverAddress: RECEIVER, amount: '10.61' } },
      null,
      OPBNB_FINALITY,
    ) as any
    expect(t.ok).toBe(true)
    expect(t.amountAtomic).toBe(10_610_000_000_000_000_000n)
    expect(t.token).toBe(OPBNB_USDT)
  })

  it('underpay boundary: exactly the amount passes, 1 raw unit less fails; dust below 6 decimals counts', () => {
    const amountAtomic = parseTokenAtomic('10.610000000000000001', 18)!
    const terms = { token: OPBNB_USDT, receivers: [RECEIVER], amountAtomic }
    expect(receiptHasTransfer({ logs: [log(amountAtomic)] }, terms)).toBe(true)
    expect(receiptHasTransfer({ logs: [log(amountAtomic - 1n)] }, terms)).toBe(false)
    // A 6-decimal reading of the order amount (10_610_000) must never satisfy an 18-decimal order.
    expect(receiptHasTransfer({ logs: [log(10_610_000n)] }, { ...terms, amountAtomic: parseTokenAtomic('10.61', 18)! })).toBe(false)
  })

  it('a fake token with the same symbol is refused (order terms and receipt)', () => {
    const FAKE = '0x' + '9e'.repeat(20)
    const t = celoPayinTerms(
      { source: { txHash: '0x' + 'ab'.repeat(32), tokenSymbol: 'USDT', tokenAddress: FAKE, receiverAddress: RECEIVER, amount: '1' } },
      null,
      OPBNB_FINALITY,
    ) as any
    expect(t.ok).toBe(false)
    expect(t.reason).toMatch(/not opBNB USDT/)
    expect(receiptHasTransfer({ logs: [log(100n * E18, FAKE)] }, { token: OPBNB_USDT, receivers: [RECEIVER], amountAtomic: E18 })).toBe(false)
    // BSC USDT address on an opBNB order is also refused.
    const bsc = celoPayinTerms(
      { source: { txHash: '0x' + 'ab'.repeat(32), tokenSymbol: 'USDT', tokenAddress: '0x55d398326f99059fF775485246999027B3197955', receiverAddress: RECEIVER, amount: '1' } },
      null,
      OPBNB_FINALITY,
    ) as any
    expect(bsc.ok).toBe(false)
  })

  it('pause switch is fail closed: only exactly "off" opens', () => {
    expect(opbnbFulfillmentPaused({})).toBe(true)
    for (const v of ['on', 'OFF', ' off', '', 'false']) expect(opbnbFulfillmentPaused({ OPBNB_FULFILLMENT_PAUSED: v })).toBe(true)
    expect(opbnbFulfillmentPaused({ OPBNB_FULFILLMENT_PAUSED: 'off' })).toBe(false)
    // The Celo switch has no say over opBNB.
    expect(opbnbFulfillmentPaused({ CELO_FULFILLMENT_PAUSED: 'off' })).toBe(true)
  })

  it('OPBNB_RPC_URL on the primary host or not https: refused without paying', async () => {
    const order = { source: { chainId: '204', txHash: '0x' + 'ab'.repeat(32), tokenSymbol: 'USDT', tokenAddress: OPBNB_USDT, receiverAddress: RECEIVER, amount: '1' } }
    const f = vi.fn(async () => Response.json({ jsonrpc: '2.0', id: 1, result: null }))
    for (const bad of [OPBNB_PRIMARY_RPC, 'http://opbnb-rpc.publicnode.com', 'not a url']) {
      const g = await celoSettlementGate({ OPBNB_FULFILLMENT_PAUSED: 'off', OPBNB_RPC_URL: bad }, { chainHints: [], order }, { fetch: f as any })
      expect(g).toMatchObject({ applies: true, ok: false })
      expect((g as any).reason).toMatch(/OPBNB_RPC_URL/)
    }
    expect(f).not.toHaveBeenCalled()
  })
})

// ── quote-invoice / create-invoice ─────────────────────────────────────────

const SESSION_ID = 'paymentSession_opbnb_beta_test'
let createCalls = 0
let createdIntent: any = null
let intentsRefuses = false
let invoiceAmount = '5.00'

function makeKvStub() {
  const store = new Map<string, string>()
  return { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => void store.set(k, v) }
}

function makeCreateEnv(extra: Record<string, string> = {}): Env {
  return {
    PAYINVOICE_ADMIN_SECRET: 'test-admin-secret',
    ROZO_INTENTS_API_KEY: 'test-key',
    ATOMIC_STORE: makeAtomicStoreMock(),
    ROZO_TEST_LINK_SECRET: 'test-link-secret',
    MPP_STORE: makeKvStub(),
    NATIVE_SOURCES: PROD_NATIVE,
    NATIVE_SOURCES_BETA: `${PROD_BETA},USDT@204`,
    ZEC_RAIL: 'custody',
    ...extra,
  } as unknown as Env
}

function stubCreateFetch() {
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (u.includes('payments.coinbase.com/next-api/')) {
      return new Response(JSON.stringify({
        paymentSessionId: SESSION_ID,
        status: 'PAYMENT_SESSION_STATUS_CREATED',
        amount: invoiceAmount,
        asset: 'usdc',
        expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
        customerDisplay: { merchantName: 'OpenRouter, Inc' },
        target: { paymentTargetWallet: { address: '0x4C3f2E391498e2590bd327a7A1CAA68Dd42c4647', network: 'PAYMENT_TARGET_NETWORK_BASE' } },
      }), { status: 200 })
    }
    if (u.includes('/quote-invoice')) {
      return new Response(JSON.stringify({ invoice: { amount: invoiceAmount }, merchant: 'OpenRouter, Inc', linkId: SESSION_ID }), { status: 200 })
    }
    if (u.includes('/payments/order/')) return new Response('{"error":{"code":"paymentNotFound"}}', { status: 404 })
    if (u.includes('/payment-api') && init?.method === 'POST' && !u.includes('/checkout')) {
      createCalls++
      createdIntent = JSON.parse(String(init?.body ?? '{}'))
      if (intentsRefuses) {
        return new Response('{"error":{"code":"invalidRequest","message":"source chain 204 is not enabled"}}', { status: 400 })
      }
      return new Response(JSON.stringify({
        id: 'rozo-pay-opbnb',
        status: 'payment_unpaid',
        paymentLink: 'https://pay.rozo.ai/o',
        expiresAt: '2999-01-01T01:00:00.000Z',
        source: { chainId: '204', tokenSymbol: 'USDT', tokenAddress: OPBNB_USDT_CHECKSUM, amount: '5.05', receiverAddress: '0x1111111111111111111111111111111111111111' },
        destination: { chainId: '8453', tokenSymbol: 'USDC', amount: '5.00' },
      }), { status: 200 })
    }
    if (u.includes('/payment-api/payments/')) return new Response('{"error":{"code":"paymentNotFound"}}', { status: 404 })
    return new Response('{}', { status: 200 })
  }) as typeof fetch)
}

async function post(handler: (r: Request, e: Env) => Promise<Response>, body: Record<string, unknown>, env: Env, query = '') {
  const res = await handler(
    new Request(`https://mpp.test/x${query}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    env,
  )
  return { status: res.status, text: await res.text() }
}

describe('opBNB beta: quote-invoice and create-invoice', () => {
  beforeEach(() => {
    createCalls = 0
    createdIntent = null
    intentsRefuses = false
    invoiceAmount = '5.00'
    stubCreateFetch()
  })
  afterEach(() => vi.restoreAllMocks())

  // quoteId / receipts carry timestamps and random ids; compare the stable fields.
  const stable = (text: string) => {
    const j = JSON.parse(text)
    return JSON.stringify({ sup: j.supportedSources, callerPays: j.callerPays, title: j.title, sourceMeta: j.sourceMeta, keys: Object.keys(j).sort() })
  }

  it('default quote is identical with and without the new env key, and with ?beta=opbnb but no env key', async () => {
    const prod = await post(handleQuoteInvoice as any, { payment_id: SESSION_ID }, makeCreateEnv({ NATIVE_SOURCES_BETA: PROD_BETA }))
    const withKey = await post(handleQuoteInvoice as any, { payment_id: SESSION_ID }, makeCreateEnv())
    const paramOnly = await post(handleQuoteInvoice as any, { payment_id: SESSION_ID }, makeCreateEnv({ NATIVE_SOURCES_BETA: PROD_BETA }), '?beta=opbnb')
    expect(prod.status).toBe(200)
    expect(JSON.parse(prod.text).supportedSources['204']).toBeUndefined()
    expect(stable(withKey.text)).toBe(stable(prod.text))
    expect(stable(paramOnly.text)).toBe(stable(prod.text))
  })

  it('?beta=opbnb with the env key lists opBNB USDT and nothing else changes', async () => {
    const plain = JSON.parse((await post(handleQuoteInvoice as any, { payment_id: SESSION_ID }, makeCreateEnv())).text)
    const beta = JSON.parse((await post(handleQuoteInvoice as any, { payment_id: SESSION_ID }, makeCreateEnv(), '?beta=opbnb')).text)
    expect(beta.supportedSources['204']).toEqual(['USDT'])
    const { ['204']: _x, ...rest } = beta.supportedSources
    expect(rest).toEqual(plain.supportedSources)
  })

  it('without the beta: opBNB create refused before any upstream call', async () => {
    const r = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: OPBNB }, makeCreateEnv())
    expect(r.status).toBe(400)
    expect(JSON.parse(r.text).code).toBe('UNSUPPORTED_SOURCE')
    expect(createCalls).toBe(0)
  })

  it('with the beta: creates upstream with the real opBNB USDT contract', async () => {
    const r = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: OPBNB }, makeCreateEnv(), '?beta=opbnb')
    expect(r.status).toBeLessThan(300)
    expect(createCalls).toBe(1)
    expect(createdIntent.source).toMatchObject({ chainId: '204', tokenSymbol: 'USDT', tokenAddress: OPBNB_USDT_CHECKSUM })
  })

  it('a client-sent fake token address is ignored: the server-side contract is used', async () => {
    const r = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: { ...OPBNB, tokenAddress: '0x' + '9e'.repeat(20) } }, makeCreateEnv(), '?beta=opbnb')
    expect(r.status).toBeLessThan(300)
    expect(createdIntent.source.tokenAddress).toBe(OPBNB_USDT_CHECKSUM)
  })

  it('intents refuses 204 (intake off): clear error, no order handed out', async () => {
    intentsRefuses = true
    const r = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: OPBNB }, makeCreateEnv(), '?beta=opbnb')
    expect(createCalls).toBe(1)
    expect(r.status).toBeGreaterThanOrEqual(400)
    const j = JSON.parse(r.text)
    expect(j.ok).not.toBe(true)
    expect(r.text).not.toContain('pay.rozo.ai')
    expect(r.text).not.toContain('0x1111111111111111111111111111111111111111')
  })

  it(`per-order cap: above $${OPBNB_MAX_USD} refused before any upstream call`, async () => {
    expect(OPBNB_MAX_USD).toBe(500)
    invoiceAmount = '600.00'
    const r = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: OPBNB }, makeCreateEnv(), '?beta=opbnb')
    expect(r.status).toBe(400)
    expect(JSON.parse(r.text).message).toContain('$500 per invoice')
    expect(createCalls).toBe(0)
  })
})

// ── Settlement gate: webhook path ──────────────────────────────────────────

const WEBHOOK_SECRET = 'test-webhook-secret'
const PL = 'pl_testOpbnbGate1'
const ROZO_ID = '88888888-3333-4444-5555-666666666666'
const RECEIVER = '0x1111111111111111111111111111111111111111'
const PAYER = '0x2222222222222222222222222222222222222222'
const TX = '0x' + 'ab'.repeat(32)
const BLOCK = 0x100
const HASH = '0x' + 'cd'.repeat(32)
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const pad = (a: string) => '0x' + a.slice(2).toLowerCase().padStart(64, '0')
const hex = (n: number | bigint) => '0x' + BigInt(n).toString(16)

async function signed(evt: unknown): Promise<Request> {
  const body = JSON.stringify(evt)
  const ts = Date.now().toString()
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${ts}.${body}`))))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  return new Request('https://apiserver.mpprouter.dev/v1/services/rozo-agent-api/webhook', {
    method: 'POST',
    headers: { 'x-rozo-timestamp': ts, 'x-rozo-signature': `sha256=${sig}`, 'content-type': 'application/json' },
    body,
  })
}

function makeKv() {
  const store = new Map<string, string>()
  return {
    _store: store,
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
    list: async () => ({ keys: [], list_complete: true, cursor: undefined }),
  }
}

function makeGateEnv(overrides: Record<string, unknown> = {}) {
  const kv = makeKv()
  const env: Record<string, unknown> = {
    MPP_STORE: kv,
    ATOMIC_STORE: makeAtomicStoreMock(),
    ROZO_WEBHOOK_SECRET: WEBHOOK_SECRET,
    PAYINVOICE_ADMIN_SECRET: 'test-admin-secret',
    BASE_RPC_URL: 'https://rpc.test/primary',
    DINGTALK_ACCESS_TOKEN: 'dt-test-token',
    ROZO_INTENTS_API_KEY: 'test-rozo-key',
    ROZO_DELIVERED_REPORT_ENABLED: 'false',
    CELO_FULFILLMENT_PAUSED: 'off',
    OPBNB_FULFILLMENT_PAUSED: 'off',
    ...overrides,
  }
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k]
  return { env: env as unknown as Env, kv }
}

interface View { finalized: number; receiptToken?: string; value?: bigint; blockHash?: string }

function stubGate(
  rpc1: View,
  rpc2: View,
  orderAmount = '1.00',
  crediting: Record<string, unknown> = { creditedBlockHash: HASH, quotaConsumed: true },
) {
  const calls = { pay: 0, rpc: 0 }
  const answer = (v: View, body: any) => {
    calls.rpc++
    if (body.method === 'eth_getTransactionReceipt') {
      return Response.json({
        jsonrpc: '2.0', id: 1,
        result: {
          transactionHash: TX, status: '0x1', blockNumber: hex(BLOCK), blockHash: HASH,
          logs: [{ address: v.receiptToken ?? OPBNB_USDT, topics: [TRANSFER, pad(PAYER), pad(RECEIVER)], data: pad(hex(v.value ?? E18)), removed: false }],
        },
      })
    }
    if (body.method === 'eth_getBlockByNumber' && body.params[0] === 'finalized') {
      return Response.json({ jsonrpc: '2.0', id: 1, result: { number: hex(v.finalized), hash: '0x' + 'ef'.repeat(32) } })
    }
    if (body.method === 'eth_getBlockByNumber') return Response.json({ jsonrpc: '2.0', id: 1, result: { number: body.params[0], hash: v.blockHash ?? HASH } })
    return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'unknown' } })
  }
  const order = boundRozoOrder(ROZO_ID, PL, {
    status: 'payment_payin_completed',
    source: { amount: orderAmount, chainId: '204', tokenSymbol: 'USDT', tokenAddress: OPBNB_USDT_CHECKSUM, receiverAddress: RECEIVER, txHash: TX, ...crediting },
  })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.startsWith(OPBNB_PRIMARY_RPC)) return answer(rpc1, JSON.parse(String(init?.body)))
    if (url.startsWith(OPBNB_SECOND_RPC_DEFAULT)) return answer(rpc2, JSON.parse(String(init?.body)))
    if (url.includes('oapi.dingtalk.com')) return Response.json({ errcode: 0 })
    if (url.includes('agentapi.rozo.ai/pay-invoice')) {
      calls.pay++
      return new Response(JSON.stringify({ success: true, coinbase: { protocolVersion: 'v1', captured: true, link: { usageCount: 1, maxUsage: 1 } } }), { status: 200 })
    }
    if (url.includes('payments.coinbase.com/next-api/')) return Response.json(boundCoinbaseLink(PL))
    if (url.includes('intentapiv4.rozo.ai')) return Response.json(order)
    // Base funder balance: ample.
    return Response.json({ jsonrpc: '2.0', id: 1, result: hex(100_000_000_000n) })
  }))
  return calls
}

let seq = 0
function event() {
  return {
    event_id: `evt-opbnb-${++seq}`,
    type: 'payment_payin_completed',
    timestamp: new Date().toISOString(),
    data: {
      id: ROZO_ID, appId: 'merchant_openrouter', orderId: PL, status: 'payment_payin_completed',
      source: { amount: '1.00', chainId: '204', txHash: TX },
      destination: { amount: '1.00', chainId: '8453', txHash: null },
    },
  }
}

describe('opBNB settlement gate: webhook payin_completed (early Coinbase payment)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })
  const FIN = { finalized: BLOCK + 10 }
  const NOT_FIN = { finalized: BLOCK - 1 }

  it('funder balance ample, payin NOT finalized: zero Coinbase payment calls', async () => {
    const calls = stubGate(NOT_FIN, NOT_FIN)
    const { env, kv } = makeGateEnv()
    const res = (await (await handleRozoWebhook(await signed(event()), env)).json()) as any
    expect(calls.pay).toBe(0)
    expect(res.reason).toMatch(/opBNB payin block not finalized/)
    const r: FulfillmentRecord = JSON.parse(kv._store.get(`invoice-fulfillment:${PL}`)!)
    expect(r.status).not.toBe('paid')
  })

  it('finalized on only one RPC: zero payment calls', async () => {
    const calls = stubGate(FIN, NOT_FIN)
    const { env } = makeGateEnv()
    await handleRozoWebhook(await signed(event()), env)
    expect(calls.pay).toBe(0)
  })

  it('pause switch unset (the default): zero payment calls and no opBNB reads', async () => {
    const calls = stubGate(FIN, FIN)
    const { env } = makeGateEnv({ OPBNB_FULFILLMENT_PAUSED: undefined })
    await handleRozoWebhook(await signed(event()), env)
    expect(calls.pay).toBe(0)
    expect(calls.rpc).toBe(0)
  })

  it('fake token with the same symbol in the receipt: zero payment calls', async () => {
    const fake = { ...FIN, receiptToken: '0x' + '9e'.repeat(20) }
    const calls = stubGate(fake, fake)
    const { env } = makeGateEnv()
    await handleRozoWebhook(await signed(event()), env)
    expect(calls.pay).toBe(0)
  })

  it('underpaid by 1 raw unit (18 decimals): zero payment calls', async () => {
    const under = { ...FIN, value: E18 - 1n }
    const calls = stubGate(under, under)
    const { env } = makeGateEnv()
    await handleRozoWebhook(await signed(event()), env)
    expect(calls.pay).toBe(0)
  })

  it('canonical block hash differs from the receipt on one RPC: zero payment calls', async () => {
    const calls = stubGate(FIN, { ...FIN, blockHash: '0x' + '12'.repeat(32) })
    const { env } = makeGateEnv()
    await handleRozoWebhook(await signed(event()), env)
    expect(calls.pay).toBe(0)
  })

  it('finalized, but the order lacks the crediting fields (intents not ready): zero payment calls', async () => {
    for (const crediting of [{}, { creditedBlockHash: HASH }, { quotaConsumed: true }, { creditedBlockHash: HASH, quotaConsumed: 'true' }]) {
      const calls = stubGate(FIN, FIN, '1.00', crediting)
      const { env } = makeGateEnv()
      await handleRozoWebhook(await signed(event()), env)
      expect(calls.pay).toBe(0)
      vi.unstubAllGlobals()
    }
  })

  it('credited block hash differs from the finalized payin block: zero payment calls', async () => {
    const calls = stubGate(FIN, FIN, '1.00', { creditedBlockHash: '0x' + '34'.repeat(32), quotaConsumed: true })
    const { env } = makeGateEnv()
    await handleRozoWebhook(await signed(event()), env)
    expect(calls.pay).toBe(0)
  })

  it('manual /admin/pay-invoice is excluded for an opBNB invoice even when finalized', async () => {
    const calls = stubGate(FIN, FIN)
    const { env } = makeGateEnv()
    await handleRozoWebhook(await signed(event()), env) // creates the record (and pays once)
    const before = calls.pay
    const { handleAdminPayInvoice } = await import('../src/routes/pay-invoice-admin')
    const res = await handleAdminPayInvoice(
      new Request('https://apiserver.mpprouter.dev/admin/pay-invoice', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-admin-secret', 'x-admin-secret': 'test-admin-secret' },
        body: JSON.stringify({ payment_id: PL }),
      }),
      env,
    )
    expect(calls.pay).toBe(before)
    expect(res.status).toBe(409)
    const j = (await res.json()) as any
    expect(j.error?.code ?? j.code).toBe('CELO_NOT_VERIFIED')
    expect(JSON.stringify(j)).toContain('manual pay is excluded for opBNB')
  })

  it('finalized on both RPCs, real USDT, exact amount: pays once', async () => {
    const calls = stubGate(FIN, FIN)
    const { env, kv } = makeGateEnv()
    await handleRozoWebhook(await signed(event()), env)
    expect(calls.pay).toBe(1)
    const r: FulfillmentRecord = JSON.parse(kv._store.get(`invoice-fulfillment:${PL}`)!)
    expect(r.status).toBe('paid')
  })
})
