/**
 * XMR Beta money guards and provider adapters:
 *   - webhook.ts receipt guard: an XMR-tagged order is never settled while its
 *     confirmed receipt is below the invoice (in-band underpay included);
 *     every other order is settled exactly as before.
 *   - provider create verification (destination, chain, token, amount) and
 *     the never-retry rule; provider status mapping (chain mocks: wrong token,
 *     refund, review, below minimum).
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Env } from '../src/index'
import { verifyCoinbaseOrderBinding, xmrReceiptGuard } from '../src/routes/webhook'
import { bindingUpstream } from './helpers/coinbase-binding'
import { makeMoneroAddress } from './helpers/monero'
import {
  changenowView,
  createSwap,
  quoteChangeNow,
  quoteWagyu,
  resetXmrProviderCaches,
  verifyChangeNowCreate,
  verifyWagyuCreate,
  wagyuView,
  type CreateRequest,
} from '../src/routes/xmr-beta-providers'
import { composeXmrState } from '../src/routes/xmr-beta'

const PL = 'pl_xmrGuard01'
const ROZO = 'rozo-guard-1'
const RECEIVE = '0x1111111111111111111111111111111111111111'
const DEPOSIT = makeMoneroAddress(42, 3)
const REFUND = makeMoneroAddress(18, 4)

function kv(entries: Record<string, string> = {}) {
  const m = new Map(Object.entries(entries))
  return { get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => { m.set(k, v) }, delete: async () => {} }
}

function env(tagged: boolean): Env {
  return {
    ROZO_INTENTS_API_KEY: 'k',
    MPP_STORE: kv(tagged ? { [`xmrb:tag:${PL}`]: '{"orderId":"xmr_x"}' } : {}),
  } as unknown as Env
}

afterEach(() => {
  vi.restoreAllMocks()
  resetXmrProviderCaches()
})

async function bind(e: Env, order: Record<string, unknown>, invoiceAmount = '50.00') {
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url
    return bindingUpstream(url, init, { plId: PL, rozoId: ROZO, order, invoiceAmount }) ?? new Response('{}', { status: 404 })
  }) as typeof fetch)
  return verifyCoinbaseOrderBinding(e, { plId: PL, rozoPaymentId: ROZO, eventType: 'payment_payout_completed', eventAppId: null }, { retryDelaysMs: [] })
}

describe('receipt guard (webhook binding)', () => {
  // In-band underpay: $49.50 received for a $50.00 invoice (short $0.50,
  // inside the existing tolerance band that pays non-XMR orders in full).
  const inBand = { source: { amount: '50.50', amountReceived: '49.50', chainId: '8453' }, destination: { amount: '50.50' } }

  it('non-XMR order: in-band underpay still binds exactly as before', async () => {
    const r = await bind(env(false), inBand)
    expect(r.ok).toBe(true)
  })

  it('XMR-tagged link: in-band underpay is held terminally (no pay, failure alert path)', async () => {
    const r = await bind(env(true), inBand)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.terminal).toBe(true)
      expect(r.reason).toMatch(/XMR order: confirmed receipt 49500000 below invoice 50000000/)
    }
  })

  it('XMR by order metadata alone (KV tag missing) is also held', async () => {
    const r = await bind(env(false), { ...inBand, metadata: { client: 'xmr-beta' } })
    expect(r.ok).toBe(false)
  })

  it('XMR order with receipt >= invoice binds (overpay too)', async () => {
    for (const received of ['50.00', '50.50', '60.00']) {
      const r = await bind(env(true), { source: { amount: '50.50', amountReceived: received }, destination: { amount: '50.50' } })
      expect(r.ok, received).toBe(true)
    }
  })

  it('XMR order with unreadable receipt is deferred, never paid', async () => {
    const r = await bind(env(true), { source: { amount: '50.50' }, destination: { amount: '50.50' } })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.terminal).toBe(false)
  })

  it('guard alone: non-XMR returns null without reading the order amounts', async () => {
    expect(await xmrReceiptGuard(env(false), PL, { source: {} }, 1n)).toBeNull()
    expect(await xmrReceiptGuard({ MPP_STORE: { get: async () => { throw new Error('kv down') } } } as unknown as Env, PL, {}, 1n)).toBeNull()
  })
})

describe('provider create verification', () => {
  const req: CreateRequest = { provider: 'wagyu', chainId: 8453, xmrAtomic: 151_470_590_000n, toAddress: RECEIVE, refundAddress: REFUND }
  const wagyuOk = {
    orderId: 'wg_1', sessionId: '0123456789abcdef0123', depositAddress: DEPOSIT, depositChainId: 0, depositTokenSymbol: 'XMR',
    depositAmount: '151470590000', toChainId: 8453, toToken: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', toAddress: RECEIVE.toUpperCase().replace('0X', '0x'),
    expiresAt: '2026-12-09T01:00:00Z', expectedOutput: '51000000',
  }

  it('Wagyu: matching response is accepted (address compare is case-insensitive)', () => {
    const r = verifyWagyuCreate(wagyuOk, req)
    expect(r.kind).toBe('created')
    if (r.kind === 'created') expect(r.swap).toMatchObject({ providerOrderId: 'wg_1', depositAddress: DEPOSIT, credential: '0123456789abcdef0123' })
  })

  it('Wagyu: wrong destination, chain, token (USDC.e / USDT), amount or deposit address is a mismatch', () => {
    const cases: Record<string, unknown>[] = [
      { toAddress: '0x9999999999999999999999999999999999999999' },
      { toChainId: 42161 },
      { toToken: '0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8' }, // USDC.e on Arbitrum
      { toToken: '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2' }, // USDT on Base
      { depositAmount: '151470590001' },
      { depositAddress: 'not-a-monero-address' },
      { depositChainId: 1 },
    ]
    for (const c of cases) expect(verifyWagyuCreate({ ...wagyuOk, ...c }, req).kind, JSON.stringify(c)).toBe('mismatch')
  })

  it('ChangeNOW: payout address, network, ticker and amount checked; extra id kept', () => {
    const cnReq: CreateRequest = { ...req, provider: 'changenow', chainId: 42161 }
    const ok = { id: 'abc123def456', payinAddress: DEPOSIT, payoutAddress: RECEIVE, fromCurrency: 'xmr', fromNetwork: 'xmr', toCurrency: 'usdc', toNetwork: 'arbitrum', fromAmount: 0.15147059, toAmount: 51.2, flow: 'standard' }
    const r = verifyChangeNowCreate({ ...ok, payinExtraId: '12345' }, cnReq)
    expect(r.kind).toBe('created')
    if (r.kind === 'created') expect(r.swap.extraId).toBe('12345')
    for (const c of [{ payoutAddress: '0x9999999999999999999999999999999999999999' }, { toCurrency: 'arbusdce' }, { toNetwork: 'base' }, { fromAmount: 0.15 }, { toCurrency: 'usdt' }]) {
      expect(verifyChangeNowCreate({ ...ok, ...c }, cnReq).kind, JSON.stringify(c)).toBe('mismatch')
    }
  })

  it('createSwap: one fetch per call; timeout and 5xx are unknown; 4xx is a refusal', async () => {
    const calls: string[] = []
    let mode: 'timeout' | '500' | '400' = 'timeout'
    vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any) => {
      calls.push(typeof input === 'string' ? input : input.url)
      if (mode === 'timeout') throw new DOMException('timed out', 'TimeoutError')
      if (mode === '500') return new Response('x', { status: 502 })
      return new Response('{"code":"invalid_request"}', { status: 400 })
    }) as typeof fetch)
    expect((await createSwap({}, req)).kind).toBe('unknown')
    mode = '500'
    expect((await createSwap({}, req)).kind).toBe('unknown')
    mode = '400'
    const r = await createSwap({}, req)
    expect(r).toEqual({ kind: 'rejected', status: 400, code: 'invalid_request' })
    expect(calls).toEqual(['https://api.wagyu.xyz/v2/swaps', 'https://api.wagyu.xyz/v2/swaps', 'https://api.wagyu.xyz/v2/swaps'])
  })
})

describe('provider quotes', () => {
  it('Wagyu below its own minimum still answers 200 and is flagged; ChangeNOW deposit_too_small is flagged', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('wagyu')) {
        return Response.json({ toAmount: '3221896', fromAmount: '10000000000', fromAmountUsd: '3.47', toSymbol: 'USDC', feeFraction: 0, minDepositUsd: 25, isXmrInput: true })
      }
      if (url.includes('min-amount')) return Response.json({ minAmount: 0.0121691 })
      return Response.json({ error: 'deposit_too_small', message: 'Out of min amount' }, { status: 400 })
    }) as typeof fetch)
    const wg = await quoteWagyu(10_000_000_000n, 8453)
    expect(wg).toMatchObject({ available: true, belowMinimum: true, estUsdcAtomic: 3_221_896n, providerValuationCents: 347n })
    const cn = await quoteChangeNow({ CHANGENOWAPI_KEY: 'k' }, 10_000_000_000n, 8453)
    expect(cn).toMatchObject({ available: false, belowMinimum: true, minimum: '0.01216910 XMR' })
  })

  it('ChangeNOW without its key is simply unavailable (Wagyu alone is quoted)', async () => {
    const spy = vi.spyOn(globalThis, 'fetch')
    const cn = await quoteChangeNow({}, 10_000_000_000n, 8453)
    expect(cn).toMatchObject({ available: false, error: 'not_configured' })
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('provider status mapping', () => {
  it('Wagyu', () => {
    expect(wagyuView({ status: 'awaiting_deposit', depositObserved: false }, 8453).state).toBe('awaiting_deposit')
    expect(wagyuView({ status: 'awaiting_deposit', depositObserved: true }, 8453).state).toBe('deposit_detected')
    expect(wagyuView({ status: 'processing' }, 8453).state).toBe('swapping')
    expect(wagyuView({ status: 'needs_review' }, 8453).state).toBe('swapping')
    expect(wagyuView({ status: 'processing', customerState: { kind: 'paused', reason: 'below_minimum' } }, 8453).state).toBe('underpaid')
    expect(wagyuView({ status: 'processing', customerState: { kind: 'action_required' } }, 8453).state).toBe('review')
    expect(wagyuView({ status: 'completed', actualOutput: '51000000' }, 8453)).toMatchObject({ state: 'usdc_sent', usdcSent: '51.000000', final: true })
    // Completed in another asset (USDT on Base): never "sent", a human checks.
    expect(wagyuView({ status: 'completed', deliveredToken: { chainId: 8453, token: '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2', symbol: 'USDT', decimals: 6 } }, 8453).state).toBe('review')
    // Wrong chain delivery.
    expect(wagyuView({ status: 'completed', deliveredToken: { chainId: 42161, token: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', symbol: 'USDC', decimals: 6 } }, 8453).state).toBe('review')
    expect(wagyuView({ status: 'refunded', refund: { txHash: 'r1' } }, 8453)).toMatchObject({ state: 'refunded', refund: { state: 'refunded', txHash: 'r1' } })
    expect(wagyuView({ status: 'processing', refundRecovery: { kind: 'source', phase: 'requested' } }, 8453).state).toBe('refunding')
    expect(wagyuView({ status: 'expired' }, 8453).state).toBe('expired')
    expect(wagyuView({ status: 'expired', depositObserved: true }, 8453).state).toBe('review')
    expect(wagyuView({ status: 'failed' }, 8453).state).toBe('failed')
  })

  it('ChangeNOW', () => {
    expect(changenowView({ status: 'waiting' }).state).toBe('awaiting_deposit')
    expect(changenowView({ status: 'confirming' }).state).toBe('deposit_detected')
    expect(changenowView({ status: 'exchanging' }).state).toBe('swapping')
    expect(changenowView({ status: 'sending' }).state).toBe('swapping')
    expect(changenowView({ status: 'finished', amountTo: 51.2, payoutHash: '0xp' })).toMatchObject({ state: 'usdc_sent', usdcSent: '51.200000', payoutTxHash: '0xp' })
    expect(changenowView({ status: 'verifying' }).state).toBe('review')
    expect(changenowView({ status: 'refunded', refundHash: 'h' })).toMatchObject({ state: 'refunded', refund: { txHash: 'h' } })
    expect(changenowView({ status: 'failed', amountFrom: 0.1 }).state).toBe('review')
    expect(changenowView({ status: 'failed' }).state).toBe('failed')
  })

  it('public state: credits only from the router + Rozo payout, holds and late arrivals go to review', () => {
    const base = { view: null, lastState: null, failureReason: null, amountReceivedAtomic: null, creditsAtomic: 50_000_000n, expiresAt: null, now: 0 }
    expect(composeXmrState({ ...base, view: { state: 'usdc_sent' }, rozoStatus: 'payment_unpaid', fulfillmentStatus: null })).toBe('usdc_sent')
    expect(composeXmrState({ ...base, rozoStatus: 'payment_payout_completed', fulfillmentStatus: null })).toBe('usdc_sent')
    expect(composeXmrState({ ...base, rozoStatus: 'payment_payout_completed', fulfillmentStatus: 'paid' })).toBe('credits_delivered')
    expect(composeXmrState({ ...base, rozoStatus: 'payment_payin_completed', fulfillmentStatus: 'paid' })).toBe('usdc_sent')
    expect(composeXmrState({ ...base, rozoStatus: 'payment_payout_completed', fulfillmentStatus: 'order_binding_failed', amountReceivedAtomic: 49_500_000n })).toBe('underpaid')
    expect(composeXmrState({ ...base, rozoStatus: 'payment_payout_completed', fulfillmentStatus: 'manual_review', amountReceivedAtomic: 50_000_000n })).toBe('review')
    expect(composeXmrState({ ...base, view: { state: 'awaiting_deposit' }, rozoStatus: 'payment_unpaid', fulfillmentStatus: null, expiresAt: 1, now: 2 })).toBe('expired')
    // Rozo order expired while the provider still swaps: late arrival, manual reconciliation.
    expect(composeXmrState({ ...base, view: { state: 'swapping' }, rozoStatus: 'payment_expired', fulfillmentStatus: null })).toBe('review')
    expect(composeXmrState({ ...base, view: { state: 'swapping' }, rozoStatus: 'payment_unpaid', fulfillmentStatus: null })).toBe('swapping')
  })
})
