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
import { composeXmrState, shouldReleaseLock } from '../src/routes/xmr-beta'
import { updateLinkRecord, type XmrAttempt, type XmrAttemptState } from '../src/routes/xmr-beta-store'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'

const PL = 'pl_xmrGuard01'
const ROZO = 'rozo-guard-1'
const RECEIVE = '0x1111111111111111111111111111111111111111'
const DEPOSIT = makeMoneroAddress(42, 3)
const REFUND = makeMoneroAddress(18, 4)

function kv(entries: Record<string, string> = {}) {
  const m = new Map(Object.entries(entries))
  return { get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => { m.set(k, v) }, delete: async () => {} }
}

type Seed = { rozoPaymentId: string; state: XmrAttemptState }

/** Env whose per-link record holds the given XMR attempts (strongly consistent DO mock). */
async function env(seeds: Seed[] = []): Promise<Env> {
  // "draining" (or "on") is what activates the guard; "off" is tested separately.
  const e = { ROZO_INTENTS_API_KEY: 'k', MPP_STORE: kv(), ATOMIC_STORE: makeAtomicStoreMock(), XMR_BETA_MODE: 'draining' } as unknown as Env
  if (seeds.length) {
    await updateLinkRecord(e, PL, (rec) => ({
      next: {
        ...rec,
        attempts: seeds.map((s, i) => ({ orderId: `xmr_${String(i).padStart(24, '0')}`, claimedAt: Date.now(), providerCalled: true, ...s } as XmrAttempt)),
      },
      result: null,
    }))
  }
  return e
}

const XMR_ACTIVE: Seed[] = [{ rozoPaymentId: ROZO, state: 'active' }]

/** An ATOMIC_STORE that always fails (store outage). */
const brokenStore = {
  idFromName: () => ({}),
  get: () => ({ fetch: async () => new Response('down', { status: 500 }) }),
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
  const src = (amountReceived?: string, chainId = '8453') => ({
    source: { amount: '50.50', chainId, tokenSymbol: 'USDC', ...(amountReceived ? { amountReceived } : {}) },
    destination: { amount: '50.50' },
  })
  const inBand = src('49.50')

  it('non-XMR order: in-band underpay still binds exactly as before', async () => {
    const r = await bind(await env(), inBand)
    expect(r.ok).toBe(true)
  })

  it('XMR order: a shortfall up to 3% of the invoice is covered (founder 2026-12-09)', async () => {
    // $49.50 for a $50.00 invoice is 1% short: paid in full.
    expect((await bind(await env(XMR_ACTIVE), inBand)).ok).toBe(true)
    // Exactly 3% short ($48.50) is still covered.
    expect((await bind(await env(XMR_ACTIVE), src('48.50'))).ok).toBe(true)
    expect(await xmrReceiptGuard(await env(XMR_ACTIVE), PL, { id: ROZO, ...src('48.50') }, 50_000_000n)).toBeNull()
  })

  it('XMR order (address shown for this rozoPaymentId): more than 3% short is held terminally', async () => {
    const r = await xmrReceiptGuard(await env(XMR_ACTIVE), PL, { id: ROZO, ...src('48.499999') }, 50_000_000n)
    expect(r).not.toBeNull()
    expect(r!.ok).toBe(false)
    if (r && !r.ok) {
      expect(r.terminal).toBe(true)
      expect(r.reason).toMatch(/XMR order: confirmed receipt 48499999 more than 300 bps below invoice 50000000/)
    }
    // Released swaps keep the same rule for that same order.
    const released = await xmrReceiptGuard(await env([{ rozoPaymentId: ROZO, state: 'released' }]), PL, { id: ROZO, ...src('48.00') }, 50_000_000n)
    expect(released && released.ok).toBe(false)
  })

  it('mode "off": the guard does no XMR work at all (no store read), even for an XMR order', async () => {
    const e = { ROZO_INTENTS_API_KEY: 'k', MPP_STORE: kv(), ATOMIC_STORE: brokenStore, XMR_BETA_MODE: 'off' } as unknown as Env
    expect(await xmrReceiptGuard(e, PL, { id: ROZO, ...inBand }, 50_000_000n)).toBeNull()
    const missing = { ROZO_INTENTS_API_KEY: 'k', MPP_STORE: kv(), ATOMIC_STORE: brokenStore } as unknown as Env
    expect(await xmrReceiptGuard(missing, PL, { id: ROZO, ...inBand }, 50_000_000n)).toBeNull()
  })

  it('origin is bound to the rozoPaymentId: a later non-XMR order on the same link keeps normal tolerance', async () => {
    // An earlier XMR swap on this link paid into another Rozo order.
    const e = await env([{ rozoPaymentId: 'rozo-earlier-xmr', state: 'released' }])
    const r = await bind(e, inBand)
    expect(r.ok).toBe(true)
  })

  it('attempts that never showed an address do not make the order XMR', async () => {
    for (const state of ['failed', 'mismatch', 'create_unknown', 'creating'] as const) {
      const r = await bind(await env([{ rozoPaymentId: ROZO, state }]), inBand)
      expect(r.ok, state).toBe(true)
    }
  })

  it('metadata.client alone no longer decides (it is analytics only)', async () => {
    const r = await bind(await env(), { ...inBand, metadata: { client: 'xmr-beta' } })
    expect(r.ok).toBe(true)
  })

  it('XMR order with receipt >= invoice binds (overpay too)', async () => {
    for (const received of ['50.00', '50.50', '60.00']) {
      const r = await bind(await env(XMR_ACTIVE), src(received))
      expect(r.ok, received).toBe(true)
    }
  })

  it('XMR order with unreadable receipt is deferred, never paid', async () => {
    const r = await bind(await env(XMR_ACTIVE), src())
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.terminal).toBe(false)
  })

  it('store unreadable: a possible XMR destination (Base / Arbitrum USDC) is deferred (retryable), never paid, never terminal', async () => {
    const e = { ROZO_INTENTS_API_KEY: 'k', MPP_STORE: kv(), ATOMIC_STORE: brokenStore, XMR_BETA_MODE: 'on' } as unknown as Env
    for (const chain of ['8453', '42161']) {
      const r = await bind(e, src('50.50', chain))
      expect(r.ok, chain).toBe(false)
      if (!r.ok) {
        expect(r.terminal).toBe(false)
        expect(r.reason).toMatch(/XMR origin unverifiable/)
      }
    }
  })

  it('store unreadable: orders that cannot be an XMR destination are unaffected (no read)', async () => {
    const e = { ROZO_INTENTS_API_KEY: 'k', MPP_STORE: kv(), ATOMIC_STORE: brokenStore, XMR_BETA_MODE: 'on' } as unknown as Env
    expect(await xmrReceiptGuard(e, PL, { id: ROZO, source: { chainId: '137', tokenSymbol: 'USDC', amountReceived: '1' } }, 50_000_000n)).toBeNull()
    expect(await xmrReceiptGuard(e, PL, { id: ROZO, source: { chainId: '8453', tokenSymbol: 'ETH' } }, 50_000_000n)).toBeNull()
    expect(await xmrReceiptGuard(e, PL, { id: ROZO, source: { chainId: 'lightning', tokenSymbol: 'BTC' } }, 50_000_000n)).toBeNull()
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

  it('lock release: only provider refunded (read now) or credits delivered', () => {
    expect(shouldReleaseLock({ state: 'refunded', final: true }, 'refunded')).toBe(true)
    expect(shouldReleaseLock(null, 'credits_delivered')).toBe(true)
    expect(shouldReleaseLock(null, 'test_settled')).toBe(true) // internal test invoice closed after payout
    expect(shouldReleaseLock(null, 'expired')).toBe(false)
    expect(shouldReleaseLock(null, 'refunded')).toBe(false)
    expect(shouldReleaseLock({ state: 'expired', final: false }, 'expired')).toBe(false)
    expect(shouldReleaseLock({ state: 'failed', final: false }, 'failed')).toBe(false)
    expect(shouldReleaseLock({ state: 'usdc_sent', final: true }, 'usdc_sent')).toBe(false)
  })

  it('public state: credits only from the router + Rozo payout, holds and late arrivals go to review', () => {
    const base = { view: null, lastState: null, failureReason: null, amountReceivedAtomic: null, creditsAtomic: 50_000_000n, expiresAt: null, now: 0 }
    expect(composeXmrState({ ...base, view: { state: 'usdc_sent' }, rozoStatus: 'payment_unpaid', fulfillmentStatus: null })).toBe('usdc_sent')
    expect(composeXmrState({ ...base, rozoStatus: 'payment_payout_completed', fulfillmentStatus: null })).toBe('usdc_sent')
    expect(composeXmrState({ ...base, rozoStatus: 'payment_payout_completed', fulfillmentStatus: 'paid' })).toBe('credits_delivered')
    expect(composeXmrState({ ...base, rozoStatus: 'payment_payin_completed', fulfillmentStatus: 'paid' })).toBe('usdc_sent')
    // Internal test invoice: its own terminal state, only after the Rozo payout.
    expect(composeXmrState({ ...base, rozoStatus: 'payment_payout_completed', fulfillmentStatus: 'test_settled' })).toBe('test_settled')
    expect(composeXmrState({ ...base, rozoStatus: 'payment_payin_completed', fulfillmentStatus: 'test_settled' })).toBe('usdc_sent')
    expect(composeXmrState({ ...base, rozoStatus: 'payment_payout_completed', fulfillmentStatus: 'order_binding_failed', amountReceivedAtomic: 49_500_000n })).toBe('underpaid')
    expect(composeXmrState({ ...base, rozoStatus: 'payment_payout_completed', fulfillmentStatus: 'manual_review', amountReceivedAtomic: 50_000_000n })).toBe('review')
    expect(composeXmrState({ ...base, view: { state: 'awaiting_deposit' }, rozoStatus: 'payment_unpaid', fulfillmentStatus: null, expiresAt: 1, now: 2 })).toBe('expired')
    // Rozo order expired while the provider still swaps: late arrival, manual reconciliation.
    expect(composeXmrState({ ...base, view: { state: 'swapping' }, rozoStatus: 'payment_expired', fulfillmentStatus: null })).toBe('review')
    expect(composeXmrState({ ...base, view: { state: 'swapping' }, rozoStatus: 'payment_unpaid', fulfillmentStatus: null })).toBe('swapping')
  })
})
